/**
 * downloader.ts — resumable, mirror-aware artifact download.
 *
 * Why this exists: the old update download was a bare `https.get` with no
 * timeout at all and `fs.rmSync(part)` on every failure. A 135 MB file over a
 * 1 MB/s link takes ~130 seconds, so an ordinary drop threw away the whole
 * file and started again — five times, each from byte zero. Two paths also
 * never rejected on a mid-body error, so the UI showed a frozen bar forever.
 *
 * Rules implemented here (none of them optional):
 *   - STALL timeout only. There is no total budget: a slow but moving transfer
 *     may take as long as it needs. A connection that delivers nothing for
 *     `stallMs` (headers included) is destroyed and retried.
 *   - Range + If-Range into a stable `<sha256>.dl`, so a retry continues from
 *     the bytes already on disk instead of restarting.
 *   - If the server answers 200 to a ranged request (Range unsupported, or the
 *     remote file changed under us), the partial file is TRUNCATED, never
 *     appended to — appending to a changed remote is how you build a file that
 *     only fails at the final hash.
 *   - Every attempt ends in exactly one of: complete, or a retryable failure.
 *     `response.on('error')` / `aborted` / `close`-before-`end` all reject, so
 *     a drop can no longer hang the promise.
 *   - Exponential backoff 1→2→4→8→15 s whose index does NOT reset when the
 *     mirror switches, otherwise both mirrors get hammered in lockstep.
 *   - The final SHA-256 is verified before the caller may rename or unpack.
 *
 * Deliberately free of Electron imports so every rule is unit-testable against
 * a local HTTP server.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { URL } from 'node:url'

/** No data (headers or body) for this long → destroy and retry. */
export const DEFAULT_STALL_MS = 60_000
/** 1 → 2 → 4 → 8 → 15 → 30 seconds, capped at the last entry (30 s ceiling). */
export const DEFAULT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000]
/** Full re-downloads after a digest mismatch before the caller is told. */
export const MIN_INTEGRITY_ATTEMPTS = 2

export type DownloadStatus = 'connecting' | 'downloading' | 'retrying' | 'verifying' | 'done'

export type DownloadProgress = {
  status: DownloadStatus
  url: string
  mirror: number
  attempt: number
  received: number
  total: number | null
  bytesPerSecond: number
  /** Human-readable status for the progress window (reconnect state included). */
  message?: string
}

export type DownloadResult =
  | { ok: true; path: string; bytes: number; sha256: string; attempts: number; fromCache: boolean }
  | { ok: false; error: string; attempts: number }

export type DownloadOptions = {
  /** Mirrors, tried in order; failover after 2 consecutive failures. */
  urls: string[]
  /** Directory for `<key>.dl` and its `.meta` sidecar (kept across runs). */
  destDir: string
  /**
   * Expected digest. When present the file is verified before success is
   * reported, and it doubles as the stable file name.
   */
  sha256?: string
  /**
   * Stable file name when the feed does not carry a digest yet (older
   * `latest.json`). Resume still works; nothing is verified, so the caller
   * learns the digest only after the fact.
   */
  key?: string
  stallMs?: number
  backoffMs?: number[]
  maxAttempts?: number
  /**
   * Safety ceiling on TRANSIENT failures (a wire that never heals). Terminal
   * failures are bounded by `maxAttempts`; this one exists only so a dead
   * network cannot spin forever — the real stop is the user's cancel signal.
   */
  maxTransientAttempts?: number
  /** User cancel: an aborted signal ends the retry loop with `error: 'cancelled'`. */
  signal?: AbortSignal
  onProgress?: (progress: DownloadProgress) => void
  /** Injected for tests; defaults to real timers. */
  sleep?: (ms: number) => Promise<void>
}

type Meta = { etag?: string; total?: number; url?: string }

type AttemptOk = {
  status: number
  headers: http.IncomingHttpHeaders
  received: number
  total: number | null
  /** True when the server ignored our Range and we restarted from byte zero. */
  restarted: boolean
}

class RetryableError extends Error {
  readonly retryable = true
  constructor(message: string) {
    super(message)
    this.name = 'RetryableError'
  }
}

/**
 * A failure that will not heal by asking the same question again: a 4xx other
 * than 408/429 (the asset is not there, the mirror refuses us) and a digest
 * mismatch. ONLY these burn the attempt budget — a dropped socket, a stall or a
 * 5xx is a bad minute on the wire, not evidence the update does not exist.
 */
class FatalError extends Error {
  readonly retryable = false
  constructor(message: string) {
    super(message)
    this.name = 'FatalError'
  }
}

const sleepDefault = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export function downloadPath(destDir: string, key: string): string {
  return path.join(destDir, `${key}.dl`)
}

function metaPath(destDir: string, key: string): string {
  return path.join(destDir, `${key}.meta`)
}

function readMeta(destDir: string, key: string): Meta {
  try {
    return JSON.parse(fs.readFileSync(metaPath(destDir, key), 'utf8')) as Meta
  } catch {
    return {}
  }
}

function writeMeta(destDir: string, key: string, meta: Meta): void {
  try {
    fs.mkdirSync(destDir, { recursive: true })
    fs.writeFileSync(metaPath(destDir, key), JSON.stringify(meta), 'utf8')
  } catch {
    /* the sidecar is an optimisation; losing it costs one full request */
  }
}

function clearMeta(destDir: string, key: string): void {
  try {
    fs.rmSync(metaPath(destDir, key), { force: true })
  } catch {
    /* best effort */
  }
}

/** Content total: `Content-Range: bytes a-b/total` for 206, `Content-Length` for 200. */
function totalFromHeaders(status: number, headers: http.IncomingHttpHeaders): number | null {
  if (status === 206) {
    const range = headers['content-range']
    if (typeof range === 'string') {
      const match = /\/(\d+)\s*$/.exec(range)
      if (match) return Number(match[1])
    }
    return null
  }
  const length = headers['content-length']
  if (typeof length === 'string') {
    const value = Number(length)
    if (Number.isFinite(value)) return value
  }
  return null
}

export async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(file)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve())
  })
  return hash.digest('hex')
}

/**
 * One ranged GET that appends to (or rewrites) `dest`.
 *
 * Resolves only on a clean `end`; every other termination — stall, socket
 * error, `aborted`, `close` before `end`, bad status — rejects with a
 * RetryableError so the outer loop decides what to do.
 */
function attempt(opts: {
  url: string
  dest: string
  existing: number
  etag?: string
  stallMs: number
  onBytes: (received: number) => void
  onHeaders: (info: { status: number; headers: http.IncomingHttpHeaders; total: number | null; restarted: boolean }) => void
}): Promise<AttemptOk> {
  return new Promise<AttemptOk>((resolve, reject) => {
    const target = new URL(opts.url)
    const lib = target.protocol === 'https:' ? https : http

    const headers: Record<string, string> = { 'user-agent': 'Savant-Updater' }
    if (opts.existing > 0) {
      headers.range = `bytes=${opts.existing}-`
      // If-Range makes the server answer 200 (full body) when the entity
      // changed — which is exactly the "truncate, do not append" signal.
      if (opts.etag) headers['if-range'] = opts.etag
    }

    let settled = false
    let received = opts.existing
    let lastData = Date.now()
    let file: fs.WriteStream | null = null
    let result: AttemptOk | null = null
    let stallTimer: NodeJS.Timeout | null = null

    const cleanup = (): void => {
      if (stallTimer) clearInterval(stallTimer)
      stallTimer = null
    }

    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      file?.destroy()
      reject(error)
    }

    const finish = (): void => {
      if (settled || !result) return
      settled = true
      cleanup()
      resolve(result)
    }

    const req = lib.request(target, { method: 'GET', headers }, res => {
      const status = res.statusCode ?? 0

      if (status === 416) {
        // Range not satisfiable: our local bytes already cover (or exceed) the
        // entity. Let the hash check decide; nothing to stream.
        res.resume()
        result = { status, headers: res.headers, received, total: totalFromHeaders(status, res.headers), restarted: false }
        file?.end(() => finish())
        if (!file) finish()
        return
      }

      if (status !== 200 && status !== 206) {
        res.resume()
        // 408/429 and every 5xx are the wire having a bad minute: retryable and
        // NOT counted against the attempt budget. Any other 4xx (404, 403) says
        // this mirror will not serve the asset — that one is terminal.
        const transient = status >= 500 || status === 408 || status === 429
        fail(transient ? new RetryableError(`HTTP ${status}`) : new FatalError(`HTTP ${status}`))
        return
      }

      const isPartial = status === 206
      const restarted = opts.existing > 0 && !isPartial
      if (restarted) received = 0

      const total = totalFromHeaders(status, res.headers)
      const etag = typeof res.headers.etag === 'string' ? res.headers.etag : undefined
      result = { status, headers: res.headers, received, total, restarted }
      opts.onHeaders({ status, headers: res.headers, total, restarted })

      // Stable sidecar: the next attempt resumes with the right validator.
      if (etag) writeMeta(path.dirname(opts.dest), path.basename(opts.dest).replace(/\.dl$/, ''), { etag, total: total ?? undefined, url: opts.url })

      file = fs.createWriteStream(opts.dest, { flags: restarted || opts.existing === 0 ? 'w' : 'a' })
      file.on('error', error => fail(error instanceof Error ? error : new Error(String(error))))

      stallTimer = setInterval(() => {
        if (Date.now() - lastData <= opts.stallMs) return
        req.destroy(new RetryableError(`stall: no data for ${opts.stallMs}ms`))
      }, Math.min(1_000, Math.max(250, Math.floor(opts.stallMs / 3))))

      res.on('data', (chunk: Buffer) => {
        lastData = Date.now()
        received += chunk.length
        opts.onBytes(received)
        if (!file!.write(chunk)) {
          res.pause()
          file!.once('drain', () => {
            lastData = Date.now()
            res.resume()
          })
        }
      })
      res.on('end', () => {
        file!.end(() => {
          if (result) result.received = received
          finish()
        })
      })
      res.on('error', error => fail(error instanceof Error ? error : new RetryableError(String(error))))
      res.on('aborted', () => fail(new RetryableError('response aborted before end')))
      res.on('close', () => {
        // A close without `end` is the classic mid-body drop.
        if (!settled && received < (result?.total ?? Number.POSITIVE_INFINITY)) {
          fail(new RetryableError('connection closed before end'))
        }
      })
    })

    // Header timeout: no response head within the stall window → retryable.
    const headerTimer = setTimeout(() => {
      req.destroy(new RetryableError(`stall: no headers for ${opts.stallMs}ms`))
    }, opts.stallMs)

    req.on('error', error => {
      clearTimeout(headerTimer)
      fail(error instanceof RetryableError ? error : new RetryableError(error.message))
    })
    req.on('response', () => clearTimeout(headerTimer))
    req.on('close', () => clearTimeout(headerTimer))

    req.end()
  })
}

/**
 * Download `urls[0]` (then its mirrors) into `<destDir>/<sha256>.dl`, resuming
 * where a previous run stopped, and verify the digest before reporting success.
 *
 * No total-time budget: only the stall bound and the attempt cap constrain it.
 */
export async function downloadResumable(opts: DownloadOptions): Promise<DownloadResult> {
  const stallMs = opts.stallMs ?? DEFAULT_STALL_MS
  const backoffMs = opts.backoffMs ?? DEFAULT_BACKOFF_MS
  // `maxAttempts` bounds TERMINAL failures only (4xx, digest mismatches). A
  // dropped socket, a stall or a 5xx never spends this budget: a 135 MB file on
  // a flapping link would otherwise exhaust it in the first minute.
  const maxAttempts = opts.maxAttempts ?? 12
  const maxTransientAttempts = opts.maxTransientAttempts ?? 1_000
  const sleep = opts.sleep ?? sleepDefault
  const key = opts.key ?? opts.sha256
  if (!key) return { ok: false, error: 'neither sha256 nor key configured', attempts: 0 }
  const dest = downloadPath(opts.destDir, key)
  const verify = opts.sha256 ? (digest: string) => digest === opts.sha256 : null

  if (opts.urls.length === 0) return { ok: false, error: 'no mirrors configured', attempts: 0 }

  fs.mkdirSync(opts.destDir, { recursive: true })

  // Cache hit: a previous run already produced the verified bytes.
  if (fs.existsSync(dest) && verify && (await sha256File(dest)) === opts.sha256) {
    const bytes = fs.statSync(dest).size
    opts.onProgress?.({
      status: 'done',
      url: opts.urls[0],
      mirror: 0,
      attempt: 0,
      received: bytes,
      total: bytes,
      bytesPerSecond: 0,
      message: 'already downloaded'
    })
    return { ok: true, path: dest, bytes, sha256: opts.sha256!, attempts: 0, fromCache: true }
  }

  let mirror = 0
  let consecutiveFailures = 0
  let attemptNumber = 0
  let terminalFailures = 0
  let transientFailures = 0
  let integrityFailures = 0
  let lastError = 'unknown'

  const cancelled = (): DownloadResult | null =>
    opts.signal?.aborted ? { ok: false, error: 'cancelled', attempts: attemptNumber } : null

  while (terminalFailures < maxAttempts && transientFailures < maxTransientAttempts) {
    const stop = cancelled()
    if (stop) return stop

    attemptNumber += 1
    const url = opts.urls[mirror]
    const meta = readMeta(opts.destDir, key)
    const existing = fs.existsSync(dest) ? fs.statSync(dest).size : 0

    let received = existing
    let total: number | null = meta.total ?? null
    let lastEmit = 0
    let lastTick = Date.now()
    let lastTickBytes = existing
    let bytesPerSecond = 0
    let downloadEmitted = false

    const emit = (status: DownloadStatus, message?: string): void => {
      const now = Date.now()
      // Throttle the stream of byte updates, but never swallow the FIRST one:
      // a fast transfer would otherwise report no `downloading` state at all.
      if (status === 'downloading' && downloadEmitted && now - lastEmit < 250) return
      if (status === 'downloading') downloadEmitted = true
      lastEmit = now
      opts.onProgress?.({
        status,
        url,
        mirror,
        attempt: attemptNumber,
        received,
        total,
        bytesPerSecond,
        ...(message === undefined ? {} : { message })
      })
    }

    emit('connecting')

    try {
      const outcome = await attempt({
        url,
        dest,
        existing,
        ...(meta.etag === undefined ? {} : { etag: meta.etag }),
        stallMs,
        onBytes: next => {
          received = next
          const now = Date.now()
          const elapsed = now - lastTick
          if (elapsed >= 500) {
            const sample = ((next - lastTickBytes) / elapsed) * 1000
            bytesPerSecond = bytesPerSecond === 0 ? sample : bytesPerSecond * 0.6 + sample * 0.4
            lastTick = now
            lastTickBytes = next
          }
          emit('downloading')
        },
        onHeaders: info => {
          total = info.total
          if (info.restarted) {
            // The remote entity changed (or Range was ignored): the partial
            // bytes are worthless. Truncate rather than append.
            lastError = 'remote changed; restarted from zero'
            received = 0
          }
        }
      })

      received = outcome.received
      total = outcome.total ?? total
      emit('verifying')

      const digest = await sha256File(dest)
      if (!verify || verify(digest)) {
        clearMeta(opts.destDir, key)
        emit('done')
        return {
          ok: true,
          path: dest,
          bytes: fs.statSync(dest).size,
          sha256: digest,
          attempts: attemptNumber,
          fromCache: false
        }
      }

      // Digest mismatch: the bytes are wrong, so they must not be resumed from.
      // Delete them and get a clean copy from the OTHER mirror; at least
      // MIN_INTEGRITY_ATTEMPTS full re-downloads happen before the caller hears.
      lastError = `sha256 mismatch (got ${digest.slice(0, 12)}…)`
      try {
        fs.rmSync(dest, { force: true })
      } catch {
        /* best effort */
      }
      clearMeta(opts.destDir, key)
      integrityFailures += 1
      terminalFailures += 1
      consecutiveFailures += 1
      if (integrityFailures < MIN_INTEGRITY_ATTEMPTS) {
        if (opts.urls.length > 1) mirror = (mirror + 1) % opts.urls.length
        consecutiveFailures = 0
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      consecutiveFailures += 1
      if (error instanceof FatalError) {
        terminalFailures += 1
      } else {
        transientFailures += 1
        // Bytes on disk are still progress: a wire that moves between drops is
        // not a dead wire, so the safety ceiling starts again.
        if (fs.existsSync(dest) && fs.statSync(dest).size > existing) transientFailures = 1
      }
    }

    if (integrityFailures >= MIN_INTEGRITY_ATTEMPTS) break
    if (terminalFailures >= maxAttempts) break
    if (transientFailures >= maxTransientAttempts) break

    // Two consecutive failures on one mirror → try the next one. The backoff
    // index keeps advancing across the switch so both are never hit in step.
    if (consecutiveFailures >= 2 && opts.urls.length > 1) {
      mirror = (mirror + 1) % opts.urls.length
      consecutiveFailures = 0
      emit('retrying', `switching to mirror ${mirror + 1}/${opts.urls.length}`)
    }

    const delay = backoffMs[Math.min(attemptNumber - 1, backoffMs.length - 1)]
    emit('retrying', `${lastError}; retrying in ${Math.round(delay / 1000)}s (attempt ${attemptNumber + 1})`)
    await sleep(delay)
  }

  const stop = cancelled()
  if (stop) return stop

  return { ok: false, error: lastError, attempts: attemptNumber }
}

/**
 * update-server.ts — controlled loopback HTTP server for the Savant updater E2E suite.
 *
 * Why this exists: `apps/desktop/electron/downloader.ts` earns its keep on failure
 * paths a friendly server never produces — a range that resumes, a server that
 * ignores Range and answers 200, a link that dribbles at 1 KB/s, a connection
 * that is cut mid-body, bytes that arrive intact but hash wrong, a 500, and an
 * HTML error page served as if it were an artifact. Every one of those is a knob
 * here, so a test states the failure it is testing instead of guessing at it.
 *
 * Design rules:
 *   - Loopback only (127.0.0.1) and port 0: never a fixed port, never off-host.
 *   - Behaviour is mutable at runtime (`configure`), so a test can flip a server
 *     from "clean" to "drops twice, then works" without a restart and without the
 *     client noticing a different peer.
 *   - Every request lands in `requests` (method, path, range header, status,
 *     bytes actually written, whether the connection was cut), which is how a
 *     test asserts *what the client asked for* — e.g. that a resume really sent
 *     `Range: bytes=N-` instead of re-downloading from zero.
 *
 * Deliberately free of Electron and product imports: it must be usable from a
 * plain `vitest` run and from a standalone script.
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

/** Default path the artifact is served from. */
export const DEFAULT_ARTIFACT_PATH = '/artifact.bin'
/** Liveness probe path. Always 200, never affected by the failure knobs. */
export const HEALTH_PATH = '/health'

/** How the server kills a connection in drop mode. */
export type ResetMode =
  /** TCP RST (`socket.resetAndDestroy()`): the client sees ECONNRESET. */
  | 'rst'
  /** Graceful FIN (`socket.destroy()`): the client sees a clean premature close. */
  | 'fin'

/** Byte corruption applied to the served artifact. Digest changes, HTTP stays valid. */
export type CorruptSpec = {
  /** First byte to flip. Defaults to the middle of the artifact. */
  offset?: number
  /** How many bytes to flip. Defaults to 1. */
  length?: number
  /** XOR mask. Defaults to 0xff. */
  xor?: number
}

/** One entry per request the server saw. Mutable while the response streams. */
export type LogEntry = {
  method: string
  /** Pathname without the query string. */
  path: string
  /** The `Range` request header verbatim, or null when absent. */
  rangeHeader: string | null
  /** Status code the server answered with (0 when it never got that far). */
  status: number
  /** Response body bytes that actually reached the socket. */
  bytesSent: number
  /** True when the connection was cut on purpose (drop mode) or the client hung up early. */
  aborted: boolean
  /** Content-Length the server promised, when it sent one. */
  contentLength: number | null
  /** Wall-clock duration of the response in ms. */
  ms: number
}

/** A non-artifact route: arbitrary text/JSON/HTML with a chosen status and type. */
export type RouteSpec = {
  body?: string | Uint8Array
  contentType?: string
  status?: number
  headers?: Record<string, string>
  /** Answer 200 to a ranged request on this route too (Range ignored). */
  ignoreRange?: boolean
}

/** Everything a test may change at construction time or later via `configure`. */
export type UpdateServerOptions = {
  /** The artifact payload. Defaults to an empty body. */
  artifact?: Uint8Array
  /** Path the artifact is served from. Defaults to `/artifact.bin`. */
  artifactPath?: string
  /** Server-side pacing cap in bytes/second. 0 = unlimited. */
  throttleBps?: number
  /** Size of each paced write. Defaults to 512 bytes. */
  chunkBytes?: number
  /** Cut the connection after this many body bytes. null = never. */
  dropAfterBytes?: number | null
  /** How many consecutive requests get dropped before the server behaves. */
  dropCount?: number
  /** Serve a corrupted copy of the artifact (valid HTTP, wrong SHA-256). */
  corrupt?: CorruptSpec | null
  /** Answer 200 with the full body to a ranged request (Range "unsupported"). */
  ignoreRange?: boolean
  /** ETag to advertise. When set, a mismatching `If-Range` forces a 200 full body. */
  etag?: string | null
  /** Delay before response headers, in ms (0 = immediate). */
  headerDelayMs?: number
  /** Send headers, then never write a body: the client's stall timer must fire. */
  silentAfterHeaders?: boolean
  /** TCP cut style for drop mode. Defaults to `rst`, falling back to `fin` if unsupported. */
  resetMode?: ResetMode
  /** Extra routes, keyed by pathname. */
  routes?: Record<string, RouteSpec>
}

/** The handle `startUpdateServer` resolves with. */
export type UpdateServer = {
  /** Base URL, e.g. `http://127.0.0.1:53124`. */
  readonly url: string
  readonly host: string
  readonly port: number
  /** Full URL of the artifact, derived from `artifactPath`. */
  readonly artifactUrl: string
  /** Request log, oldest first. The same array identity for the server's lifetime. */
  readonly requests: LogEntry[]
  /** Drops still armed; reaches 0 once `dropCount` connections have been cut. */
  readonly dropsRemaining: number
  /** Merge new behaviour in. Passing `dropCount` re-arms the drop counter. */
  configure(patch: UpdateServerOptions): void
  /** Register (or remove, with null) an arbitrary text route. */
  route(pathname: string, spec: RouteSpec | null): void
  /** Forget the request log. */
  clearRequests(): void
  /** Reset the drop counter to the configured `dropCount`. */
  rearmDrops(): void
  /** Shut the server down and destroy any still-open connections. */
  close(): Promise<void>
}

type ParsedRange = { start: number; end: number } | 'unsatisfiable' | null

/**
 * `Range: bytes=N-` / `bytes=N-M` / `bytes=-N` against a body of `total` bytes.
 * Returns null when there is no usable Range header.
 */
export function parseRangeHeader(header: string | undefined, total: number): ParsedRange {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return null
  const [, rawStart, rawEnd] = match
  if (total === 0) return 'unsatisfiable'

  // `bytes=-N`: the last N bytes.
  if (rawStart === '' && rawEnd !== '') {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable'
    const start = Math.max(0, total - suffix)
    return { start, end: total - 1 }
  }

  if (rawStart === '') return null
  const start = Number(rawStart)
  if (!Number.isFinite(start)) return null
  if (start >= total) return 'unsatisfiable'
  const end = rawEnd === '' ? total - 1 : Math.min(Number(rawEnd), total - 1)
  if (!Number.isFinite(end) || end < start) return 'unsatisfiable'
  return { start, end }
}

/** XOR `length` bytes at `offset`. Pure: returns a new buffer, input untouched. */
export function corruptBytes(bytes: Uint8Array, spec: CorruptSpec = {}): Uint8Array {
  const length = Math.max(1, spec.length ?? 1)
  const xor = (spec.xor ?? 0xff) & 0xff
  const offset = spec.offset ?? Math.max(0, Math.floor(bytes.length / 2))
  const out = new Uint8Array(bytes)
  for (let i = offset; i < Math.min(out.length, offset + length); i += 1) out[i] = out[i]! ^ xor
  return out
}

type Settings = {
  artifact: Uint8Array
  artifactPath: string
  throttleBps: number
  chunkBytes: number
  dropAfterBytes: number | null
  dropCount: number
  corrupt: CorruptSpec | null
  ignoreRange: boolean
  etag: string | null
  headerDelayMs: number
  silentAfterHeaders: boolean
  resetMode: ResetMode
  routes: Record<string, RouteSpec>
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Serializes body writes: awaits the flush callback so backpressure is respected. */
class BodyWriter {
  private closed = false
  private waiter: ((ok: boolean) => void) | null = null
  private readonly res: ServerResponse

  constructor(res: ServerResponse) {
    // Not a parameter property: this file must stay loadable by plain `node`
    // (type stripping), which rejects non-erasable TS syntax.
    this.res = res
    const markClosed = (): void => {
      this.closed = true
      this.waiter?.(false)
    }
    res.once('close', markClosed)
    res.once('error', markClosed)
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** Write one chunk; resolves false if the socket died or errored. */
  write(chunk: Uint8Array): Promise<boolean> {
    if (this.closed || this.res.destroyed) return Promise.resolve(false)
    return new Promise<boolean>(resolve => {
      let settled = false
      const done = (ok: boolean): void => {
        if (settled) return
        settled = true
        this.waiter = null
        resolve(ok)
      }
      this.waiter = done
      this.res.write(chunk, error => done(!error))
    })
  }

  end(): void {
    if (!this.closed && !this.res.writableEnded) this.res.end()
  }
}

/** Cut a connection the way the test asked for. */
function cutConnection(socket: Socket | null, mode: ResetMode): void {
  if (!socket || socket.destroyed) return
  if (mode === 'rst') {
    const resettable = socket as Socket & { resetAndDestroy?: () => void }
    if (typeof resettable.resetAndDestroy === 'function') {
      try {
        resettable.resetAndDestroy()
        return
      } catch {
        /* fall through to a plain destroy */
      }
    }
  }
  socket.destroy()
}

/**
 * Start the server on 127.0.0.1 with an OS-assigned port.
 *
 * The returned handle is live immediately: `url`/`port` are usable without
 * waiting (the socket is already listening when the promise resolves).
 */
export async function startUpdateServer(options: UpdateServerOptions = {}): Promise<UpdateServer> {
  const settings: Settings = {
    artifact: options.artifact ?? new Uint8Array(0),
    artifactPath: options.artifactPath ?? DEFAULT_ARTIFACT_PATH,
    throttleBps: options.throttleBps ?? 0,
    chunkBytes: Math.max(1, options.chunkBytes ?? 512),
    dropAfterBytes: options.dropAfterBytes ?? null,
    dropCount: Math.max(0, options.dropCount ?? 0),
    corrupt: options.corrupt ?? null,
    ignoreRange: options.ignoreRange ?? false,
    etag: options.etag ?? null,
    headerDelayMs: options.headerDelayMs ?? 0,
    silentAfterHeaders: options.silentAfterHeaders ?? false,
    resetMode: options.resetMode ?? 'rst',
    routes: { ...(options.routes ?? {}) }
  }

  let dropsRemaining = settings.dropCount
  const requests: LogEntry[] = []
  const sockets = new Set<Socket>()

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      // A throwing handler must never crash the test run; the client sees a
      // broken connection either way.
      if (!res.destroyed) res.destroy()
    })
  })

  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  // A dropped client connection surfaces here; swallow it, the log entry has it.
  server.on('clientError', (_error, socket) => socket.destroy())

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = Date.now()
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = url.pathname
    const rangeHeaderRaw = req.headers.range
    const entry: LogEntry = {
      method: req.method ?? 'GET',
      path: pathname,
      rangeHeader: typeof rangeHeaderRaw === 'string' ? rangeHeaderRaw : null,
      status: 0,
      bytesSent: 0,
      aborted: false,
      contentLength: null,
      ms: 0
    }
    requests.push(entry)

    res.on('close', () => {
      entry.ms = Date.now() - startedAt
    })

    if (pathname === HEALTH_PATH) {
      const body = JSON.stringify({ ok: true, requests: requests.length, dropsRemaining })
      sendSimple(res, entry, 200, body, 'application/json')
      return
    }

    const routeSpec = settings.routes[pathname]
    if (routeSpec) {
      serveRoute(res, entry, routeSpec)
      return
    }

    if (pathname !== settings.artifactPath) {
      sendSimple(res, entry, 404, 'not found', 'text/plain')
      return
    }

    await serveArtifact(req, res, entry)
  }

  function sendSimple(
    res: ServerResponse,
    entry: LogEntry,
    status: number,
    body: string | Uint8Array,
    contentType: string,
    extraHeaders: Record<string, string> = {}
  ): void {
    const buffer = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body)
    entry.status = status
    entry.contentLength = buffer.length
    res.writeHead(status, {
      'content-type': contentType,
      'content-length': String(buffer.length),
      ...extraHeaders
    })
    entry.bytesSent = buffer.length
    res.end(buffer)
  }

  function serveRoute(res: ServerResponse, entry: LogEntry, spec: RouteSpec): void {
    const status = spec.status ?? 200
    const contentType = spec.contentType ?? 'text/plain; charset=utf-8'
    sendSimple(res, entry, status, spec.body ?? '', contentType, spec.headers ?? {})
  }

  async function serveArtifact(req: IncomingMessage, res: ServerResponse, entry: LogEntry): Promise<void> {
    const served = settings.corrupt ? corruptBytes(settings.artifact, settings.corrupt) : settings.artifact
    const total = served.length

    const ifRange = req.headers['if-range']
    const ifRangeMismatch =
      settings.etag !== null && typeof ifRange === 'string' && ifRange !== settings.etag

    const parsed = parseRangeHeader(entry.rangeHeader ?? undefined, total)
    if (parsed === 'unsatisfiable' && !settings.ignoreRange) {
      entry.status = 416
      entry.contentLength = 0
      res.writeHead(416, {
        'content-range': `bytes */${total}`,
        'content-length': '0',
        ...(settings.etag === null ? {} : { etag: settings.etag })
      })
      res.end()
      return
    }

    const range = parsed === 'unsatisfiable' ? null : parsed
    const partial = range !== null && !settings.ignoreRange && !ifRangeMismatch
    const start = partial ? range.start : 0
    const end = partial ? range.end : total - 1
    const payloadLength = total === 0 ? 0 : end - start + 1
    const status = partial ? 206 : 200

    if (settings.headerDelayMs > 0) await sleep(settings.headerDelayMs)

    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
      'content-length': String(payloadLength),
      'accept-ranges': settings.ignoreRange ? 'none' : 'bytes'
    }
    if (partial) headers['content-range'] = `bytes ${start}-${end}/${total}`
    if (settings.etag !== null) headers.etag = settings.etag

    entry.status = status
    entry.contentLength = payloadLength
    res.writeHead(status, headers)

    if (settings.silentAfterHeaders || entry.method === 'HEAD') {
      // Headers only: the client must hit its own timeout, never a clean end.
      // `flushHeaders` is required — Node keeps the header buffered until the
      // first body write otherwise, and the client would see no response at all.
      res.flushHeaders()
      if (entry.method === 'HEAD') res.end()
      return
    }

    const writer = new BodyWriter(res)
    const shouldDrop = settings.dropAfterBytes !== null && dropsRemaining > 0
    const limit = shouldDrop ? Math.min(settings.dropAfterBytes ?? 0, payloadLength) : payloadLength
    const paced = settings.throttleBps > 0

    let sent = 0
    while (sent < limit) {
      const remaining = limit - sent
      const size = paced ? Math.min(settings.chunkBytes, remaining) : remaining
      const chunk = Buffer.from(served.subarray(start + sent, start + sent + size))
      const ok = await writer.write(chunk)
      if (!ok) {
        entry.aborted = true
        return
      }
      sent += chunk.length
      entry.bytesSent = sent
      if (paced && sent < limit) {
        await sleep(Math.ceil((chunk.length / settings.throttleBps) * 1000))
      }
    }

    if (shouldDrop) {
      // Flush is already confirmed by the write callback; now cut the wire so the
      // client sees exactly `limit` bytes and no `end`.
      dropsRemaining -= 1
      entry.aborted = true
      cutConnection(res.socket, settings.resetMode)
      return
    }

    writer.end()
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError)
      resolve()
    })
  })

  const address = server.address() as AddressInfo
  const port = address.port
  const host = '127.0.0.1'
  const url = `http://${host}:${port}`

  const applyPatch = (patch: UpdateServerOptions): void => {
    if (patch.artifact !== undefined) settings.artifact = patch.artifact
    if (patch.artifactPath !== undefined) settings.artifactPath = patch.artifactPath
    if (patch.throttleBps !== undefined) settings.throttleBps = patch.throttleBps
    if (patch.chunkBytes !== undefined) settings.chunkBytes = Math.max(1, patch.chunkBytes)
    if (patch.dropAfterBytes !== undefined) settings.dropAfterBytes = patch.dropAfterBytes
    if (patch.dropCount !== undefined) {
      settings.dropCount = Math.max(0, patch.dropCount)
      dropsRemaining = settings.dropCount
    }
    if (patch.corrupt !== undefined) settings.corrupt = patch.corrupt
    if (patch.ignoreRange !== undefined) settings.ignoreRange = patch.ignoreRange
    if (patch.etag !== undefined) settings.etag = patch.etag
    if (patch.headerDelayMs !== undefined) settings.headerDelayMs = patch.headerDelayMs
    if (patch.silentAfterHeaders !== undefined) settings.silentAfterHeaders = patch.silentAfterHeaders
    if (patch.resetMode !== undefined) settings.resetMode = patch.resetMode
    if (patch.routes !== undefined) settings.routes = { ...patch.routes }
  }

  return {
    url,
    host,
    port,
    get artifactUrl(): string {
      return `${url}${settings.artifactPath}`
    },
    requests,
    get dropsRemaining(): number {
      return dropsRemaining
    },
    configure: applyPatch,
    route(pathname: string, spec: RouteSpec | null): void {
      if (spec === null) delete settings.routes[pathname]
      else settings.routes[pathname] = spec
    },
    clearRequests(): void {
      requests.length = 0
    },
    rearmDrops(): void {
      dropsRemaining = settings.dropCount
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }
}

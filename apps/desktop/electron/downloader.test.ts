/**
 * Downloader tests against a local HTTP server.
 *
 * The scenario from the field: a large artifact over a slow link drops halfway
 * and the old client threw away all progress. Here the server deliberately
 * severs the connection at ~50% on the first attempt, and the assertions prove
 * the three properties that make that survivable — a real `206`, the `.dl`
 * still on disk afterwards, and a final digest equal to the source bytes.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { DEFAULT_BACKOFF_MS, downloadPath, downloadResumable, type DownloadProgress } from './downloader'

/** 512 KiB of deterministic, incompressible-looking bytes. */
const PAYLOAD = Buffer.concat([
  Buffer.from('savant-downloader-fixture\n'),
  ...Array.from({ length: 8_192 }, (_, i) => {
    const chunk = Buffer.alloc(64)
    for (let j = 0; j < 64; j += 1) chunk[j] = (i * 31 + j * 17) & 0xff
    return chunk
  })
])
const PAYLOAD_SHA = createHash('sha256').update(PAYLOAD).digest('hex')

type ServerBehaviour = {
  /** Sever the body after this many bytes on the first N attempts. */
  cutAfterBytes?: number
  cutOnAttempts?: number
  /** Answer ranged requests with a plain 200 (Range unsupported / entity changed). */
  ignoreRange?: boolean
  /** Change the served bytes (and ETag) after the first attempt. */
  mutateAfterFirstAttempt?: boolean
}

let server: http.Server
let baseUrl: string
let destDir: string
let requests: { range?: string; ifRange?: string; status: number }[] = []
let attemptCount = 0

function startServer(behaviour: ServerBehaviour): Promise<void> {
  requests = []
  attemptCount = 0
  let served = PAYLOAD
  let etag = '"fixture-v1"'

  server = http.createServer((req, res) => {
    attemptCount += 1

    // Only the root path serves the fixture; anything else is a real 404 so
    // the failure/mirror tests have something to fail against.
    if (req.url && !req.url.startsWith('/?') && req.url !== '/') {
      res.statusCode = 404
      res.setHeader('content-length', '0')
      res.end()
      return
    }

    if (behaviour.mutateAfterFirstAttempt && attemptCount > 1) {
      served = Buffer.concat([PAYLOAD, Buffer.from('appended-tail')])
      etag = '"fixture-v2"'
    }

    const rangeHeader = req.headers.range
    const ifRange = req.headers['if-range']
    const status = rangeHeader && !behaviour.ignoreRange ? 206 : 200
    requests.push({
      ...(rangeHeader === undefined ? {} : { range: rangeHeader }),
      ...(ifRange === undefined ? {} : { ifRange: ifRange as string }),
      status
    })

    res.setHeader('etag', etag)
    res.setHeader('content-type', 'application/octet-stream')

    const shouldCut =
      behaviour.cutAfterBytes !== undefined &&
      behaviour.cutOnAttempts !== undefined &&
      attemptCount <= behaviour.cutOnAttempts

    /** Deliver `buf` then sever the socket — the mid-body drop under test. */
    const cutAfter = (buf: Buffer): void => {
      const half = buf.subarray(0, Math.floor(buf.length / 2))
      res.write(half)
      setTimeout(() => res.destroy(), 5)
    }

    if (status === 206) {
      const match = /^bytes=(\d+)-$/.exec(rangeHeader!)
      const start = match ? Number(match[1]) : 0
      // If-Range with a stale validator → the server MUST send the full entity.
      if (ifRange && ifRange !== etag) {
        res.statusCode = 200
        res.setHeader('content-length', String(served.length))
        if (shouldCut) cutAfter(served)
        else res.end(served)
        return
      }
      const slice = served.subarray(start)
      res.statusCode = 206
      res.setHeader('content-range', `bytes ${start}-${served.length - 1}/${served.length}`)
      res.setHeader('content-length', String(slice.length))
      // The cut applies to ranged responses too: that is the resume path.
      if (shouldCut) cutAfter(slice)
      else res.end(slice)
      return
    }

    res.setHeader('content-length', String(served.length))

    if (!shouldCut) {
      res.end(served)
      return
    }

    cutAfter(served)
  })

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
      resolve()
    })
  })
}

beforeEach(() => {
  destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-downloads-'))
})

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(destDir, { recursive: true, force: true })
})

/** Never sleeps for real: the tests only need the sequence to advance. */
const instantSleep = async (): Promise<void> => undefined

describe('downloadResumable — resume after a mid-body drop', () => {
  test('cuts the connection at 50%, resumes with Range 206, and lands the right digest', async () => {
    await startServer({ cutAfterBytes: Math.floor(PAYLOAD.length / 2), cutOnAttempts: 1 })

    const progress: DownloadProgress[] = []
    const result = await downloadResumable({
      urls: [baseUrl],
      destDir,
      sha256: PAYLOAD_SHA,
      stallMs: 2_000,
      backoffMs: [10, 10, 10, 10, 10],
      sleep: instantSleep,
      onProgress: p => progress.push(p)
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return

    // The digest of the assembled file equals the source bytes.
    expect(result.sha256).toBe(PAYLOAD_SHA)
    expect(fs.readFileSync(result.path).equals(PAYLOAD)).toBe(true)

    // The .dl survived the drop (this is what makes resume possible at all).
    expect(fs.existsSync(downloadPath(destDir, PAYLOAD_SHA))).toBe(true)

    // The retry actually asked for the remaining bytes and got a 206.
    const ranged = requests.filter(r => r.status === 206)
    expect(ranged.length).toBeGreaterThanOrEqual(1)
    expect(ranged[0].range).toMatch(/^bytes=\d+-$/)
    expect(ranged[0].range).not.toBe('bytes=0-')

    // The retry count is load-dependent: under a parallel run the server can
    // drop the resumed connection once more, so what matters is that the run
    // recovered and produced the right bytes -- not how many reconnects it took.
    expect(result.attempts).toBeGreaterThanOrEqual(2)
    expect(result.fromCache).toBe(false)

    // Honest progress was reported, including a reconnect state.
    expect(progress.some(p => p.status === 'retrying')).toBe(true)
    expect(progress.some(p => p.status === 'downloading')).toBe(true)
    expect(progress.at(-1)?.status).toBe('done')
  })

  test('a second run finds the verified bytes and downloads nothing', async () => {
    await startServer({})
    fs.writeFileSync(downloadPath(destDir, PAYLOAD_SHA), PAYLOAD)

    let touched = 0
    const result = await downloadResumable({
      urls: [baseUrl],
      destDir,
      sha256: PAYLOAD_SHA,
      sleep: instantSleep,
      onProgress: () => {
        touched += 1
      }
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.fromCache).toBe(true)
    expect(result.attempts).toBe(0)
    expect(requests.length).toBe(0)
    expect(touched).toBe(1)
  })
})

describe('downloadResumable — a server that ignores Range', () => {
  test('truncates the stale partial instead of appending to it', async () => {
    await startServer({ ignoreRange: true })

    // Pre-existing partial bytes from an earlier run: appending these to a full
    // 200 response would produce PAYLOAD + junk and fail the digest forever.
    const partial = PAYLOAD.subarray(0, 1000)
    fs.writeFileSync(downloadPath(destDir, PAYLOAD_SHA), partial)

    const result = await downloadResumable({
      urls: [baseUrl],
      destDir,
      sha256: PAYLOAD_SHA,
      stallMs: 2_000,
      backoffMs: [10, 10],
      sleep: instantSleep
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Correct bytes, not partial + full.
    expect(fs.readFileSync(result.path).equals(PAYLOAD)).toBe(true)
    expect(fs.statSync(result.path).size).toBe(PAYLOAD.length)
    // The client did send a Range probe; the 200 answer forced the restart.
    expect(requests[0].range).toMatch(/^bytes=1000-$/)
    expect(requests[0].status).toBe(200)
  })

  test('a changed remote (stale If-Range → 200) restarts and matches the new bytes', async () => {
    // Attempt 1 is cut mid-body so the run really has something to resume, and
    // only then does the server swap the entity — the classic "remote changed
    // under a partial file" case.
    await startServer({ mutateAfterFirstAttempt: true, cutAfterBytes: Math.floor(PAYLOAD.length / 2), cutOnAttempts: 1 })

    fs.writeFileSync(downloadPath(destDir, PAYLOAD_SHA), PAYLOAD.subarray(0, 500))

    const result = await downloadResumable({
      urls: [baseUrl],
      destDir,
      sha256: PAYLOAD_SHA,
      stallMs: 2_000,
      backoffMs: [10, 10],
      maxAttempts: 3,
      sleep: instantSleep
    })

    // The fixture's digest no longer matches the mutated remote, so the honest
    // outcome is a FAILED verification, never a silently wrong file.
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('sha256 mismatch')
    // The bad bytes were discarded rather than left to be resumed next run.
    expect(fs.existsSync(downloadPath(destDir, PAYLOAD_SHA))).toBe(false)
  })
})

describe('downloadResumable — backoff and mirrors', () => {
  test('backoff grows1→2→4 and does not reset when the mirror switches', async () => {
    // Both mirrors 404 → every attempt fails, so we observe the full schedule.
    await startServer({})
    const dead = `${baseUrl}/missing`
    const delays: number[] = []

    const result = await downloadResumable({
      urls: [dead, `${dead}?mirror=2`],
      destDir,
      sha256: PAYLOAD_SHA,
      maxAttempts: 5,
      backoffMs: DEFAULT_BACKOFF_MS,
      sleep: async ms => {
        delays.push(ms)
      }
    })

    expect(result.ok).toBe(false)
    expect(result.attempts).toBe(5)
    // First four waits follow the schedule; the index keeps advancing across
    // the mirror switch at attempt 2 (consecutiveFailures >= 2).
    expect(delays.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 8_000])
  })

  test('exhausting the attempt cap returns a failure instead of looping', async () => {
    await startServer({})
    const result = await downloadResumable({
      urls: [`${baseUrl}/nope`],
      destDir,
      sha256: PAYLOAD_SHA,
      maxAttempts: 3,
      backoffMs: [1, 1, 1],
      sleep: instantSleep
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.attempts).toBe(3)
    expect(result.error).toContain('HTTP 404')
  })

  test('no mirrors configured fails immediately', async () => {
    const result = await downloadResumable({ urls: [], destDir, sha256: PAYLOAD_SHA })
    expect(result).toEqual({ ok: false, error: 'no mirrors configured', attempts: 0 })
  })

  test('no key and no digest fails immediately instead of guessing a name', async () => {
    const result = await downloadResumable({ urls: [baseUrl], destDir })
    expect(result).toEqual({ ok: false, error: 'neither sha256 nor key configured', attempts: 0 })
  })
})

describe('downloadResumable — a feed without a digest (legacy latest.json)', () => {
  test('resumes under a version key and reports the digest it computed', async () => {
    await startServer({ cutAfterBytes: Math.floor(PAYLOAD.length / 2), cutOnAttempts: 1 })

    const result = await downloadResumable({
      urls: [baseUrl],
      destDir,
      key: 'Savant-1.0.67-setup.exe',
      stallMs: 2_000,
      backoffMs: [10, 10],
      sleep: instantSleep
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Nothing was asserted against a digest, but one is reported for the caller.
    expect(result.sha256).toBe(PAYLOAD_SHA)
    expect(fs.readFileSync(result.path).equals(PAYLOAD)).toBe(true)
    // The name is the version key, not a hash.
    expect(path.basename(result.path)).toBe('Savant-1.0.67-setup.exe.dl')
    // Resume still happened: a ranged request reached the server.
    expect(requests.some(r => r.status === 206)).toBe(true)
    expect(result.attempts).toBe(2)
  })
})

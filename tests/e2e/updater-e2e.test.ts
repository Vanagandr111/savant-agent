/**
 * E2E: the downloader against a throttled, flapping link and a corrupt mirror.
 *
 * These are not unit tests of downloader.ts. They drive the real
 * `downloadResumable` over real sockets against a real loopback HTTP server that
 * throttles to a crawl, cuts the TCP connection mid-body, and serves wrong
 * bytes — the exact field failures that made a client on a bad link unable to
 * update. No mocks, no injected clock, no fake sleep:
 *
 *   1. snail + cuts: throttle 1.5 KB/s and three forced resets in a row, then
 *      the download must still finish and its sha256 must match.
 *   2. corrupt mirror: the primary serves bytes with a valid HTTP 200 and a
 *      wrong digest, so the run only succeeds by noticing the mismatch and
 *      re-fetching cleanly from the mirror.
 *
 * Run from apps/desktop:
 *   ./node_modules/.bin/vitest run --config ../../tests/e2e/vitest.config.mts updater-e2e.test.ts
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { downloadResumable } from '../../apps/desktop/electron/downloader'
import { makeTempDir, deterministicBytes, sha256File } from './fixtures'
import { startUpdateServer } from './update-server'
import type { UpdateServer } from './update-server'

/** A small artifact keeps the test fast even at ~1.5 KB/s. */
const ARTIFACT = deterministicBytes(6 * 1024, 'snail-fixture')
const ARTIFACT_SHA = createHash('sha256').update(ARTIFACT).digest('hex')

function hasHeader(server: UpdateServer, value: string): boolean {
  return server.requests.some(r => r.rangeHeader === value)
}

describe('E2E: downloader over a throttled, cutting link', () => {
  test('1.5 KB/s with three forced TCP resets — resumes by Range and lands the right sha256', async () => {
    const dest = await makeTempDir('savant-snail-')
    const server = await startUpdateServer({
      artifact: ARTIFACT,
      // ~1.5 KB/s: a 6 KB file needs ~4 s even with no drops.
      throttleBps: 1_500,
      chunkBytes: 512,
      // Cut the first three connections after ~2.5 KB of body.
      dropAfterBytes: 2_500,
      dropCount: 3,
      resetMode: 'rst'
    })
    try {
      const result = await downloadResumable({
        urls: [server.artifactUrl],
        destDir: dest.dir,
        sha256: ARTIFACT_SHA,
        stallMs: 15_000,
        // Real sleeping: the retry delay is part of what this test proves.
        backoffMs: [10, 10, 20, 20]
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.sha256).toBe(ARTIFACT_SHA)
      expect(fs.readFileSync(result.path).equals(ARTIFACT)).toBe(true)

      // At least three connections really were cut, and the retries asked for a
      // RESUME (a Range starting past zero) instead of starting over.
      const cut = server.requests.filter(r => r.aborted)
      expect(cut.length).toBeGreaterThanOrEqual(3)
      expect(server.requests.some(r => r.rangeHeader !== null && r.rangeHeader !== 'bytes=0-')).toBe(true)
      expect(hasHeader(server, 'bytes=0-')).toBe(false)

      // A 206 was served for at least one resumed request.
      expect(server.requests.some(r => r.status === 206)).toBe(true)

      // The transient drops did not exhaust the attempt budget: the run ended
      // on a fresh attempt, not on a refusal.
      expect(result.attempts).toBeGreaterThanOrEqual(4)
    } finally {
      await server.close()
      await dest.cleanup()
    }
  }, 60_000)

  test('a corrupt primary is caught by sha256 and re-downloaded cleanly from the mirror', async () => {
    const dest = await makeTempDir('savant-corrupt-')
    const primary = await startUpdateServer({
      artifact: ARTIFACT,
      // Valid HTTP, wrong bytes: the only way to notice is the digest.
      corrupt: { offset: 512, length: 4 }
    })
    const mirror = await startUpdateServer({ artifact: ARTIFACT })
    try {
      const result = await downloadResumable({
        urls: [primary.artifactUrl, mirror.artifactUrl],
        destDir: dest.dir,
        sha256: ARTIFACT_SHA,
        stallMs: 15_000,
        backoffMs: [10, 10]
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.sha256).toBe(ARTIFACT_SHA)
      expect(fs.readFileSync(result.path).equals(ARTIFACT)).toBe(true)

      // The primary was tried, its bad bytes were rejected, and the mirror
      // supplied the copy that actually landed.
      expect(primary.requests.length).toBeGreaterThanOrEqual(1)
      expect(mirror.requests.length).toBeGreaterThanOrEqual(1)

      // The corrupt bytes are NOT left behind as the cached .dl.
      const leftovers = fs.readdirSync(dest.dir).filter(n => n.endsWith('.dl'))
      expect(leftovers.length).toBeLessThanOrEqual(1)
      for (const name of leftovers) {
        expect(fs.readFileSync(path.join(dest.dir, name)).equals(ARTIFACT)).toBe(true)
      }
    } finally {
      await primary.close()
      await mirror.close()
      await dest.cleanup()
    }
  }, 60_000)
})

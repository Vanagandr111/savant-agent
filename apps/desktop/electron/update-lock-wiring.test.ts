/**
 * Wiring test for zero-self-update.
 *
 * The rule has two halves and both are easy to lose in a 19k-line main.ts:
 *   1. every update-check path funnels through ONE function that holds the
 *      installInProgress lock, and
 *   2. that function is bounded by a timeout instead of hanging forever.
 *
 * Behaviour of the funnel itself is covered by savant-feed.semver.test.ts and
 * install-state.test.ts; this file pins the wiring that makes those rules
 * actually apply to all three reported entry points.
 */

import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, test } from 'vitest'

const MAIN_TS = path.join(__dirname, 'main.ts')
const source = fs.readFileSync(MAIN_TS, 'utf8')

/** Body of `name` up to the next top-level `function`/`const` declaration. */
function functionBody(name: string): string {
  const start = source.indexOf(`function ${name}(`)
  expect(start, `function ${name} not found in main.ts`).toBeGreaterThanOrEqual(0)
  const rest = source.slice(start)
  const next = rest.slice(1).search(/\n(function |async function |const [A-Za-z_$][\w$]* = )/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

describe('zero-self-update: every check path holds the install lock', () => {
  test('savantCheckUpdate refuses before it touches the network', () => {
    const body = functionBody('savantCheckUpdate')
    const guard = body.indexOf('isInstallInProgress(HERMES_HOME)')
    const feedCall = body.indexOf('fetchSavantUpdateFeed(')
    expect(guard).toBeGreaterThan(-1)
    // The lock check must precede the request, not trail it.
    expect(guard).toBeLessThan(feedCall)
  })

  test('the feed request is bounded by growing timeouts and mirror alternation', () => {
    const body = functionBody('fetchSavantUpdateFeed')
    expect(body).toContain('AbortSignal.timeout(timeoutMs)')
    // Retries get a longer lease each time (15s -> 30s -> 45s) instead of one
    // fixed 10s shot, and they alternate between the two mirrors.
    expect(source).toContain('const SAVANT_FEED_TIMEOUTS_MS = [15_000, 30_000, 45_000]')
    expect(body).toContain('mirrors[index % mirrors.length]')
  })

  test('path 1 — the whenReady startup timer goes through the gated auto-update', () => {
    const body = functionBody('savantAutoUpdate')
    expect(body).toContain('isInstallInProgress(HERMES_HOME)')
    expect(body).toContain('await savantCheckUpdate()')
    // The timer itself registers the gated function, never a bare check.
    expect(source).toContain('setTimeout(() => void savantAutoUpdate(), SAVANT_AUTO_UPDATE_DELAY_MS)')
  })

  test('path 2 — savant:update-check IPC is a thin alias of the gated check', () => {
    expect(source).toContain("ipcMain.handle('savant:update-check', async () => savantCheckUpdate())")
  })

  test('path 3 — hermes:updates:check reaches the gated check through reconcile', () => {
    const reconcile = functionBody('reconcileFeedAvailability')
    expect(reconcile).toContain('await savantCheckUpdate()')
    expect(source).toContain("ipcMain.handle(\n  'hermes:updates:check'")
  })

  test('no unguarded second implementation of a feed request exists', () => {
    // The ONLY feed fetch lives inside fetchSavantUpdateFeed, which is reached
    // exclusively through savantCheckUpdate (the guarded funnel). A second bare
    // `fetch(` would bypass the lock and the timeout.
    const feedBody = functionBody('fetchSavantUpdateFeed')
    expect(feedBody.split('fetch(url').length - 1).toBe(1)
    expect(functionBody('savantCheckUpdate')).not.toContain('fetch(')
  })
})

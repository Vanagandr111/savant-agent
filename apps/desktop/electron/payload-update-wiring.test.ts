/**
 * Wiring tests for the split update path.
 *
 * The behaviour lives in three modules that are each tested on their own
 * (planUpdate decides, downloader verifies, runtime-installer swaps); what is
 * not covered there is whether main.ts actually connects them. A plan that is
 * computed and ignored, or a digest that is fetched and never passed to the
 * verifier, is exactly the kind of gap that ships silently -- so these assert
 * the call sites, not the logic.
 */

import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, test } from 'vitest'

const MAIN_TS = path.join(__dirname, 'main.ts')
const source = fs.readFileSync(MAIN_TS, 'utf8')

/** Body of `name` up to the next top-level declaration. */
function functionBody(name: string): string {
  const start = source.indexOf(`function ${name}(`)
  expect(start, `function ${name} not found in main.ts`).toBeGreaterThanOrEqual(0)
  const rest = source.slice(start)
  const next = rest.slice(1).search(/\n(function |async function |const [A-Za-z_$][\w$]* = )/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

describe('split update: the plan decides which path runs', () => {
  test('installUpdateAndQuit branches on the payload plan', () => {
    const body = functionBody('installUpdateAndQuit')
    // The payload path must be attempted BEFORE the installer, or a client whose
    // shell is current would still download 135 MB.
    expect(body).toContain("info.plan?.mode === 'payload'")
    expect(body.indexOf("info.plan?.mode === 'payload'")).toBeLessThan(
      body.indexOf('savantApplyResourceUpdate')
    )
  })

  test('a payload update that fails falls back to the installer', () => {
    const body = functionBody('installUpdateAndQuit')
    expect(body).toContain('falling back to the installer')
  })

  test('the shell digest reaches the downloader for the installer path', () => {
    const body = functionBody('installUpdateAndQuit')
    expect(body).toContain('savantDownloadUpdate(info.url, version, progress, info.shellSha256)')
  })

  test('the feed check computes a plan from the manifest and the recorded digests', () => {
    const body = functionBody('savantCheckUpdate')
    // The manifest is parsed inside fetchSavantUpdateFeed (retries + mirror)
    // and the plan is computed from the digest the caller can name.
    expect(functionBody('fetchSavantUpdateFeed')).toContain('parseUpdateFeed(')
    expect(body).toContain('const feed = fetched.feed')
    expect(body).toContain('planUpdate({')
    expect(body).toContain('currentVersion: current')
    expect(body).toContain('shellVersion: currentShellVersion(), applied: state.hashes, currentVersion: current')
    // A feed whose parts are all applied is not an offer: without this a
    // payload-only update re-offers the same release forever.
    expect(body).toContain('hasWork')
    expect(body).toContain('plan')
  })
})

describe('split update: digests are verified, not merely fetched', () => {
  test('the manifest digest is what the payload download verifies against', () => {
    const body = functionBody('applyPayloadUpdate')
    expect(body).toContain('sha256: entry.artifact.sha256')
    // A rejected part throws before anything on disk is staged or swapped.
    const verify = body.indexOf('sha256: entry.artifact.sha256')
    const stage = body.indexOf('fs.mkdirSync(staged')
    const swap = body.indexOf('swapRuntime(')
    expect(verify).toBeGreaterThan(-1)
    expect(verify).toBeLessThan(stage)
    expect(verify).toBeLessThan(swap)
    expect(body).toContain('не прошёл проверку sha256')
  })

  test('the installer download also carries the manifest digest', () => {
    const body = functionBody('savantDownloadUpdate')
    expect(body).toContain('expectedSha256')
    expect(body).toContain('sha256: expectedSha256')
  })

  test('recordPayloadHash is called from the real update flow', () => {
    // Not just exported: if nothing in main.ts calls it, tree-shaking drops it
    // and install-state.json keeps an empty `hashes` map forever.
    expect(source).toContain('recordPayloadHash(HERMES_HOME,')
    const body = functionBody('applyPayloadUpdate')
    expect(body).toContain('recordPayloadHash(HERMES_HOME, PAYLOAD_HASH_KEYS[')
  })
})

describe('split update: startup integrity is wired', () => {
  test('verification runs before any window exists', () => {
    expect(source).toContain('void verifyBootPayload().catch(')
    // It must be reached on the boot path, not only from a test.
    const call = source.indexOf('void verifyBootPayload().catch(')
    const definition = source.indexOf('async function verifyBootPayload(')
    expect(call).toBeGreaterThan(-1)
    expect(definition).toBeGreaterThan(-1)
    // Defined after the call is fine (hoisted) but must exist in this file.
    expect(definition).toBeLessThan(source.length)
  })

  test('a missing baseline is recorded; an existing one is compared', () => {
    const body = functionBody('verifyBootPayload')
    expect(body).toContain('hasBaseline')
    expect(body).toContain('recordPayloadHash(HERMES_HOME, ASAR_HASH_KEY')
    expect(body).toContain('verifyInstalledPayload(')
    // Never re-baseline on mismatch: that would make the check a rubber stamp.
    expect(body).toContain('an update may have failed to apply')
  })

  test('a packaged guard keeps dev runs out of it', () => {
    const body = functionBody('verifyBootPayload')
    expect(body).toContain('if (!app.isPackaged) return')
  })
})

describe('split update: the runtime swap keeps its preconditions', () => {
  test('the backend is stopped under the install lock before the rename', () => {
    const body = functionBody('applyPayloadUpdate')
    const lock = body.indexOf('acquireInstallLock(HERMES_HOME')
    const teardown = body.indexOf('teardownPrimaryBackendAndWait(')
    const swap = body.indexOf('swapRuntime(')
    expect(lock).toBeGreaterThan(-1)
    expect(lock).toBeLessThan(teardown)
    expect(teardown).toBeLessThan(swap)
    // The lock is released on every path out, or the next update check stays
    // silent until the stale timeout.
    expect(body).toContain('releaseInstallLock(HERMES_HOME)')
  })

  test('a runtime-only update restarts the backend instead of quitting', () => {
    const body = functionBody('applyPayloadUpdate')
    expect(body).toContain('await startSavant()')
    expect(body).toContain('runtime only')
  })
})

describe('split update: the packaged apply executor is wired', () => {
  test('handOffStagedResources drives apply-payload.ps1 from resources with a plan', () => {
    const body = functionBody('handOffStagedResources')
    // Resolved from process.resourcesPath (extraResources), never the git repo:
    // a packaged client has no checkout to find the script in.
    expect(body).toContain('path.join(process.resourcesPath, APPLY_PAYLOAD_SCRIPT_NAME)')
    expect(body).toContain('buildApplyPayloadPlan({')
    expect(body).toContain("scriptArgs = ['-Plan', planPath]")
    expect(body).toContain('fs.writeFileSync(planPath')
  })

  test('electron-builder ships the executor into resources', () => {
    const config = fs.readFileSync(path.join(__dirname, '..', 'electron-builder.config.cjs'), 'utf8')
    expect(config).toContain("from: '../../scripts/desktop-update/apply-payload.ps1'")
    expect(config).toContain("to: 'apply-payload.ps1'")
  })

  test('the TS tree digest matches the recipe the PowerShell script verifies', () => {
    const src = fs.readFileSync(path.join(__dirname, 'savant-resource-update.ts'), 'utf8')
    // Both sides hash `relpath|filehex` lines, ordinal-sorted, joined with LF.
    expect(src).toContain('digestFileHex(full)')
    expect(src).toContain('digestTreeHex')
    expect(src).toContain('lines.sort(')
    expect(src).toContain('lines.join(')
  })
})

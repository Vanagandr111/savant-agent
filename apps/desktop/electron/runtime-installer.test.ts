/**
 * Crash-safety of the runtime swap, plus the protections ported from
 * hermes_cli/update_cmd_zip.py.
 *
 * Every case here is a state a real interruption can leave on disk: the point of
 * the three-file dance (staging / hermes-agent / .old-<ts>) is that each of
 * these has exactly one sane resolution, and that resolution never involves
 * losing a runtime that was already working.
 *
 * The deletion rule is the one worth reading twice: without a journal naming
 * the path, recoverSwap repairs but never removes -- a directory wearing the
 * prefix may be the user's own, which is the mistake the zip self-update path
 * had to learn out of.
 *
 * Runs against a real temp filesystem -- rename semantics are the thing under
 * test, so a mocked fs would prove nothing.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  dirtyCheckoutPaths,
  isRuntimeUsable,
  journalPath,
  readSwapJournal,
  recoverSwap,
  runtimeDir,
  stagingDir,
  swapRuntime
} from './runtime-installer'

let home: string

/** Build a tree that `isRuntimeUsable` accepts (or rejects, with `broken`). */
function makeRuntime(root: string, broken = false): void {
  fs.mkdirSync(path.join(root, 'hermes_cli'), { recursive: true })
  fs.mkdirSync(path.join(root, 'plugins', 'model-providers', 'savant'), { recursive: true })
  if (!broken) {
    fs.writeFileSync(path.join(root, 'hermes_cli', 'main.py'), 'print("runtime")\n', 'utf8')
    fs.writeFileSync(path.join(root, 'plugins', 'model-providers', 'savant', 'plugin.yaml'), 'name: savant\n', 'utf8')
  }
  fs.writeFileSync(path.join(root, 'MARKER'), root, 'utf8')
}

function listDirs(prefix: string): string[] {
  return fs
    .readdirSync(home, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name.startsWith(prefix))
    .map(e => e.name)
    .sort()
}

/** A journal describing the given swap, as a crashed run would leave it. */
function writeJournal(fields: {
  staging: string | null
  outgoing: string | null
  phase: string
}): void {
  fs.writeFileSync(
    journalPath(home),
    JSON.stringify({
      schemaVersion: 1,
      live: runtimeDir(home),
      staging: fields.staging,
      outgoing: fields.outgoing,
      phase: fields.phase,
      at: 1
    }),
    'utf8'
  )
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-swap-'))
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

describe('swapRuntime', () => {
  test('installs the staging tree and removes the previous one', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)
    fs.writeFileSync(path.join(staging, 'NEW'), 'x', 'utf8')

    const result = swapRuntime({ home, staging, now: 1_000 })

    expect(result).toMatchObject({ ok: true, action: 'installed' })
    expect(fs.existsSync(path.join(runtimeDir(home), 'NEW'))).toBe(true)
    // Both siblings are gone: no .old, no staging left behind.
    expect(listDirs('.old-')).toEqual([])
    expect(listDirs('staging-')).toEqual([])
  })

  test('refuses a staging tree that is not a runtime and touches nothing', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    fs.mkdirSync(staging, { recursive: true })

    const result = swapRuntime({ home, staging })

    expect(result.ok).toBe(false)
    // The live runtime survived the refusal.
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(listDirs('.old-')).toEqual([])
  })

  test('a hand-written .env survives the swap', () => {
    // The payload never ships .env, but hermes_cli/main.py reads it as the
    // project env: losing it to a rename would silently drop the user's config.
    makeRuntime(runtimeDir(home))
    fs.writeFileSync(path.join(runtimeDir(home), '.env'), 'MY_TOKEN=keep-me\n', 'utf8')
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    const result = swapRuntime({ home, staging, now: 3_000 })

    expect(result.ok).toBe(true)
    expect(fs.readFileSync(path.join(runtimeDir(home), '.env'), 'utf8')).toBe('MY_TOKEN=keep-me\n')
    expect(listDirs('.old-')).toEqual([])
  })

  test('a rename failure leaves both trees for recovery instead of deleting', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    // Make the live tree un-renamable: an open handle is the Windows shape of
    // this failure, and a read-only parent is the POSIX one.
    const blocked = path.join(home, 'blocker')
    fs.mkdirSync(blocked, { recursive: true })
    const original = fs.renameSync
    let injected = false
    // Inject a single failure on the outgoing rename, then restore.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    ;(fs as any).renameSync = (from: string, to: string) => {
      if (!injected && from === runtimeDir(home)) {
        injected = true
        throw new Error('simulated EPERM')
      }
      return original(from, to)
    }
    let result
    try {
      result = swapRuntime({ home, staging, now: 2_000 })
    } finally {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(fs as any).renameSync = original
    }

    expect(result.ok).toBe(false)
    expect(fs.existsSync(staging)).toBe(true)
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    // The journal survives the crash, still at the phase that failed: nothing
    // was renamed aside, so `outgoing` was never recorded.
    const journal = readSwapJournal(home)
    expect(journal?.phase).toBe('begun')
    expect(journal?.outgoing).toBeNull()
    expect(journal?.staging).toBe(staging)
  })

  test('a failure after the live tree moved aside is recoverable from the journal', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    const original = fs.renameSync
    let injected = false
    // Fail the PROMOTION (staging -> live): by then the live tree is already
    // at .old-<ts>, which is the state recovery has to resolve.
    ;(fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((from: string, to: string) => {
      if (!injected && from === staging) {
        injected = true
        throw new Error('simulated EPERM')
      }
      return original(from, to)
    }) as typeof fs.renameSync

    let result
    try {
      result = swapRuntime({ home, staging, now: 4_000 })
    } finally {
      ;(fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = original
    }

    expect(result.ok).toBe(false)
    const journal = readSwapJournal(home)
    expect(journal?.phase).toBe('renamed-out')
    expect(journal?.outgoing).toBe(path.join(home, '.old-4000'))
    expect(fs.existsSync(path.join(home, '.old-4000'))).toBe(true)
    expect(fs.existsSync(staging)).toBe(true)
  })
})

describe('swapRuntime — owner lock', () => {
  test('refuses when the caller does not hold the install lock', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    const result = swapRuntime({ home, staging }, { held: false, reason: 'another install owns this home' })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('another install owns this home')
    // Nothing moved and no journal was written.
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(isRuntimeUsable(staging)).toBe(true)
    expect(fs.existsSync(journalPath(home))).toBe(false)
  })

  test('a held lock proceeds normally', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    expect(swapRuntime({ home, staging }, { held: true })).toMatchObject({ ok: true, action: 'installed' })
  })

  test('the lock defaults to held, so a caller that forgot is still allowed', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    expect(swapRuntime({ home, staging })).toMatchObject({ ok: true, action: 'installed' })
  })
})

describe('swapRuntime — dirty guard', () => {
  test('refuses to replace a checkout that carries local changes', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    const result = swapRuntime({
      home,
      staging,
      deps: { isDirty: () => [' M hermes_cli/auth.py', '?? notes.txt'] }
    })

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.reason).toContain('refusing to replace a checkout with local changes')
    expect(result.reason).toContain('hermes_cli/auth.py')
    // The working tree is untouched and no journal was written.
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(fs.existsSync(path.join(runtimeDir(home), 'MARKER'))).toBe(true)
    expect(fs.existsSync(journalPath(home))).toBe(false)
  })

  test('a clean checkout is swapped', () => {
    makeRuntime(runtimeDir(home))
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)

    expect(swapRuntime({ home, staging, deps: { isDirty: () => [] } })).toMatchObject({ ok: true })
  })

  test('a non-checkout live tree needs no git at all', () => {
    // An install from runtime.zip has no `.git`: the guard returns null rather
    // than spawning git against a directory that cannot answer.
    makeRuntime(runtimeDir(home))
    expect(dirtyCheckoutPaths(runtimeDir(home))).toBeNull()
  })

  test('a checkout whose status cannot be read counts as dirty', () => {
    const checkout = path.join(home, 'checkout')
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true })

    expect(
      dirtyCheckoutPaths(checkout, () => {
        throw new Error('git blew up')
      })
    ).toEqual(['<unreadable git status>'])
  })

  test('a clean checkout reports nothing, a dirty one lists its paths', () => {
    const checkout = path.join(home, 'checkout')
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true })

    expect(dirtyCheckoutPaths(checkout, () => '')).toEqual([])
    expect(dirtyCheckoutPaths(checkout, () => ' M agent/run_agent.py\n?? notes.txt\n')).toEqual([
      'M agent/run_agent.py',
      '?? notes.txt'
    ])
  })

  test('runtime metadata files written by bootstrap do not block a payload swap', () => {
    const checkout = path.join(home, 'checkout')
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true })
    const status = [
      '?? .runtime-stamp.json',
      '?? .hermes-bootstrap-complete',
      '?? install-stamp.json',
      '?? user-notes.txt'
    ].join('\n')
    expect(dirtyCheckoutPaths(checkout, () => status)).toEqual(['?? user-notes.txt'])
  })
})

describe('recoverSwap — journal-driven settlement', () => {
  test('phase promoted finishes and drops only what the journal recorded', () => {
    const staging = stagingDir(home, '1.0.67')
    const old = path.join(home, '.old-1000')
    makeRuntime(runtimeDir(home))
    fs.mkdirSync(old, { recursive: true })
    writeJournal({ staging, outgoing: old, phase: 'promoted' })

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-finished' })
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.existsSync(journalPath(home))).toBe(false)
  })

  test('phase renamed-out puts the previous runtime back', () => {
    const staging = stagingDir(home, '1.0.67')
    const old = path.join(home, '.old-1000')
    makeRuntime(staging) // the new tree, never promoted
    makeRuntime(old) // the previous one, renamed aside
    writeJournal({ staging, outgoing: old, phase: 'renamed-out' })

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-rollback' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(fs.existsSync(old)).toBe(false)
    expect(fs.existsSync(staging)).toBe(false)
    expect(fs.existsSync(journalPath(home))).toBe(false)
  })

  test('phase begun drops staging and leaves the live tree alone', () => {
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(runtimeDir(home))
    makeRuntime(staging, /* broken */ true)
    writeJournal({ staging, outgoing: null, phase: 'begun' })

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'nothing-to-do' })
    expect(fs.existsSync(staging)).toBe(false)
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(fs.existsSync(journalPath(home))).toBe(false)
  })

  test('a path the journal never recorded is not deleted', () => {
    // Provenance: even holding a journal, only the paths it names may go. A
    // lookalike it does not mention stays put.
    const staging = stagingDir(home, '1.0.67')
    const foreign = path.join(home, '.old-9999')
    makeRuntime(runtimeDir(home))
    makeRuntime(foreign)
    writeJournal({ staging, outgoing: null, phase: 'done' })

    const result = recoverSwap(home)

    expect(result.ok).toBe(true)
    expect(fs.existsSync(foreign)).toBe(true)
  })

  test('a corrupt journal vouches for nothing', () => {
    makeRuntime(runtimeDir(home))
    fs.writeFileSync(journalPath(home), 'not json at all', 'utf8')

    expect(readSwapJournal(home)).toBeNull()
    // Repair-only path: no deletion, no crash.
    expect(recoverSwap(home)).toMatchObject({ ok: true, action: 'nothing-to-do' })
  })

  test('a journal from another schema is ignored', () => {
    makeRuntime(runtimeDir(home))
    fs.writeFileSync(
      journalPath(home),
      JSON.stringify({ schemaVersion: 99, live: 'x', staging: 'y', phase: 'done' })
    )

    expect(readSwapJournal(home)).toBeNull()
  })
})

describe('recoverSwap — repairing without a journal', () => {
  test('a complete staging tree is promoted when the live path is gone', () => {
    // No journal: repair is allowed, deletion is not.
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)
    const old = path.join(home, '.old-1000')
    makeRuntime(old)
    expect(fs.existsSync(runtimeDir(home))).toBe(false)

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-finished' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    // Consumed by the promotion, so it is gone by construction.
    expect(fs.existsSync(staging)).toBe(false)
    // The backup is NOT ours to delete without a journal.
    expect(fs.existsSync(old)).toBe(true)
  })

  test('the previous runtime is rolled back without being swept', () => {
    const old = path.join(home, '.old-1000')
    makeRuntime(old)
    expect(fs.existsSync(runtimeDir(home))).toBe(false)

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-rollback' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
  })

  test('an unusable staging tree is not promoted; the previous runtime returns', () => {
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging, /* broken */ true)
    const old = path.join(home, '.old-1000')
    makeRuntime(old)

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-rollback' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    // Kept: nothing proves this run created them.
    expect(fs.existsSync(staging)).toBe(true)
  })

  test('leftovers beside a healthy runtime are kept, not swept', () => {
    makeRuntime(runtimeDir(home))
    makeRuntime(path.join(home, '.old-1000'))
    makeRuntime(stagingDir(home, '1.0.66'))

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'nothing-to-do' })
    expect(listDirs('.old-')).toEqual(['.old-1000'])
    expect(listDirs('staging-')).toEqual(['staging-1.0.66'])
  })

  test('nothing on disk reports no-op rather than an error', () => {
    const result = recoverSwap(home)
    expect(result).toMatchObject({ ok: true, action: 'nothing-to-do' })
  })

  test('nothing usable anywhere is a clean failure, not a crash', () => {
    makeRuntime(stagingDir(home, '1.0.67'), /* broken */ true)
    makeRuntime(path.join(home, '.old-1000'), /* broken */ true)

    const result = recoverSwap(home)

    expect(result.ok).toBe(false)
    // Reported rather than swept: a broken tree may still be worth inspecting.
    expect(listDirs('staging-')).toEqual(['staging-1.0.67'])
    expect(listDirs('.old-')).toEqual(['.old-1000'])
  })
})

describe('isRuntimeUsable', () => {
  test('needs both the entrypoint and the provider plugin', () => {
    const dir = path.join(home, 'rt')
    makeRuntime(dir, /* broken */ true)
    expect(isRuntimeUsable(dir)).toBe(false)

    fs.writeFileSync(path.join(dir, 'hermes_cli', 'main.py'), 'print()\n', 'utf8')
    expect(isRuntimeUsable(dir)).toBe(false)

    fs.writeFileSync(path.join(dir, 'plugins', 'model-providers', 'savant', 'plugin.yaml'), 'name: savant\n', 'utf8')
    expect(isRuntimeUsable(dir)).toBe(true)
  })

  test('a missing directory is not usable', () => {
    expect(isRuntimeUsable(path.join(home, 'absent'))).toBe(false)
  })
})

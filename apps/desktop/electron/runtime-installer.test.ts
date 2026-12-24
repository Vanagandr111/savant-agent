/**
 * Crash-safety of the runtime swap.
 *
 * Every case here is a state a real interruption can leave on disk: the point of
 * the three-file dance (staging / hermes-agent / .old-<ts>) is that each of
 * these has exactly one sane resolution, and that resolution never involves
 * losing a runtime that was already working.
 *
 * Runs against a real temp filesystem -- rename semantics are the thing under
 * test, so a mocked fs would prove nothing.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { isRuntimeUsable, recoverSwap, runtimeDir, stagingDir, swapRuntime } from './runtime-installer'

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
  })
})

describe('recoverSwap — resolving an interrupted swap', () => {
  test('a complete staging tree finishes the swap when the live path is gone', () => {
    // Crash shape: old renamed to .old, staging not yet promoted.
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging)
    const old = path.join(home, '.old-1000')
    makeRuntime(old)
    expect(fs.existsSync(runtimeDir(home))).toBe(false)

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-finished' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(fs.existsSync(path.join(old, 'MARKER'))).toBe(false)
    expect(listDirs('.old-')).toEqual([])
    expect(listDirs('staging-')).toEqual([])
  })

  test('without a staging tree the previous runtime is rolled back', () => {
    const old = path.join(home, '.old-1000')
    makeRuntime(old)
    expect(fs.existsSync(runtimeDir(home))).toBe(false)

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-rollback' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(listDirs('.old-')).toEqual([])
  })

  test('an unusable staging tree is dropped and the previous runtime restored', () => {
    const staging = stagingDir(home, '1.0.67')
    makeRuntime(staging, /* broken */ true) // no plugin.yaml / main.py
    const old = path.join(home, '.old-1000')
    makeRuntime(old)

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-rollback' })
    expect(isRuntimeUsable(runtimeDir(home))).toBe(true)
    expect(listDirs('staging-')).toEqual([])
  })

  test('a healthy runtime just has its leftovers swept', () => {
    makeRuntime(runtimeDir(home))
    makeRuntime(path.join(home, '.old-1000'))
    makeRuntime(stagingDir(home, '1.0.66'))

    const result = recoverSwap(home)

    expect(result).toMatchObject({ ok: true, action: 'recovered-finished' })
    expect(listDirs('.old-')).toEqual([])
    expect(listDirs('staging-')).toEqual([])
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
    // The junk is swept so the next attempt starts from a clean home.
    expect(listDirs('staging-')).toEqual([])
    expect(listDirs('.old-')).toEqual([])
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

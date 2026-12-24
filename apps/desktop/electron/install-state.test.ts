import fs from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  LOCK_STALE_MS,
  MAX_INSTALL_ATTEMPTS,
  acquireInstallLock,
  beginAttempt,
  cancelAttempt,
  completeAttempt,
  failAttempt,
  installLockPath,
  installStatePath,
  isInstallInProgress,
  isTerminal,
  migrateLegacyInstallState,
  nextResumeStage,
  readInstallLock,
  readInstallState,
  recordPayloadHash,
  recordStage,
  refreshInstallLock,
  releaseInstallLock,
  resetAttempts,
  writeInstallState
} from './install-state'

let home: string
/** A genuinely ALIVE foreign pid: a fake pid dies to ESRCH and would be (correctly) broken as stale. */
let foreignPid: number
let foreign: ChildProcess

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'savant-install-state-'))
  foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  foreignPid = foreign.pid!
})

afterEach(() => {
  try {
    foreign.kill()
  } catch {
    /* already gone */
  }
  fs.rmSync(home, { recursive: true, force: true })
})

describe('install state (single writer, write-ahead attempts)', () => {
  test('missing or corrupt file yields the empty state, never throws', () => {
    const fresh = readInstallState(home)
    expect(fresh.attempts).toBe(0)
    expect(fresh.phase).toBe('idle')
    expect(fresh.stages).toEqual([])

    fs.mkdirSync(home, { recursive: true })
    fs.writeFileSync(installStatePath(home), '{ not json', 'utf8')
    expect(readInstallState(home).attempts).toBe(0)
  })

  test('write is atomic: no .tmp sibling survives a write', () => {
    writeInstallState(home, { version: '1.0.67' })
    const leftovers = fs.readdirSync(home).filter(name => name.endsWith('.tmp'))
    expect(leftovers).toEqual([])
    expect(readInstallState(home).version).toBe('1.0.67')
  })

  test('attempts are written AHEAD: a crash before completion still counts', () => {
    // beginAttempt bumps the counter and takes the lock before any work runs.
    const started = beginAttempt(home, { version: '1.0.67' })
    expect(started.ok).toBe(true)
    expect(readInstallState(home).attempts).toBe(1)
    expect(isInstallInProgress(home)).toBe(true)

    // Simulate a crash: the process never calls failAttempt/completeAttempt.
    releaseInstallLock(home)
    expect(readInstallState(home).attempts).toBe(1)
  })

  test('two failed attempts reach the terminal phase and stop the loop', () => {
    beginAttempt(home, { version: '1.0.67' })
    let state = failAttempt(home, { stage: 'repository', message: 'clone failed' })
    expect(state.phase).toBe('failed')
    expect(isTerminal(state)).toBe(false)

    beginAttempt(home, { version: '1.0.67' })
    state = failAttempt(home, { stage: 'python-deps', message: 'network' })
    expect(state.attempts).toBe(2)
    expect(state.phase).toBe('terminal')
    expect(isTerminal(state)).toBe(true)
    expect(isInstallInProgress(home)).toBe(false)
  })

  test('a successful attempt resets the counter so the next run starts clean', () => {
    beginAttempt(home, { version: '1.0.67' })
    failAttempt(home, { stage: 'repository', message: 'x' })
    beginAttempt(home, { version: '1.0.67' })
    const done = completeAttempt(home, { version: '1.0.67' })
    expect(done.attempts).toBe(0)
    expect(done.phase).toBe('ready')
    expect(isInstallInProgress(home)).toBe(false)
    expect(isTerminal(done)).toBe(false)
  })

  test('failAttempt records the failing stage in the journal', () => {
    beginAttempt(home, { version: '1.0.67' })
    recordStage(home, 'repository', 'done')
    failAttempt(home, { stage: 'python-deps', message: 'boom' })
    const state = readInstallState(home)
    const failed = state.stages.find(s => s.name === 'python-deps')
    expect(failed?.state).toBe('failed')
    expect(state.lastError?.message).toBe('boom')
  })
})

describe('install lock (pid + heartbeat liveness)', () => {
  test('a live holder blocks a second process', () => {
    expect(acquireInstallLock(home, { pid: process.pid })).toMatchObject({ ok: true })
    // A foreign pid that heartbeat-ed now is live → refused.
    fs.writeFileSync(
      installLockPath(home),
      JSON.stringify({ pid: foreignPid, startTime: Date.now(), heartbeatAt: Date.now(), phase: 'installing' })
    )
    const result = acquireInstallLock(home, { pid: process.pid + 1 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.holder.pid).toBe(foreignPid)
  })

  test('a stale lock (no heartbeat for LOCK_STALE_MS) is broken, not a dead end', () => {
    const staleAt = Date.now() - LOCK_STALE_MS - 1
    fs.writeFileSync(
      installLockPath(home),
      JSON.stringify({ pid: 999_999, startTime: staleAt, heartbeatAt: staleAt, phase: 'installing' })
    )
    expect(isInstallInProgress(home)).toBe(false)
    const result = acquireInstallLock(home, { pid: process.pid })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.stale).toBe(true)
      expect(result.brokenPid).toBe(999_999)
    }
    expect(isInstallInProgress(home)).toBe(true)
  })

  test('a dead pid is not live even with a fresh heartbeat (crash, no cleanup)', () => {
    fs.writeFileSync(
      installLockPath(home),
      JSON.stringify({ pid: 999_998, startTime: Date.now(), heartbeatAt: Date.now(), phase: 'installing' })
    )
    expect(isInstallInProgress(home)).toBe(false)
    expect(acquireInstallLock(home, { pid: process.pid }).ok).toBe(true)
  })

  test('the holder refreshes its own heartbeat; a foreign pid cannot', () => {
    acquireInstallLock(home, { pid: process.pid })
    const before = readInstallLock(home)?.heartbeatAt
    refreshInstallLock(home, { now: Date.now() + 1000 })
    expect(readInstallLock(home)!.heartbeatAt).toBeGreaterThanOrEqual(before!)

    fs.writeFileSync(
      installLockPath(home),
      JSON.stringify({ pid: 999_997, startTime: Date.now(), heartbeatAt: Date.now(), phase: 'x' })
    )
    refreshInstallLock(home, { now: Date.now() + 5000 })
    expect(readInstallLock(home)!.pid).toBe(999_997)
  })

  test('beginAttempt refuses when another live process holds the lock', () => {
    fs.writeFileSync(
      installLockPath(home),
      JSON.stringify({ pid: foreignPid, startTime: Date.now(), heartbeatAt: Date.now(), phase: 'installing' })
    )
    const result = beginAttempt(home, { version: '1.0.67' })
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('locked')
    // A refused attempt must NOT consume a try.
    expect(readInstallState(home).attempts).toBe(0)
  })

  test('release removes the lock file', () => {
    acquireInstallLock(home, { pid: process.pid })
    releaseInstallLock(home)
    expect(fs.existsSync(installLockPath(home))).toBe(false)
    expect(isInstallInProgress(home)).toBe(false)
  })
})

describe('stage journal and resume', () => {
  test('resume starts at the first stage not recorded done', () => {
    const state = writeInstallState(home, {
      stages: [
        { name: 'prerequisites', state: 'done', at: 1 },
        { name: 'repository', state: 'done', at: 2 },
        { name: 'venv', state: 'failed', at: 3 }
      ]
    })
    expect(nextResumeStage(state, ['prerequisites', 'repository', 'venv', 'config'])).toBe('venv')
  })

  test('a violated precondition beats the journal (deleted repo → back to repository)', () => {
    const state = writeInstallState(home, {
      stages: [
        { name: 'repository', state: 'done', at: 1 },
        { name: 'python-deps', state: 'done', at: 2 }
      ]
    })
    const resume = nextResumeStage(state, ['repository', 'python-deps', 'config'], {
      repository: () => false // repo dir gone
    })
    expect(resume).toBe('repository')
  })

  test('all done with intact preconditions → nothing to resume', () => {
    const state = writeInstallState(home, {
      stages: [
        { name: 'repository', state: 'done', at: 1 },
        { name: 'python-deps', state: 'done', at: 2 }
      ]
    })
    expect(nextResumeStage(state, ['repository', 'python-deps'], { repository: () => true })).toBeNull()
  })
})

describe('terminal screen condition', () => {
  test('attempts at the cap make the state terminal even if phase lags', () => {
    const state = writeInstallState(home, { attempts: MAX_INSTALL_ATTEMPTS, phase: 'failed' })
    expect(isTerminal(state)).toBe(true)
  })

  test('below the cap the state is not terminal', () => {
    const state = writeInstallState(home, { attempts: 1, phase: 'failed' })
    expect(isTerminal(state)).toBe(false)
  })

  test('«Повторить» hands the attempts back so the terminal state clears', () => {
    beginAttempt(home, { version: '1.0.67' })
    failAttempt(home, { stage: 'repository', message: 'x' })
    beginAttempt(home, { version: '1.0.67' })
    const dead = failAttempt(home, { stage: 'python-deps', message: 'y' })
    expect(isTerminal(dead)).toBe(true)

    const retried = resetAttempts(home)
    expect(retried.attempts).toBe(0)
    expect(retried.phase).toBe('idle')
    expect(isTerminal(retried)).toBe(false)
    // The retry must be able to take the lock again.
    expect(isInstallInProgress(home)).toBe(false)
    expect(beginAttempt(home, { version: '1.0.67' }).ok).toBe(true)
  })

  test('a user cancel returns the attempt instead of burning the cap', () => {
    beginAttempt(home, { version: '1.0.67' })
    expect(readInstallState(home).attempts).toBe(1)
    cancelAttempt(home)
    expect(readInstallState(home).attempts).toBe(0)
    expect(isInstallInProgress(home)).toBe(false)
    // Two cancels in a row never reach the terminal screen.
    beginAttempt(home, { version: '1.0.67' })
    cancelAttempt(home)
    beginAttempt(home, { version: '1.0.67' })
    cancelAttempt(home)
    expect(isTerminal(readInstallState(home))).toBe(false)
  })

  test('cancelling never drives the counter below zero', () => {
    cancelAttempt(home)
    cancelAttempt(home)
    expect(readInstallState(home).attempts).toBe(0)
  })
})

describe('payload digests are recorded before a swap', () => {
  test('a verified digest lands in state and survives a re-read', () => {
    recordPayloadHash(home, 'runtime.zip', 'a'.repeat(64))
    expect(readInstallState(home).hashes['runtime.zip']).toBe('a'.repeat(64))
    // A re-read (new process) sees it: this is what answers "was it verified?"
    expect(readInstallState(home).hashes['runtime.zip']).toBe('a'.repeat(64))
  })

  test('recording the same digest twice does not rewrite the file', () => {
    recordPayloadHash(home, 'app.asar', 'b'.repeat(64), { now: 1_000 })
    const before = readInstallState(home).updatedAt
    recordPayloadHash(home, 'app.asar', 'b'.repeat(64), { now: 5_000 })
    expect(readInstallState(home).updatedAt).toBe(before)
  })

  test('a changed digest replaces the old one and keeps the others', () => {
    recordPayloadHash(home, 'app.asar', 'b'.repeat(64))
    recordPayloadHash(home, 'runtime.zip', 'c'.repeat(64))
    recordPayloadHash(home, 'app.asar', 'd'.repeat(64))

    const hashes = readInstallState(home).hashes
    expect(hashes['app.asar']).toBe('d'.repeat(64))
    expect(hashes['runtime.zip']).toBe('c'.repeat(64))
  })

  test('recording a digest does not disturb attempts or the lock', () => {
    beginAttempt(home, { version: '1.0.67' })
    recordPayloadHash(home, 'runtime.zip', 'a'.repeat(64))
    const state = readInstallState(home)
    expect(state.attempts).toBe(1)
    expect(state.version).toBe('1.0.67')
    expect(isInstallInProgress(home)).toBe(true)
  })
})

describe('migration from the legacy four-marker layout', () => {
  test('a home with the completion marker becomes ready with zero attempts', () => {
    fs.mkdirSync(path.join(home, 'hermes-agent'), { recursive: true })
    fs.writeFileSync(path.join(home, 'hermes-agent', '.hermes-bootstrap-complete'), '{}', 'utf8')

    expect(migrateLegacyInstallState(home)).toBe(true)
    const state = readInstallState(home)
    expect(state.phase).toBe('ready')
    expect(state.attempts).toBe(0)
    expect(isTerminal(state)).toBe(false)
  })

  test('the migration is one-shot: a second run leaves the state alone', () => {
    fs.mkdirSync(path.join(home, 'hermes-agent'), { recursive: true })
    fs.writeFileSync(path.join(home, 'hermes-agent', '.hermes-bootstrap-complete'), '{}', 'utf8')
    expect(migrateLegacyInstallState(home)).toBe(true)

    // A real failure is recorded afterwards; migration must not wipe it.
    beginAttempt(home, { version: '1.0.67' })
    failAttempt(home, { stage: 'repository', message: 'boom' })
    expect(migrateLegacyInstallState(home)).toBe(false)
    expect(readInstallState(home).attempts).toBe(1)
    expect(readInstallState(home).lastError?.message).toBe('boom')
  })

  test('a home with no legacy marker is left untouched (first run)', () => {
    expect(migrateLegacyInstallState(home)).toBe(false)
    expect(readInstallState(home).attempts).toBe(0)
    expect(readInstallState(home).phase).toBe('idle')
  })
})

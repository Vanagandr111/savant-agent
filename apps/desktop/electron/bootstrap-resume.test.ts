/**
 * Resume semantics for the bootstrap stage journal.
 *
 * The failure being prevented: a run dies on stage 5 of 9 and the next launch
 * starts again at stage 1, re-cloning and re-installing what already succeeded.
 * The journal says what finished; `stagePreconditionsHold` says whether it is
 * STILL true — skipping on the journal alone would happily resume onto a wiped
 * checkout, which is how you get a half-built runtime instead of a loop.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { stagePreconditionsHold } from './bootstrap-runner'
import { readInstallState, recordStage, writeInstallState } from './install-state'

let home: string
let activeRoot: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-resume-home-'))
  activeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-resume-root-'))
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(activeRoot, { recursive: true, force: true })
})

describe('stagePreconditionsHold — journal is not trusted blindly', () => {
  test('repository passes only with an actual .git present', () => {
    expect(stagePreconditionsHold('repository', activeRoot, home)).toBe(false)
    fs.mkdirSync(path.join(activeRoot, '.git'), { recursive: true })
    expect(stagePreconditionsHold('repository', activeRoot, home)).toBe(true)
    // Wiped checkout after the journal said "done" → must re-run.
    fs.rmSync(path.join(activeRoot, '.git'), { recursive: true, force: true })
    expect(stagePreconditionsHold('repository', activeRoot, home)).toBe(false)
  })

  test('prerequisites needs the PM tool store', () => {
    expect(stagePreconditionsHold('prerequisites', activeRoot, home)).toBe(false)
    fs.mkdirSync(path.join(home, 'tools'), { recursive: true })
    expect(stagePreconditionsHold('prerequisites', activeRoot, home)).toBe(true)
  })

  test('python-deps is never skipped from the journal, even with installs present', () => {
    expect(stagePreconditionsHold('python-deps', activeRoot, home)).toBe(false)
    // A shared PM store from an older runtime root does not prove the current
    // checkout has a synced workspace; PM install must run to re-sync it.
    fs.mkdirSync(path.join(home, 'installs'), { recursive: true })
    expect(stagePreconditionsHold('python-deps', activeRoot, home)).toBe(false)
    expect(stagePreconditionsHold('venv', activeRoot, home)).toBe(false)
  })

  test('stages with no provable artifact are never skipped', () => {
    for (const name of ['gateway', 'setup', 'complete']) {
      expect(stagePreconditionsHold(name, activeRoot, home)).toBe(false)
    }
  })

  test('an unknown stage name is not skipped', () => {
    expect(stagePreconditionsHold('some-future-stage', activeRoot, home)).toBe(false)
  })
})

describe('stage journal in install-state.json', () => {
  test('a completed stage is recorded as done and survives a restart', () => {
    recordStage(home, 'repository', 'done')
    const state = readInstallState(home)
    expect(state.stages.find(s => s.name === 'repository')?.state).toBe('done')

    // A fresh read (new process) still sees it — the journal is on disk.
    expect(readInstallState(home).stages.some(s => s.name === 'repository' && s.state === 'done')).toBe(true)
  })

  test('a failed stage is recorded and is not treated as done', () => {
    recordStage(home, 'repository', 'done')
    recordStage(home, 'python-deps', 'failed')
    const state = readInstallState(home)
    expect(state.stages.find(s => s.name === 'python-deps')?.state).toBe('failed')
    expect(state.stages.filter(s => s.state === 'done').map(s => s.name)).toEqual(['repository'])
  })

  test('re-recording a stage replaces its old entry rather than duplicating it', () => {
    recordStage(home, 'repository', 'done')
    recordStage(home, 'repository', 'failed')
    const state = readInstallState(home)
    expect(state.stages.filter(s => s.name === 'repository')).toHaveLength(1)
    expect(state.stages.find(s => s.name === 'repository')?.state).toBe('failed')
  })

  test('the install lock and attempts survive a stage write (one state file)', () => {
    writeInstallState(home, { attempts: 1, version: '1.0.67' })
    recordStage(home, 'repository', 'done')
    const state = readInstallState(home)
    expect(state.attempts).toBe(1)
    expect(state.version).toBe('1.0.67')
    expect(state.stages).toHaveLength(1)
  })
})

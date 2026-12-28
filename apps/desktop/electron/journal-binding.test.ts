import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, test } from 'vitest'

import { bindInstallJournal, installJournalKey, recordStage } from './install-state'

let home: string | null = null
afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true })
  home = null
})

describe('install journal bound to (runtimeRoot, commit)', () => {
  test('changing the runtime path invalidates completed stages', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-root-'))
    const first = bindInstallJournal(home, 'C:/home/savant-agent', 'a'.repeat(40))
    expect(first.reset).toBe(false)
    recordStage(home, 'venv', 'done')
    recordStage(home, 'python-deps', 'done')

    // Old root's journal says everything is done, but the new runtime path
    // (savant-agent → hermes-agent) has no synced workspace yet.
    const second = bindInstallJournal(home, 'C:/home/hermes-agent', 'a'.repeat(40))
    expect(second.reset).toBe(true)
    expect(second.previousKey).toBe(installJournalKey('C:/home/savant-agent', 'a'.repeat(40)))
    expect(second.state.stages).toEqual([])
  })

  test('changing the target commit invalidates completed stages', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-commit-'))
    bindInstallJournal(home, 'C:/home/hermes-agent', 'a'.repeat(40))
    recordStage(home, 'python-deps', 'done')

    const next = bindInstallJournal(home, 'C:/home/hermes-agent', 'b'.repeat(40))
    expect(next.reset).toBe(true)
    expect(next.state.stages).toEqual([])
    expect(next.state.journalKey).toBe(installJournalKey('C:/home/hermes-agent', 'b'.repeat(40)))
  })

  test('same root and commit keeps the journal (resume still works)', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-same-'))
    bindInstallJournal(home, 'C:/home/hermes-agent', 'a'.repeat(40))
    recordStage(home, 'venv', 'done')
    const same = bindInstallJournal(home, 'C:/home/hermes-agent', 'a'.repeat(40))
    expect(same.reset).toBe(false)
    expect(same.state.stages.map(s => s.name)).toEqual(['venv'])
  })
})

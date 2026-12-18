import { describe, expect, it } from 'vitest'

import {
  applySuggestionPrefix,
  type CommandSuggestion,
  type CommandSuggestionState,
  commandSuggestionDrill,
  deriveCommandSuggestions,
  isSuggestionActive,
  suggestionPrefixTyping
} from './command-suggestions'

const ids = (state: CommandSuggestionState, text = ''): string[] =>
  deriveCommandSuggestions(state, text).chips.map(chip => chip.id)

const chip = (state: CommandSuggestionState, id: string, text = ''): CommandSuggestion => {
  const found = deriveCommandSuggestions(state, text).chips.find(item => item.id === id)

  if (!found) {
    throw new Error(`missing chip ${id}`)
  }

  return found
}

describe('deriveCommandSuggestions — main matrix', () => {
  it('idle and draft offer the start commands only', () => {
    for (const dot of ['idle', 'draft'] as const) {
      expect(ids({ dot })).toEqual([
        'plan',
        'goal',
        'review',
        'bg',
        'btw',
        'loop',
        'compress',
        'branch',
        'archive-scan'
      ])
    }

    expect(ids({})).toEqual([
      'plan',
      'goal',
      'review',
      'bg',
      'btw',
      'loop',
      'compress',
      'branch',
      'archive-scan'
    ])
  })

  it('idle hides the runtime controls', () => {
    const list = ids({ dot: 'idle' })

    expect(list).not.toContain('stop')
    expect(list).not.toContain('steer')
    expect(list).not.toContain('pause-off')
    expect(list).not.toContain('goal-pause')
    expect(list).not.toContain('goal-resume')
  })

  it('working brings stop first, then steer and queue for an interrupt default', () => {
    expect(ids({ busyInputMode: 'interrupt', dot: 'working' })).toEqual([
      'stop',
      'steer',
      'queue',
      'btw',
      'bg',
      'agents'
    ])
  })

  it('stalled is treated like working', () => {
    expect(ids({ dot: 'stalled' })).toEqual(['stop', 'steer', 'queue', 'btw', 'bg', 'agents'])
  })

  it('working hides undo/retry/compress/plan/review and a new goal', () => {
    const list = ids({ dot: 'working' })

    for (const hidden of ['undo', 'retry', 'compress', 'plan', 'review', 'refine', 'goal']) {
      expect(list).not.toContain(hidden)
    }
  })

  it('working with an active goal adds goal pause and goal add after the base row', () => {
    expect(ids({ dot: 'working', goalStatus: 'active' })).toEqual([
      'stop',
      'steer',
      'queue',
      'btw',
      'bg',
      'agents',
      'goal-pause',
      'goal-add'
    ])
  })

  it('needs-input stops or queues, hides steer/review/compress', () => {
    expect(ids({ dot: 'needs-input' })).toEqual(['stop', 'queue', 'agents'])

    const list = ids({ dot: 'needs-input' })

    for (const hidden of ['steer', 'undo', 'retry', 'compress', 'plan', 'review']) {
      expect(list).not.toContain(hidden)
    }
  })

  it('awaitingInput alone (clarify/approval/sudo/secret) is the needs-input row', () => {
    expect(ids({ awaitingInput: true, dot: 'working' })).toEqual(['stop', 'queue', 'agents'])
  })

  it('needs-input adds goal pause only when a goal is active', () => {
    expect(ids({ dot: 'needs-input', goalStatus: 'active' })).toEqual(['stop', 'queue', 'goal-pause', 'agents'])
    expect(ids({ dot: 'needs-input', goalStatus: 'paused' })).toEqual(['stop', 'queue', 'agents'])
  })

  it('ESTOP outranks every other state and hides start commands', () => {
    for (const state of [
      { dot: 'idle', estop: true },
      { dot: 'working', estop: true },
      { dot: 'needs-input', estop: true }
    ] satisfies CommandSuggestionState[]) {
      expect(ids(state)).toEqual(['pause-off', 'status', 'agents'])
    }

    expect(deriveCommandSuggestions({ estop: true }, '').chips[0]?.emphasis).toBe(true)
  })

  it('active goal between turns offers its controls, resume emphasised', () => {
    expect(ids({ dot: 'idle', goalStatus: 'active' })).toEqual([
      'goal-resume',
      'goal-add',
      'goal-status',
      'goal-pause',
      'goal-clear',
      'goal-gate-add'
    ])
    expect(chip({ dot: 'idle', goalStatus: 'active' }, 'goal-resume').emphasis).toBe(true)
  })

  it('an active goal with a wait barrier puts unwait first', () => {
    expect(ids({ dot: 'idle', goalStatus: 'active', goalWaiting: true })).toEqual([
      'goal-unwait',
      'goal-resume',
      'goal-add',
      'goal-status',
      'goal-pause',
      'goal-clear',
      'goal-gate-add'
    ])
    expect(ids({ dot: 'idle', goalStatus: 'waiting' })[0]).toBe('goal-unwait')
  })

  it('paused goal offers resume/clear/status/add', () => {
    expect(ids({ dot: 'idle', goalStatus: 'paused' })).toEqual([
      'goal-resume',
      'goal-clear',
      'goal-status',
      'goal-add'
    ])
  })

  it('paused loop offers resume/stop/status', () => {
    expect(ids({ dot: 'idle', loopStatus: 'paused' })).toEqual(['loop-resume', 'loop-stop', 'loop-status'])
  })

  it('paused goal and loop together keep resumes first', () => {
    expect(ids({ dot: 'idle', goalStatus: 'paused', loopStatus: 'paused' })).toEqual([
      'goal-resume',
      'loop-resume',
      'goal-clear',
      'loop-stop',
      'goal-status',
      'loop-status',
      'goal-add'
    ])
  })

  it('delegating and background lead with agents and stop', () => {
    for (const dot of ['delegating', 'background'] as const) {
      expect(ids({ dot })).toEqual(['agents', 'stop', 'btw', 'bg', 'goal'])
    }
  })

  it('tone flags: danger on stop and pause off, automation on goal and loop', () => {
    const working = deriveCommandSuggestions({ dot: 'working' }, '').chips

    expect(working.find(item => item.id === 'stop')?.tone).toBe('danger')

    const estop = deriveCommandSuggestions({ estop: true }, '').chips

    expect(estop.find(item => item.id === 'pause-off')?.tone).toBe('danger')

    for (const item of deriveCommandSuggestions({ dot: 'idle', goalStatus: 'active' }, '').chips) {
      expect(item.tone).toBe('automation')
    }
  })
})

describe('deriveCommandSuggestions — drill-down', () => {
  it('detects the drill target only after a space', () => {
    expect(commandSuggestionDrill('/goal сделать')).toBe('goal')
    expect(commandSuggestionDrill('/loop 5m check')).toBe('loop')
    expect(commandSuggestionDrill('/goal')).toBe('main')
    expect(commandSuggestionDrill('/goals')).toBe('main')
    expect(commandSuggestionDrill('/plan сделать')).toBe('main')
    expect(commandSuggestionDrill('  /goal x')).toBe('goal')
  })

  it('/goal… switches the bar to goal subcommands', () => {
    const model = deriveCommandSuggestions({ dot: 'idle' }, '/goal сделать парсер')

    expect(model.scope).toBe('goal')
    expect(model.chips.map(item => item.id)).toEqual([
      'goal-add',
      'goal-draft',
      'goal-gate-add',
      'goal-status',
      'goal-clear'
    ])
    expect(model.chips.map(item => item.kind)).toEqual(['prefix', 'prefix', 'prefix', 'instant', 'instant'])
  })

  it('goal drill shows pause only for an active goal, resume for paused or idle-active', () => {
    const activeBusy = ids({ dot: 'working', goalStatus: 'active' }, '/goal x')

    expect(activeBusy).toContain('goal-pause')
    expect(activeBusy).not.toContain('goal-resume')

    const activeIdle = ids({ dot: 'idle', goalStatus: 'active' }, '/goal x')

    expect(activeIdle).toContain('goal-resume')

    const paused = ids({ dot: 'idle', goalStatus: 'paused' }, '/goal x')

    expect(paused).toContain('goal-resume')
    expect(paused).not.toContain('goal-pause')

    expect(ids({ dot: 'idle' }, '/goal x')).not.toContain('goal-pause')
    expect(ids({ dot: 'idle' }, '/goal x')).not.toContain('goal-resume')
  })

  it('goal drill adds unwait only when the wait barrier is armed', () => {
    expect(ids({ dot: 'idle', goalStatus: 'active' }, '/goal x')).not.toContain('goal-unwait')
    expect(ids({ dot: 'idle', goalStatus: 'active', goalWaiting: true }, '/goal x')).toContain('goal-unwait')
  })

  it('goal drill offers the -- escape when the text starts with a control word', () => {
    const withVerb = ids({ dot: 'idle' }, '/goal pause the cron')

    expect(withVerb[0]).toBe('goal-verbatim')
    expect(withVerb).toContain('goal-add')

    expect(ids({ dot: 'idle' }, '/goal сделать парсер')).not.toContain('goal-verbatim')
  })

  it('/loop… switches the bar to loop flags and controls', () => {
    const model = deriveCommandSuggestions({ dot: 'idle' }, '/loop ')

    expect(model.scope).toBe('loop')
    expect(model.chips.map(item => item.id)).toEqual([
      'loop-forever',
      'loop-later',
      'loop-times',
      'loop-status',
      'loop-pause',
      'loop-resume',
      'loop-stop'
    ])
    expect(model.chips.filter(item => item.kind === 'prefix').map(item => item.placement)).toEqual([
      'append',
      'append',
      'append'
    ])
  })

  it('/archive… switches the bar to archive subcommands', () => {
    expect(commandSuggestionDrill('/archive scan')).toBe('archive')
    expect(commandSuggestionDrill('/archive ')).toBe('archive')
    expect(commandSuggestionDrill('/archive')).toBe('main')
    expect(commandSuggestionDrill('/archives')).toBe('main')
    expect(commandSuggestionDrill('/plan archive')).toBe('main')

    const model = deriveCommandSuggestions({ dot: 'idle' }, '/archive ')

    expect(model.scope).toBe('archive')
    expect(model.chips.map(item => item.id)).toEqual([
      'archive-scan',
      'archive-status',
      'archive-ingest',
      'archive-lint',
      'archive-evolve',
      'archive-pending',
      'archive-scan-force'
    ])
    expect(model.chips.map(item => item.kind)).toEqual([
      'instant',
      'instant',
      'instant',
      'instant',
      'instant',
      'instant',
      'instant'
    ])
    expect(model.chips.map(item => item.command)).toEqual([
      '/archive scan',
      '/archive status',
      '/archive ingest',
      '/archive lint',
      '/archive evolve',
      '/archive pending',
      '/archive scan --force'
    ])
    expect(deriveCommandSuggestions({ dot: 'idle' }, '/archive scan src').scope).toBe('archive')
  })

  it('idle exposes a one-tap /archive scan chip with a tooltip key', () => {
    const scan = chip({ dot: 'idle' }, 'archive-scan')

    expect(scan.kind).toBe('instant')
    expect(scan.command).toBe('/archive scan')
    expect(scan.label).toBe('/archive scan')
  })

  it('the drill-down outranks the ESTOP row (typing a command wins)', () => {
    const model = deriveCommandSuggestions({ dot: 'idle', estop: true }, '/goal x')

    expect(model.scope).toBe('goal')
  })
})

describe('applySuggestionPrefix — swap-in-place and toggle', () => {
  const state: CommandSuggestionState = { dot: 'idle' }

  it('inserts a prefix at the start with the trailing space', () => {
    const goal = chip(state, 'goal')

    expect(applySuggestionPrefix('', goal)).toBe('/goal ')
    expect(applySuggestionPrefix('сделать парсер', goal)).toBe('/goal сделать парсер')
  })

  it('swaps a different leading slash command in place and keeps the message', () => {
    const goal = chip(state, 'goal')

    expect(applySuggestionPrefix('/plan сделать парсер', goal)).toBe('/goal сделать парсер')
    expect(applySuggestionPrefix('/loop 5m check', goal)).toBe('/goal 5m check')
  })

  it('a second click on the active prefix removes it, leaving the user text', () => {
    const goal = chip(state, 'goal')

    expect(applySuggestionPrefix('/goal сделать парсер', goal)).toBe('сделать парсер')
    expect(applySuggestionPrefix('/goal', goal)).toBe('')
  })

  it('goal subcommands swap inside the /goal prefix', () => {
    const add = chip(state, 'goal-add', '/goal сделать парсер')

    expect(applySuggestionPrefix('/goal сделать парсер', add)).toBe('/goal add сделать парсер')
    expect(applySuggestionPrefix('/goal add сделать парсер', add)).toBe('сделать парсер')
  })

  it('the -- chip verbatim-escapes a goal that starts with a control word', () => {
    const verbatim = chip(state, 'goal-verbatim', '/goal pause the cron')

    expect(applySuggestionPrefix('/goal pause the cron', verbatim)).toBe('/goal -- pause the cron')
  })

  it('loop flags append as words and toggle off on the second click', () => {
    const forever = chip(state, 'loop-forever', '/loop 5m check')

    expect(applySuggestionPrefix('/loop 5m check', forever)).toBe('/loop 5m check --forever ')
    expect(applySuggestionPrefix('/loop 5m check --forever ', forever)).toBe('/loop 5m check')
    expect(applySuggestionPrefix('/loop --forever 5m check', forever)).toBe('/loop 5m check')
  })

  it('reports active state for the active prefix / flag', () => {
    const goal = chip(state, 'goal')
    const add = chip(state, 'goal-add', '/goal x')
    const forever = chip(state, 'loop-forever', '/loop ')

    expect(isSuggestionActive('/goal x', goal)).toBe(true)
    expect(isSuggestionActive('/goals x', goal)).toBe(false)
    expect(isSuggestionActive('/plan x', goal)).toBe(false)
    expect(isSuggestionActive('/goal add x', add)).toBe(true)
    expect(isSuggestionActive('/goal x', add)).toBe(false)
    expect(isSuggestionActive('/loop 5m --forever', forever)).toBe(true)
    expect(isSuggestionActive('/loop 5m --foreverish', forever)).toBe(false)
    expect(isSuggestionActive('/stop', chip({ dot: 'working' }, 'stop'))).toBe(false)
  })

  it('an instant chip passes text through untouched and never reports active', () => {
    const stop = chip({ dot: 'working' }, 'stop')

    expect(applySuggestionPrefix('/goal x', stop)).toBe('/goal x')
    expect(isSuggestionActive('/stop', stop)).toBe(false)
  })
})

describe('suggestionPrefixTyping — the console echo frames', () => {
  const state: CommandSuggestionState = { dot: 'idle' }

  it('types a fresh prefix character by character and ends on the final text', () => {
    const goal = chip(state, 'goal')
    const frames = suggestionPrefixTyping('', goal)

    expect(frames).toEqual(['/', '/g', '/go', '/goa', '/goal', '/goal '])
    expect(frames[frames.length - 1]).toBe(applySuggestionPrefix('', goal))
  })

  it('keeps the user text while the prefix grows in front of it', () => {
    const goal = chip(state, 'goal')
    const frames = suggestionPrefixTyping('сделать парсер', goal)

    expect(frames[0]).toBe('/сделать парсер')
    expect(frames[frames.length - 1]).toBe('/goal сделать парсер')
    expect(frames).toHaveLength('/goal '.length)
  })

  it('swaps a leading command by typing the new one over the old arguments', () => {
    const goal = chip(state, 'goal')
    const frames = suggestionPrefixTyping('/plan сделать парсер', goal)

    expect(frames[frames.length - 1]).toBe('/goal сделать парсер')
    expect(frames.some(frame => frame.includes('/plan'))).toBe(false)
  })

  it('types the goal subcommand after the /goal prefix', () => {
    const add = chip(state, 'goal-add', '/goal сделать парсер')
    const frames = suggestionPrefixTyping('/goal сделать парсер', add)

    expect(frames[frames.length - 1]).toBe('/goal add сделать парсер')
    expect(frames[0]).toBe('/goal aсделать парсер')
    expect(frames).toHaveLength(4)
  })

  it('types a loop flag at the end and appends the trailing space last', () => {
    const forever = chip(state, 'loop-forever', '/loop 5m')
    const frames = suggestionPrefixTyping('/loop 5m', forever)

    expect(frames[0]).toBe('/loop 5m -')
    expect(frames[1]).toBe('/loop 5m --')
    expect(frames[frames.length - 1]).toBe('/loop 5m --forever ')
    expect(frames).toHaveLength('--forever'.length + 1)
  })

  it('removing an active prefix is a single frame (no typing)', () => {
    const goal = chip(state, 'goal')

    expect(suggestionPrefixTyping('/goal сделать', goal)).toEqual(['сделать'])
  })

  it('removing an active flag is a single frame', () => {
    const forever = chip(state, 'loop-forever', '/loop 5m --forever')

    expect(suggestionPrefixTyping('/loop 5m --forever', forever)).toEqual(['/loop 5m'])
  })

  it('an instant chip echoes nothing', () => {
    const stop = chip({ dot: 'working' }, 'stop')

    expect(suggestionPrefixTyping('/goal x', stop)).toEqual(['/goal x'])
  })
})

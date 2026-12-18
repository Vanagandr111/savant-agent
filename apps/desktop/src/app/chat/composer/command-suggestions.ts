/**
 * COMMAND SUGGESTIONS — the pure model behind the composer's T9-style command
 * bar. Everything here is a plain function of (session state, draft text):
 * the component owns React and stores, this owns the matrix.
 *
 * Two chip kinds:
 *  - `instant` runs a slash command on click through the desktop dispatcher.
 *  - `prefix` edits the draft: a leading command prefix (swap-in-place, so
 *    `/plan x` + `/goal` becomes `/goal x`) or an appended flag word.
 */

import type { BusyInputMode } from '@/store/busy-input-mode'
import type { SessionDotState } from '@/store/session-dot-state'

export type SuggestionGoalStatus = 'active' | 'cleared' | 'done' | 'paused' | 'waiting'
export type SuggestionLoopStatus = 'active' | 'done' | 'paused'

export interface CommandSuggestionState {
  /** The session dot state; undefined while the chat has no session row yet. */
  dot?: SessionDotState
  /** The turn is parked on a blocking prompt (clarify / approval / sudo / secret). */
  awaitingInput?: boolean
  goalStatus?: null | SuggestionGoalStatus
  /** The goal's wait barrier is armed (a process, a session or a deadline). */
  goalWaiting?: boolean
  loopStatus?: null | SuggestionLoopStatus
  /** The global emergency stop (`/pause`) is engaged. */
  estop?: boolean
  busyInputMode?: BusyInputMode | null
}

export type CommandSuggestionKind = 'instant' | 'prefix'
export type CommandSuggestionTone = 'automation' | 'danger' | 'default'
export type CommandSuggestionScope = 'archive' | 'goal' | 'loop' | 'main'
export type CommandSuggestionPlacement = 'append' | 'lead'

export interface CommandSuggestion {
  /** i18n key under `composer.commandSuggestions.chips`. */
  id: string
  kind: CommandSuggestionKind
  /** Chip caption: the slash command (or flag) it stands for. */
  label: string
  /** Instant: the slash command to run. Prefix: the text the chip shapes. */
  command: string
  tone: CommandSuggestionTone
  /** Prefix only: swap the leading command, or toggle an appended flag word. */
  placement?: CommandSuggestionPlacement
  /** Accent emphasis for the state's primary action. */
  emphasis?: boolean
}

export interface CommandSuggestionModel {
  scope: CommandSuggestionScope
  chips: CommandSuggestion[]
}

const instant = (
  id: string,
  label: string,
  command: string,
  tone: CommandSuggestionTone = 'default',
  emphasis = false
): CommandSuggestion => ({ command, emphasis, id, kind: 'instant', label, tone })

const prefix = (
  id: string,
  label: string,
  command: string,
  tone: CommandSuggestionTone = 'default',
  placement: CommandSuggestionPlacement = 'lead',
  emphasis = false
): CommandSuggestion => ({ command, emphasis, id, kind: 'prefix', label, placement, tone })

const STOP = instant('stop', '/stop', '/stop', 'danger')
const STEER = prefix('steer', '/steer', '/steer ')
const QUEUE = prefix('queue', '/queue', '/queue ')
const BTW = prefix('btw', '/btw', '/btw ')
const BG = prefix('bg', '/bg', '/bg ')
const AGENTS = instant('agents', '/agents', '/agents')
const COMPRESS = instant('compress', '/compress', '/compress')
const STATUS = instant('status', '/status', '/status')
const PLAN = prefix('plan', '/plan', '/plan ')
const REVIEW = prefix('review', '/review', '/review ')
const LOOP = prefix('loop', '/loop', '/loop ', 'automation')
const BRANCH = prefix('branch', '/branch', '/branch ')
const ARCHIVE_SCAN = instant('archive-scan', '/archive scan', '/archive scan')
const ARCHIVE_STATUS = instant('archive-status', '/archive status', '/archive status')
const ARCHIVE_INGEST = instant('archive-ingest', '/archive ingest', '/archive ingest', 'automation')
const ARCHIVE_LINT = instant('archive-lint', '/archive lint', '/archive lint', 'automation')
const ARCHIVE_EVOLVE = instant('archive-evolve', '/archive evolve', '/archive evolve', 'automation')
const ARCHIVE_PENDING = instant('archive-pending', '/archive pending', '/archive pending')
const ARCHIVE_SCAN_FORCE = instant(
  'archive-scan-force',
  '/archive scan --force',
  '/archive scan --force',
  'automation'
)
const PAUSE_OFF = instant('pause-off', '/pause off', '/pause off', 'danger', true)

const GOAL = prefix('goal', '/goal', '/goal ', 'automation')
const GOAL_ADD = prefix('goal-add', '/goal add', '/goal add ', 'automation')
const GOAL_DRAFT = prefix('goal-draft', '/goal draft', '/goal draft ', 'automation')
const GOAL_GATE_ADD = prefix('goal-gate-add', '/goal gate add', '/goal gate add ', 'automation')
const GOAL_VERBATIM = prefix('goal-verbatim', '/goal --', '/goal -- ', 'automation')
const GOAL_STATUS = instant('goal-status', '/goal status', '/goal status', 'automation')
const GOAL_PAUSE = instant('goal-pause', '/goal pause', '/goal pause', 'automation')
const GOAL_RESUME = instant('goal-resume', '/goal resume', '/goal resume', 'automation')
const GOAL_CLEAR = instant('goal-clear', '/goal clear', '/goal clear', 'automation')
const GOAL_UNWAIT = instant('goal-unwait', '/goal unwait', '/goal unwait', 'automation')

/** The primary action of the paused state carries the accent emphasis. */
const GOAL_RESUME_EMPH = { ...GOAL_RESUME, emphasis: true }
const LOOP_RESUME_EMPH = { ...instant('loop-resume', '/loop resume', '/loop resume', 'automation'), emphasis: true }

const LOOP_FOREVER = prefix('loop-forever', '--forever', '--forever', 'automation', 'append')
const LOOP_LATER = prefix('loop-later', '--later', '--later', 'automation', 'append')
const LOOP_TIMES = prefix('loop-times', '--times', '--times', 'automation', 'append')
const LOOP_STATUS = instant('loop-status', '/loop status', '/loop status', 'automation')
const LOOP_PAUSE = instant('loop-pause', '/loop pause', '/loop pause', 'automation')
const LOOP_STOP = instant('loop-stop', '/loop stop', '/loop stop', 'automation')

/** `/goal` verbs that a goal text must not be mistaken for: the `--` chip escapes them. */
const GOAL_CONTROL_WORDS = new Set([
  'add',
  'clear',
  'continue',
  'done',
  'draft',
  'gate',
  'pause',
  'remove',
  'resume',
  'show',
  'status',
  'stop',
  'subgoals',
  'unpause',
  'unwait',
  'wait'
])

const DRILL_RE = /^\/(goal|loop|archive)\s/i

/** The drill-down target of the draft text: `/goal …` / `/loop …` / `/archive …` (after the space). */
export function commandSuggestionDrill(text: string): CommandSuggestionScope {
  const match = DRILL_RE.exec(text.trimStart())

  return match ? (match[1].toLowerCase() as 'archive' | 'goal' | 'loop') : 'main'
}

const isGoalActive = (state: CommandSuggestionState): boolean =>
  state.goalStatus === 'active' || state.goalStatus === 'waiting'

const isGoalWaiting = (state: CommandSuggestionState): boolean =>
  Boolean(state.goalWaiting) || state.goalStatus === 'waiting'

const isBusy = (state: CommandSuggestionState): boolean =>
  state.awaitingInput === true ||
  state.dot === 'needs-input' ||
  state.dot === 'stalled' ||
  state.dot === 'working'

function goalDrillChips(state: CommandSuggestionState, text: string): CommandSuggestion[] {
  const rest = text.trimStart().slice('/goal'.length).trimStart()
  const first = (rest.split(/\s+/, 1)[0] ?? '').toLowerCase()
  const active = isGoalActive(state)
  const paused = state.goalStatus === 'paused'
  const chips: CommandSuggestion[] = []

  // A control word after `/goal ` must be escaped to stay goal text.
  if (GOAL_CONTROL_WORDS.has(first)) {
    chips.push(GOAL_VERBATIM)
  }

  chips.push(GOAL_ADD, GOAL_DRAFT, GOAL_GATE_ADD, GOAL_STATUS)

  if (active) {
    chips.push(GOAL_PAUSE)
  }

  // Resume is the way back after `/stop` (the goal stays active with no
  // continuation) and the only action once the goal is paused.
  if (paused || (active && !isBusy(state))) {
    chips.push(GOAL_RESUME)
  }

  if (isGoalWaiting(state)) {
    chips.push(GOAL_UNWAIT)
  }

  chips.push(GOAL_CLEAR)

  return chips
}

function loopDrillChips(): CommandSuggestion[] {
  return [LOOP_FOREVER, LOOP_LATER, LOOP_TIMES, LOOP_STATUS, LOOP_PAUSE, LOOP_RESUME_EMPH, LOOP_STOP].map(chip =>
    chip === LOOP_RESUME_EMPH ? chip : { ...chip }
  )
}

function archiveDrillChips(): CommandSuggestion[] {
  return [ARCHIVE_SCAN, ARCHIVE_STATUS, ARCHIVE_INGEST, ARCHIVE_LINT, ARCHIVE_EVOLVE, ARCHIVE_PENDING, ARCHIVE_SCAN_FORCE]
}

function mainChips(state: CommandSuggestionState): CommandSuggestion[] {
  const dot = state.dot ?? 'idle'
  const goalActive = isGoalActive(state)
  const goalPaused = state.goalStatus === 'paused'
  const loopPaused = state.loopStatus === 'paused'

  // ESTOP outranks every other state: no new work starts until it is lifted.
  if (state.estop) {
    return [PAUSE_OFF, STATUS, AGENTS]
  }

  // A blocking prompt owns the turn: queue, stop or pause the goal.
  if (dot === 'needs-input' || state.awaitingInput) {
    return goalActive ? [STOP, QUEUE, GOAL_PAUSE, AGENTS] : [STOP, QUEUE, AGENTS]
  }

  // A turn is running: stop it, redirect it, or queue behind it.
  if (dot === 'working' || dot === 'stalled') {
    const chips = [STOP, STEER, QUEUE, BTW, BG, AGENTS]

    if (goalActive) {
      chips.push(GOAL_PAUSE, GOAL_ADD)
    }

    return chips
  }

  // An active goal between turns (or after /stop): its own controls first.
  if (goalActive) {
    const chips: CommandSuggestion[] = []

    if (isGoalWaiting(state)) {
      chips.push(GOAL_UNWAIT)
    }

    chips.push(GOAL_RESUME_EMPH, GOAL_ADD, GOAL_STATUS, GOAL_PAUSE, GOAL_CLEAR, GOAL_GATE_ADD)

    return chips
  }

  // Paused automation: resume is the loudest action, stop/clear right behind it.
  if (goalPaused || loopPaused) {
    const chips: CommandSuggestion[] = []

    if (goalPaused) {
      chips.push(GOAL_RESUME_EMPH)
    }

    if (loopPaused) {
      chips.push(LOOP_RESUME_EMPH)
    }

    if (goalPaused) {
      chips.push(GOAL_CLEAR)
    }

    if (loopPaused) {
      chips.push(LOOP_STOP)
    }

    if (goalPaused) {
      chips.push(GOAL_STATUS)
    }

    if (loopPaused) {
      chips.push(LOOP_STATUS)
    }

    if (goalPaused) {
      chips.push(GOAL_ADD)
    }

    return chips
  }

  // The turn ended while background work keeps running.
  if (dot === 'delegating' || dot === 'background') {
    return [AGENTS, STOP, BTW, BG, GOAL]
  }

  // Idle, draft or unread: start something.
  return [PLAN, GOAL, REVIEW, BG, BTW, LOOP, COMPRESS, BRANCH, ARCHIVE_SCAN]
}

/** Derive the bar's chips: drill-down first, then the state matrix. */
export function deriveCommandSuggestions(
  state: CommandSuggestionState,
  inputText: string
): CommandSuggestionModel {
  const text = inputText ?? ''
  const scope = commandSuggestionDrill(text)

  if (scope === 'goal') {
    return { chips: goalDrillChips(state, text), scope }
  }

  if (scope === 'loop') {
    return { chips: loopDrillChips(), scope }
  }

  if (scope === 'archive') {
    return { chips: archiveDrillChips(), scope }
  }

  return { chips: mainChips(state), scope: 'main' }
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** True when `text` leads with `command` as a whole command token. */
function isLeadCommandActive(text: string, command: string): boolean {
  const trimmed = text.replace(/^\s+/, '')
  const token = command.trimEnd()

  if (!token || !trimmed.startsWith(token)) {
    return false
  }

  const next = trimmed.charAt(token.length)

  return next === '' || /\s/.test(next)
}

const hasFlagWord = (text: string, word: string): boolean =>
  new RegExp(`(?:^|\\s)${escapeRegExp(word)}(?=\\s|$)`).test(text)

/** Whether a prefix chip is currently applied to the draft (active highlight). */
export function isSuggestionActive(text: string, chip: CommandSuggestion): boolean {
  if (chip.kind !== 'prefix') {
    return false
  }

  if (chip.placement === 'append') {
    return hasFlagWord(text ?? '', chip.command.trim())
  }

  return isLeadCommandActive(text ?? '', chip.command)
}

function toggleAppendFlag(text: string, word: string): string {
  const token = word.trim()

  if (hasFlagWord(text, token)) {
    const next = text
      .replace(new RegExp(`(?:^|\\s)${escapeRegExp(token)}(?=\\s|$)`, 'g'), match => (match.startsWith(' ') ? ' ' : ''))
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/^[ \t]+/, '')
      .replace(/[ \t]+$/, '')

    return next
  }

  const base = text.replace(/\s+$/, '')

  return base ? `${base} ${token} ` : `${token} `
}

/**
 * Apply (or remove) a prefix chip on the draft text.
 *
 * Lead: swaps whatever slash command leads the message and keeps the user's
 * text; clicking the active prefix removes it. Append: toggles a flag word.
 */
export function applySuggestionPrefix(text: string, chip: CommandSuggestion): string {
  if (chip.kind !== 'prefix') {
    return text
  }

  const current = text ?? ''

  if (chip.placement === 'append') {
    return toggleAppendFlag(current, chip.command)
  }

  const trimmed = current.replace(/^\s+/, '')

  if (isLeadCommandActive(trimmed, chip.command)) {
    return trimmed.slice(chip.command.trimEnd().length).replace(/^\s+/, '')
  }

  // Any leading slash command is replaced in place; its arguments survive.
  const lead = /^(\/[a-zA-Z][\w-]*)(?:\s+([\s\S]*))?$/.exec(trimmed)
  const rest = lead ? (lead[2] ?? '') : trimmed
  const prefixText = chip.command.endsWith(' ') ? chip.command : `${chip.command} `

  return `${prefixText}${rest}`
}

/**
 * Frames for the T9 insertion: the prefix is typed into the draft character by
 * character, like a terminal echoing what it received. Removal (the prefix is
 * already active) and no-ops produce a single frame.
 */
export function suggestionPrefixTyping(text: string, chip: CommandSuggestion): string[] {
  const current = text ?? ''

  if (chip.kind !== 'prefix') {
    return [current]
  }

  if (chip.placement === 'append') {
    if (isSuggestionActive(current, chip)) {
      return [applySuggestionPrefix(current, chip)]
    }

    const base = current.replace(/\s+$/, '')
    const token = chip.command.trim()
    const frames: string[] = []

    for (let i = 1; i <= token.length; i += 1) {
      frames.push(base ? `${base} ${token.slice(0, i)}` : token.slice(0, i))
    }

    frames.push(applySuggestionPrefix(current, chip))

    return frames
  }

  if (isLeadCommandActive(current, chip.command)) {
    return [applySuggestionPrefix(current, chip)]
  }

  const trimmed = current.replace(/^\s+/, '')
  const lead = /^(\/[a-zA-Z][\w-]*)(?:\s+([\s\S]*))?$/.exec(trimmed)
  const rest = lead ? (lead[2] ?? '') : trimmed
  const prefixText = chip.command.endsWith(' ') ? chip.command : `${chip.command} `
  const frames: string[] = []

  // A prefix the draft already agrees with (`/goal ` when adding a subcommand)
  // stays put; only the new characters get typed after it.
  let agreed = 0

  while (agreed < prefixText.length && agreed < current.length && current.charAt(agreed) === prefixText.charAt(agreed)) {
    agreed += 1
  }

  for (let i = agreed + 1; i <= prefixText.length; i += 1) {
    frames.push(`${prefixText.slice(0, i)}${rest}`)
  }

  if (frames.length === 0) {
    frames.push(`${prefixText}${rest}`)
  }

  return frames
}

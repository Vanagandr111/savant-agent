import './command-suggestion-bar.css'

import { useAuiState } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { type CSSProperties, Fragment, useCallback, useEffect, useRef, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { BusyInputMode } from '@/store/busy-input-mode'
import { $estopState } from '@/store/estop'
import { $goalsBySession } from '@/store/goals'
import { $sessionControlBySession, refreshSessionControl } from '@/store/session-control'
import { $sessionDotStateById, type SessionDotState } from '@/store/session-dot-state'

import {
  applySuggestionPrefix,
  commandSuggestionDrill,
  type CommandSuggestion,
  type CommandSuggestionState,
  deriveCommandSuggestions,
  isSuggestionActive,
  suggestionPrefixTyping
} from './command-suggestions'
import { useComposerScope } from './scope'
import { useSessionValue } from './status-stack/session-control-utils'

/** Poll cadence for the global ESTOP flag: it also changes from a terminal `hermes pause`. */
const ESTOP_POLL_MS = 4_000
/** Console typing cadence: ms per character for the bar's reveal and the draft echo. */
const BAR_TYPE_MS = 16
const DRAFT_TYPE_MS = 18

export interface CommandSuggestionBarProps {
  /** Backend busy-input policy for this chat (`display.busy_input_mode`). */
  busyInputMode?: BusyInputMode | null
  /** Hidden while the full `/` completion drawer owns the keyboard. */
  hidden?: boolean
  /** Runs one instant slash command through the desktop dispatcher. */
  onRunCommand: (command: string) => Promise<unknown> | unknown
  /** Reads the live draft text straight from the editor. */
  readDraft: () => string
  /** The composer's runtime session id (drives the control snapshot refresh). */
  sessionId?: null | string
  /** Replaces the draft text; the editor gets the focus back. */
  writeDraft: (next: string, options?: { recordUndo?: boolean }) => void
}

const CHIP_GLYPH: Record<string, string> = {
  'pause-off': '▶',
  stop: '■'
}

/** Console-style type marker: ▸ runs now, … waits for your text, ■/▶ stop things. */
function suggestionGlyph(chip: CommandSuggestion): string {
  if (chip.kind === 'prefix') {
    return '…'
  }

  return CHIP_GLYPH[chip.id] ?? '▸'
}

/** One segment of the T9 line: monospace text, no pill chrome; state carries the colour. */
function chipClass(chip: CommandSuggestion, active: boolean): string {
  const base = cn(
    'cmdbar-segment inline-flex h-full shrink-0 cursor-pointer items-center gap-1 rounded-[3px] border-0 bg-transparent px-1.5',
    'font-mono text-[0.6875rem] leading-none transition-[color,background-color,transform] duration-150 hover:-translate-y-px',
    'focus-visible:bg-(--ui-control-active-background) focus-visible:outline-none',
    'disabled:cursor-default disabled:opacity-40'
  )

  if (active) {
    return cn(base, 'bg-[color-mix(in_srgb,var(--ui-accent)_18%,transparent)] font-semibold text-(--ui-text-primary)')
  }

  if (chip.tone === 'danger') {
    return cn(base, 'text-destructive hover:bg-destructive/12', chip.emphasis && 'bg-destructive/10 font-semibold')
  }

  if (chip.tone === 'automation') {
    return cn(
      base,
      'text-[color-mix(in_srgb,var(--ui-accent)_82%,var(--ui-text-primary))] hover:bg-(--ui-control-hover-background)',
      chip.emphasis && 'bg-[color-mix(in_srgb,var(--ui-accent)_14%,transparent)] font-semibold text-(--ui-text-primary)'
    )
  }

  return cn(base, 'text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-primary)')
}

/** A hairline divider; `delayMs` lines its reveal up with the chip that owns it. */
const segmentSeparator = (delayMs: number) => (
  <span
    aria-hidden
    className="cmdbar-separator mx-0.5 h-3.5 w-px shrink-0 self-center bg-[color-mix(in_srgb,var(--ui-text-quaternary)_75%,transparent)]"
    style={{ animationDelay: `${delayMs}ms` }}
  />
)

/** Prompt glyph and the blinking block that closes the line (a terminal prompt). */
const LINE_CURSOR = (
  <span
    aria-hidden
    className="cmdbar-cursor flex shrink-0 items-center pr-2 pl-0.5 text-[0.78rem] leading-none text-(--ui-accent) opacity-70"
  >
    ▌
  </span>
)

/**
 * COMMAND SUGGESTION BAR — the T9 line above the composer. Segments come from
 * `deriveCommandSuggestions`; instant chips run a slash command through the
 * existing dispatcher, prefix chips edit the draft (swap-in-place, toggle on a
 * second click). Console styling: one monospace line, `│` dividers, no pills.
 * Tooltips use the project's portal `Tip`, so the row's horizontal overflow
 * never clips them.
 */
export function CommandSuggestionBar({
  busyInputMode,
  hidden = false,
  onRunCommand,
  readDraft,
  sessionId,
  writeDraft
}: CommandSuggestionBarProps) {
  const { t } = useI18n()
  const copy = t.composer.commandSuggestions
  const scope = useComposerScope()
  const awaitingInput = useStore(scope.$awaitingInput)
  const view = useSessionView()
  const runtimeId = useStore(view.$runtimeId) ?? sessionId ?? null
  const storedId = useStore(view.$storedId)
  const dot = useSessionValue<SessionDotState>($sessionDotStateById, storedId ?? runtimeId)
  const control = useSessionValue($sessionControlBySession, runtimeId)
  const goalRecord = useSessionValue($goalsBySession, runtimeId)
  const estop = useStore($estopState)
  const text = useAuiState(state => state.composer.text)

  const snapshot = control?.snapshot ?? null
  const snapshotGoal = snapshot?.goal ?? null
  const goalStatus = snapshotGoal?.status ?? goalRecord?.status ?? null
  const goalWaiting = Boolean(snapshotGoal?.wait_barrier) || goalRecord?.status === 'waiting'
  const loopStatus = snapshot?.loop?.status ?? null

  const context: CommandSuggestionState = {
    awaitingInput,
    busyInputMode,
    dot,
    estop: estop.engaged,
    goalStatus,
    goalWaiting,
    loopStatus
  }

  // Drill-down (/goal …, /loop …) with a ← back chip; the dismissal resets as
  // soon as the draft stops leading with that command.
  const drill = commandSuggestionDrill(text)
  const [dismissedFor, setDismissedFor] = useState('')
  useEffect(() => {
    if (drill === 'main') {
      setDismissedFor('')
    }
  }, [drill])
  const drilled = drill !== 'main' && dismissedFor !== drill
  const model = deriveCommandSuggestions(context, drilled ? text : '')

  // ESTOP is a global sentinel that a terminal `hermes pause` can also flip;
  // the read rides on session.control.read, so poll it while the bar is live.
  useEffect(() => {
    if (!runtimeId || hidden) {
      return undefined
    }

    const tick = () => {
      if (document.visibilityState === 'visible') {
        void refreshSessionControl(runtimeId, { background: true })
      }
    }

    const timer = window.setInterval(tick, ESTOP_POLL_MS)

    return () => window.clearInterval(timer)
  }, [hidden, runtimeId])

  const [pendingId, setPendingId] = useState<null | string>(null)
  const pendingRef = useRef(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const [scrollEdges, setScrollEdges] = useState({ left: false, right: false })

  // Overflow affordances: the side arrows show while the row overflows, the
  // edge fades follow the scroll position, and the mouse wheel scrolls the row
  // horizontally (a vertical wheel over the bar maps to scrollLeft).
  useEffect(() => {
    const row = rowRef.current

    const measure = () => {
      if (!row) {
        return
      }

      const left = row.scrollLeft > 1
      const right = row.scrollLeft + row.clientWidth < row.scrollWidth - 1

      setScrollEdges(prev => (prev.left === left && prev.right === right ? prev : { left, right }))
    }

    measure()

    if (!row) {
      return undefined
    }

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || row.scrollWidth <= row.clientWidth + 1) {
        return
      }

      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX

      if (!delta) {
        return
      }

      event.preventDefault()
      row.scrollLeft += delta
    }

    row.addEventListener('scroll', measure, { passive: true })
    row.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('resize', measure)

    return () => {
      row.removeEventListener('scroll', measure)
      row.removeEventListener('wheel', onWheel)
      window.removeEventListener('resize', measure)
    }
  })

  const scrollStep = (direction: -1 | 1) => {
    const row = rowRef.current

    if (!row) {
      return
    }

    row.scrollBy({ behavior: 'smooth', left: direction * Math.max(140, Math.round(row.clientWidth * 0.55)) })
  }

  const runInstant = useCallback(
    async (chip: CommandSuggestion) => {
      if (pendingRef.current) {
        return
      }

      pendingRef.current = true
      setPendingId(chip.id)

      try {
        await onRunCommand(chip.command)
        // Goal/loop/ESTOP state may have moved: refresh the snapshot right away
        // instead of waiting for the next poll.
        if (runtimeId) {
          void refreshSessionControl(runtimeId, { background: true })
        }
      } catch {
        // The dispatcher surfaces its own refusal notice.
      } finally {
        pendingRef.current = false
        setPendingId(null)
      }
    },
    [onRunCommand, runtimeId]
  )

  const typingTimerRef = useRef<null | number>(null)
  const typingSeqRef = useRef(0)

  const stopDraftTyping = useCallback(() => {
    if (typingTimerRef.current !== null) {
      window.clearTimeout(typingTimerRef.current)
      typingTimerRef.current = null
    }

    typingSeqRef.current += 1
  }, [])

  useEffect(
    () => () => {
      stopDraftTyping()
    },
    [stopDraftTyping]
  )

  const chooseChip = (chip: CommandSuggestion) => {
    if (chip.kind === 'instant') {
      void runInstant(chip)

      return
    }

    stopDraftTyping()

    const current = readDraft()
    const frames = suggestionPrefixTyping(current, chip)

    if (frames.length <= 1) {
      writeDraft(frames[0] ?? applySuggestionPrefix(current, chip))

      return
    }

    // Echo the prefix into the draft character by character, like a terminal
    // typing what was just clicked. One undo point covers the whole insertion.
    const seq = typingSeqRef.current
    let index = 0

    const step = () => {
      if (typingSeqRef.current !== seq) {
        return
      }

      const frame = frames[index]

      if (frame !== undefined) {
        writeDraft(frame, { recordUndo: index === 0 })
      }

      index += 1

      if (index < frames.length) {
        typingTimerRef.current = window.setTimeout(step, DRAFT_TYPE_MS)
      } else {
        typingTimerRef.current = null
      }
    }

    step()
  }

  if (hidden || model.chips.length === 0) {
    return null
  }

  const pending = pendingId !== null
  const modelKey = model.chips.map(chip => chip.id).join(',')
  // Cumulative typing start per chip: the line types as one console echo.
  let typedChars = 0
  const starts = model.chips.map(chip => {
    const start = typedChars * BAR_TYPE_MS
    typedChars += chip.label.length + 1
    return start
  })
  const liveState =
    context.estop || awaitingInput || dot === 'working' || dot === 'stalled' || dot === 'needs-input' || dot === 'delegating' || dot === 'background'
  const pulseTone = context.estop
    ? 'bg-destructive'
    : awaitingInput || dot === 'needs-input'
      ? 'bg-ds-warning'
      : liveState
        ? 'bg-(--ui-accent)'
        : 'bg-(--ui-text-quaternary)'
  const stateLabel = context.estop
    ? copy.stateEstop
    : awaitingInput || dot === 'needs-input'
      ? copy.stateNeedsInput
      : dot === 'delegating' || dot === 'background'
        ? copy.stateBackground
        : dot === 'working' || dot === 'stalled'
          ? copy.stateWorking
          : copy.stateIdle

  const arrowClass =
    'cmdbar-arrow flex shrink-0 cursor-pointer items-center border-0 bg-transparent px-1.5 font-mono text-[0.82rem] leading-none text-(--ui-text-tertiary) transition-colors duration-150 hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-primary) focus-visible:bg-(--ui-control-active-background) focus-visible:outline-none disabled:cursor-default disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-(--ui-text-tertiary)'

  return (
    <div className="px-[5px] pb-1 pt-0.5" data-slot="command-suggestion-bar">
      <div className="cmdbar-shell inline-flex h-7 w-fit max-w-full items-stretch overflow-hidden rounded-[6px] border border-(--ui-stroke-tertiary) font-mono">
        {(scrollEdges.left || scrollEdges.right) && (
          <button
            aria-label={copy.scrollLeft}
            className={arrowClass}
            data-slot="command-suggestion-scroll-left"
            disabled={!scrollEdges.left}
            onClick={() => scrollStep(-1)}
            type="button"
          >
            ‹
          </button>
        )}
        <div
          aria-label={copy.barLabel}
          className="flex min-w-0 items-stretch overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          data-slot="command-suggestion-row"
          ref={rowRef}
          role="toolbar"
          style={
            scrollEdges.left && scrollEdges.right
              ? {
                  // Both edges fade while the row overflows in both directions.
                  maskImage: 'linear-gradient(to right, transparent, black 1rem, black calc(100% - 1.25rem), transparent)',
                  WebkitMaskImage: 'linear-gradient(to right, transparent, black 1rem, black calc(100% - 1.25rem), transparent)'
                }
              : scrollEdges.left
                ? {
                    maskImage: 'linear-gradient(to right, transparent, black 1rem, black 100%)',
                    WebkitMaskImage: 'linear-gradient(to right, transparent, black 1rem, black 100%)'
                  }
                : scrollEdges.right
                  ? {
                      maskImage: 'linear-gradient(to right, black calc(100% - 1.25rem), transparent)',
                      WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 1.25rem), transparent)'
                    }
                  : undefined
          }
        >
        <span className="flex shrink-0 items-center gap-1.5 pr-1 pl-2">
          <Tip boundary="viewport" label={<span className="text-[0.68rem]">{stateLabel}</span>} side="top">
            <span
              aria-label={stateLabel}
              className={cn('size-1.5 shrink-0 cursor-default rounded-full transition-colors duration-200', pulseTone, liveState && 'cmdbar-pulse')}
              role="img"
            />
          </Tip>
          <span aria-hidden className="cmdbar-glow text-[0.82rem] leading-none text-(--ui-accent)">
            ❯
          </span>
        </span>
        {drilled && (
          <>
            <Tip boundary="viewport" label={<span className="text-[0.68rem]">{copy.backHint}</span>} side="top">
              <button
                aria-label={copy.back}
                className="cmdbar-enter inline-flex h-full shrink-0 cursor-pointer items-center border-0 bg-transparent px-1.5 font-mono text-[0.78rem] leading-none text-(--ui-text-secondary) transition-colors duration-150 hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-primary) focus-visible:bg-(--ui-control-active-background) focus-visible:outline-none"
                data-slot="command-suggestion-back"
                onClick={() => setDismissedFor(drill)}
                type="button"
              >
                ↩
              </button>
            </Tip>
            {segmentSeparator(40)}
          </>
        )}
        {model.chips.map((chip, index) => {
          const active = isSuggestionActive(text, chip)
          const meta = copy.chips[chip.id]
          const isPending = pendingId === chip.id
          const delay = starts[index] ?? 0
          const chars = chip.label.length + 1
          const hint = active ? copy.prefixActiveHint : chip.kind === 'instant' ? copy.instantHint : copy.prefixHint
          const tip = (
            <span className="flex flex-col gap-0.5 text-left">
              <code className="font-mono text-[0.7rem] font-semibold">{meta?.syntax ?? chip.label}</code>
              {meta?.description ? (
                <span className="text-[0.68rem] font-normal leading-snug opacity-85">{meta.description}</span>
              ) : null}
              <span className="text-[0.62rem] font-normal leading-snug opacity-65">{hint}</span>
            </span>
          )

          return (
            <Fragment key={`${modelKey}:${chip.id}`}>
              {index > 0 && segmentSeparator(delay)}
              <Tip boundary="viewport" label={tip} side="top">
                <button
                  aria-label={meta?.syntax ?? chip.label}
                  aria-pressed={chip.kind === 'prefix' ? active : undefined}
                  className={chipClass(chip, active)}
                  data-active={active ? '' : undefined}
                  data-emphasis={chip.emphasis ? '' : undefined}
                  data-kind={chip.kind}
                  data-slot="command-suggestion-chip"
                  disabled={pending}
                  onClick={() => chooseChip(chip)}
                  type="button"
                >
                  <span
                    className="cmdbar-type inline-flex items-center gap-1"
                    style={
                      {
                        '--cmdbar-chars': chars,
                        '--cmdbar-type-delay': `${delay}ms`,
                        '--cmdbar-type-duration': `${chars * BAR_TYPE_MS + 90}ms`
                      } as CSSProperties
                    }
                  >
                    {isPending ? (
                      <Codicon aria-hidden className="opacity-70" name="loading" size="0.72rem" spinning />
                    ) : (
                      chip.kind === 'instant' && (
                        <span aria-hidden className="text-[0.8em] leading-none opacity-75">
                          {suggestionGlyph(chip)}
                        </span>
                      )
                    )}
                    <span className="whitespace-nowrap">{chip.label}</span>
                    {chip.kind === 'prefix' && !isPending && (
                      <span aria-hidden className="text-[0.72em] leading-none opacity-40">
                        {suggestionGlyph(chip)}
                      </span>
                    )}
                  </span>
                </button>
              </Tip>
            </Fragment>
          )
        })}
        {LINE_CURSOR}
        </div>
        {(scrollEdges.left || scrollEdges.right) && (
          <button
            aria-label={copy.scrollRight}
            className={arrowClass}
            data-slot="command-suggestion-scroll-right"
            disabled={!scrollEdges.right}
            onClick={() => scrollStep(1)}
            type="button"
          >
            ›
          </button>
        )}
      </div>
    </div>
  )
}

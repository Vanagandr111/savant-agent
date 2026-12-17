import { useAuiState } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useRef, useState } from 'react'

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
  isSuggestionActive
} from './command-suggestions'
import { useComposerScope } from './scope'
import { useSessionValue } from './status-stack/session-control-utils'

/** Poll cadence for the global ESTOP flag: it also changes from a terminal `hermes pause`. */
const ESTOP_POLL_MS = 4_000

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
  writeDraft: (next: string) => void
}

const CHIP_ICON: Record<string, string> = {
  'pause-off': 'debug-continue',
  stop: 'debug-stop'
}

function SuggestionIcon({ chip }: { chip: CommandSuggestion }) {
  if (chip.kind === 'prefix') {
    return <Codicon aria-hidden className="opacity-55" name="ellipsis" size="0.72rem" />
  }

  return <Codicon aria-hidden name={CHIP_ICON[chip.id] ?? 'zap'} size="0.72rem" />
}

function chipToneClass(chip: CommandSuggestion): string {
  if (chip.tone === 'danger') {
    return 'border-destructive/30 bg-destructive/10 text-destructive hover:bg-destructive/20'
  }

  if (chip.tone === 'automation') {
    return 'border-[color-mix(in_srgb,var(--ui-accent)_42%,transparent)] bg-(--ui-bg-elevated) text-(--ui-text-secondary) hover:text-(--ui-text-primary)'
  }

  return 'border-(--ui-stroke-secondary) bg-(--ui-bg-elevated) text-(--ui-text-secondary) hover:bg-(--ui-control-hover-background) hover:text-(--ui-text-primary)'
}

function chipEmphasisClass(chip: CommandSuggestion): string {
  if (!chip.emphasis) {
    return ''
  }

  return chip.tone === 'danger'
    ? 'ring-1 ring-destructive/40'
    : 'border-(--ui-accent) bg-[color-mix(in_srgb,var(--ui-accent)_15%,transparent)] text-(--ui-text-primary)'
}

/**
 * COMMAND SUGGESTION BAR — the T9 strip above the composer. Chips come from
 * `deriveCommandSuggestions`; instant chips run a slash command through the
 * existing dispatcher, prefix chips edit the draft (swap-in-place, toggle on a
 * second click). Tooltips use the project's portal `Tip`, so the bar's
 * horizontal overflow never clips them.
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

  const chooseChip = (chip: CommandSuggestion) => {
    if (chip.kind === 'instant') {
      void runInstant(chip)

      return
    }

    writeDraft(applySuggestionPrefix(readDraft(), chip))
  }

  if (hidden || model.chips.length === 0) {
    return null
  }

  const pending = pendingId !== null

  return (
    <div className="px-[5px] pb-1.5 pt-0.5" data-slot="command-suggestion-bar">
      <div
        aria-label={copy.barLabel}
        className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        data-slot="command-suggestion-row"
        role="toolbar"
        style={{
          // Soft fade at the right edge of the row itself, so a clipped next
          // chip reads as "scroll for more" without an overlay darkening chips.
          maskImage: 'linear-gradient(to right, black calc(100% - 1.5rem), transparent)',
          WebkitMaskImage: 'linear-gradient(to right, black calc(100% - 1.5rem), transparent)'
        }}
      >
          {drilled && (
            <Tip boundary="viewport" label={<span className="text-[0.68rem]">{copy.backHint}</span>} side="top">
              <button
                aria-label={copy.back}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-(--ui-stroke-secondary) bg-(--ui-bg-elevated) text-(--ui-text-secondary) transition-colors hover:text-(--ui-text-primary)"
                data-slot="command-suggestion-back"
                onClick={() => setDismissedFor(drill)}
                type="button"
              >
                <Codicon aria-hidden name="chevron-left" size="0.8rem" />
              </button>
            </Tip>
          )}
          {model.chips.map(chip => {
            const active = isSuggestionActive(text, chip)
            const meta = copy.chips[chip.id]
            const isPending = pendingId === chip.id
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
              <Tip boundary="viewport" key={`${model.scope}:${chip.id}`} label={tip} side="top">
                <button
                  aria-label={meta?.syntax ?? chip.label}
                  aria-pressed={chip.kind === 'prefix' ? active : undefined}
                  className={cn(
                    'inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-[0.6875rem] font-medium leading-none transition-colors',
                    'focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-(--ui-accent)',
                    'disabled:cursor-default disabled:opacity-45',
                    chipToneClass(chip),
                    chipEmphasisClass(chip),
                    active &&
                      'border-(--ui-accent) bg-[color-mix(in_srgb,var(--ui-accent)_16%,transparent)] text-(--ui-text-primary)'
                  )}
                  data-kind={chip.kind}
                  data-slot="command-suggestion-chip"
                  disabled={pending}
                  onClick={() => chooseChip(chip)}
                  type="button"
                >
                  {isPending ? (
                    <Codicon aria-hidden className="opacity-70" name="loading" size="0.72rem" spinning />
                  ) : (
                    <SuggestionIcon chip={chip} />
                  )}
                  <span className="whitespace-nowrap">{chip.label}</span>
                </button>
              </Tip>
            )
          })}
      </div>
    </div>
  )
}

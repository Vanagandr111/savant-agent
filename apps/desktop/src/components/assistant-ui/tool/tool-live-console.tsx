'use client'

import { useStore } from '@nanostores/react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { useGatewayRequest } from '@/app/gateway/hooks/use-gateway-request'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { $toolOutputFor } from '@/store/tool-output'
import { cn } from '@/lib/utils'

interface ToolLiveConsoleProps {
  sessionId: string
  toolCallId: string
  /** The call is still running (message running + no result yet). */
  running: boolean
  /** The settled result says the user stopped this call. */
  stopped?: boolean
}

/** Expandable mini-console under a running terminal / execute_code call (Codex style).

 *  Header: collapse toggle, line counter, last line preview while collapsed, and a stop button
 *  that asks the gateway to cancel THIS call (`session.cancel_tool` — the turn keeps going).
 *  Body: monospaced ring text (<= 500 lines / 64 KiB, ANSI stripped in the store), fixed
 *  max-height with its own scroll, autoscroll only while the user is at the bottom. */
export function ToolLiveConsole({ sessionId, toolCallId, running, stopped = false }: ToolLiveConsoleProps) {
  const output = useStore(useMemo(() => $toolOutputFor(sessionId, toolCallId), [sessionId, toolCallId]))
  // Same request path as the composer's Stop (`session.interrupt`): the live active
  // gateway socket, with the canonical attach/resume bookkeeping.
  const { requestGateway } = useGatewayRequest()
  const [expanded, setExpanded] = useState(false)
  const [stopping, setStopping] = useState(false)
  const preRef = useRef<HTMLPreElement>(null)
  const stickRef = useRef(true)

  const text = output?.text ?? ''
  const lines = output?.lines ?? 0
  const lastLine = useMemo(() => {
    const all = text.trimEnd().split('\n')

    return (all[all.length - 1] ?? '').trim()
  }, [text])

  // The command ended: drop the transient "stopping" latch so a later run starts clean.
  useEffect(() => {
    if (!running) {
      setStopping(false)
    }
  }, [running])

  useEffect(() => {
    const el = preRef.current

    if (el && stickRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [text, expanded])

  const onScroll = () => {
    const el = preRef.current

    if (el) {
      stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    }
  }

  const stop = async () => {
    if (stopping || !sessionId) {
      return
    }

    setStopping(true)

    try {
      const result = await requestGateway<{ applied?: boolean; status?: string }>('session.cancel_tool', {
        session_id: sessionId,
        tool_call_id: toolCallId
      })

      if (!result?.applied) {
        console.warn('session.cancel_tool was not applied', result)
        setStopping(false)
      }
    } catch (error) {
      console.error('session.cancel_tool failed', error)
      setStopping(false)
    }
  }

  if (!running && !text && !stopped) {
    return null
  }

  return (
    <div
      className="mx-2 mb-1.5 overflow-hidden rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-bg-secondary)"
      data-slot="tool-console"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-[length:calc(0.6875rem*var(--conversation-meta-scale,1))]">
        <button
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-(--ui-text-secondary) hover:text-(--ui-text-primary)"
          onClick={() => setExpanded(open => !open)}
          type="button"
        >
          <Codicon name={expanded ? 'chevron-down' : 'chevron-right'} size="0.75rem" />
          <span className="shrink-0">Консоль</span>
          <span className="shrink-0 tabular-nums text-(--ui-text-tertiary)">{lines} строк</span>
          {!expanded && lastLine && (
            <span className="min-w-0 flex-1 truncate font-mono text-(--ui-text-tertiary)">{lastLine}</span>
          )}
        </button>
        {stopped ? (
          <span className="shrink-0 text-(--ui-text-tertiary)" data-slot="tool-stopped">
            Остановлено пользователем
          </span>
        ) : running ? (
          <Button
            aria-label="Остановить команду"
            className="h-5 shrink-0 gap-1 px-1.5 text-[0.6875rem]"
            disabled={stopping}
            onClick={stop}
            size="sm"
            type="button"
            variant="ghost"
          >
            <Codicon name="debug-stop" size="0.75rem" />
            {stopping ? 'Останавливаю…' : 'Стоп'}
          </Button>
        ) : null}
      </div>
      {expanded && (
        <pre
          className={cn(
            'm-0 max-h-48 overflow-auto whitespace-pre-wrap break-words px-2 pb-2 font-mono',
            'text-[length:calc(0.6875rem*var(--conversation-meta-scale,1))] leading-snug text-(--ui-text-secondary)'
          )}
          onScroll={onScroll}
          ref={preRef}
        >
          {text || '…'}
        </pre>
      )}
    </div>
  )
}

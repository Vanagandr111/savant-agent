import { useEffect, useState } from 'react'

import { getSession, setSessionAtlasEnabled } from '@/api/sessions'
import { Tip } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'

/** Per-chat Atlas switch. Stored on the session row in state.db. */
export function AtlasToggle({
  sessionId,
  profile
}: {
  sessionId: string
  profile?: null | string
}) {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let live = true
    setEnabled(null)
    if (!sessionId) return
    getSession(sessionId, profile || undefined)
      .then(row => {
        if (live) setEnabled(row.atlas_enabled !== false)
      })
      .catch(() => {
        if (live) setEnabled(true)
      })
    return () => {
      live = false
    }
  }, [profile, sessionId])

  if (!sessionId || enabled === null) return null

  const toggle = async () => {
    if (busy) return
    const next = !enabled
    setBusy(true)
    setEnabled(next)
    try {
      const res = await setSessionAtlasEnabled(sessionId, next, profile || undefined)
      if (typeof res?.atlas_enabled === 'boolean') setEnabled(res.atlas_enabled)
    } catch {
      setEnabled(!next)
    } finally {
      setBusy(false)
    }
  }

  const label = enabled ? 'Атлас: вкл' : 'Атлас: выкл'
  const tip = enabled
    ? 'Атлас включён для этого чата: заметки подтягиваются в контекст и чат индексируется в Атлас'
    : 'Атлас выключен для этого чата: чат не читает Атлас и не индексируется в него'

  return (
    <Tip label={tip}>
      <button
        aria-checked={enabled}
        aria-label={label}
        className={cn(
          'pointer-events-auto me-2 flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] leading-4 transition-colors',
          enabled
            ? 'border-[rgba(212,179,106,.55)] bg-[rgba(212,179,106,.12)] text-[#D4B36A]'
            : 'border-(--ui-stroke-secondary) bg-transparent text-(--ui-text-tertiary)'
        )}
        data-atlas-enabled={enabled ? 'true' : 'false'}
        data-slot="atlas-toggle"
        disabled={busy}
        onClick={() => void toggle()}
        role="switch"
        type="button"
      >
        <span
          aria-hidden
          className={cn('size-1.5 rounded-full', enabled ? 'bg-[#D4B36A]' : 'bg-(--ui-text-tertiary)')}
        />
        <span>Атлас</span>
        <span className="opacity-70">{enabled ? 'вкл' : 'выкл'}</span>
      </button>
    </Tip>
  )
}

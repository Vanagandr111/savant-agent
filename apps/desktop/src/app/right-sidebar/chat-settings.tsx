import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { getSession, setSessionAtlasEnabled, setSessionCustomPrompt } from '@/api/sessions'
import { Codicon } from '@/components/ui/codicon'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { $activeGatewayProfile } from '@/store/profile'
import { openChatSettings } from '@/store/chat-settings-pane'

const MAX_PROMPT = 16000

export function ChatSettingsPane() {
  const view = useSessionView()
  const storedId = useStore(view.$storedId)
  const runtimeId = useStore(view.$runtimeId)
  const sessionId = storedId || runtimeId || ''
  const profile = useStore($activeGatewayProfile) || undefined
  const [atlas, setAtlas] = useState<boolean | null>(null)
  const [prompt, setPrompt] = useState('')
  const [savedPrompt, setSavedPrompt] = useState('')
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const [busy, setBusy] = useState(false)
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setAtlas(null)
    setPrompt('')
    setSavedPrompt('')
    setStatus('idle')
    if (!sessionId) return
    try {
      const row = await getSession(sessionId, profile)
      if (seq !== loadSeq.current) return
      setAtlas(row.atlas_enabled !== false)
      setPrompt(row.custom_system_prompt || '')
      setSavedPrompt(row.custom_system_prompt || '')
    } catch {
      if (seq === loadSeq.current) setAtlas(true)
    }
  }, [profile, sessionId])

  useEffect(() => {
    void load()
  }, [load])

  if (!sessionId) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-(--ui-text-tertiary)">
        Откройте чат, чтобы менять его настройки.
      </div>
    )
  }

  const toggleAtlas = async () => {
    if (busy || atlas === null) return
    const next = !atlas
    setBusy(true)
    setAtlas(next)
    try {
      const res = await setSessionAtlasEnabled(sessionId, next, profile)
      if (typeof res?.atlas_enabled === 'boolean') setAtlas(res.atlas_enabled)
    } catch {
      setAtlas(!next)
    } finally {
      setBusy(false)
    }
  }

  const savePrompt = async (text = prompt) => {
    if (busy) return
    setBusy(true)
    setStatus('saving')
    try {
      const res = await setSessionCustomPrompt(sessionId, text, profile)
      const saved = res?.custom_system_prompt ?? text.trim()
      setPrompt(saved)
      setSavedPrompt(saved)
      setStatus('saved')
    } catch {
      setStatus('error')
    } finally {
      setBusy(false)
    }
  }

  const dirty = prompt.trim() !== savedPrompt.trim()

  return (
    <aside
      aria-label="Настройки чата"
      className="flex h-full min-h-0 w-full flex-col overflow-auto bg-(--ui-sidebar-surface-background) p-3 text-(--ui-text-primary)"
      data-slot="chat-settings-pane"
    >
      <div className="mb-3 flex items-center gap-2">
        <Codicon name="settings-gear" size="0.875rem" />
        <h2 className="text-[13px] font-medium">Настройки чата</h2>
      </div>

      <section className="mb-3 rounded-lg border border-(--ui-stroke-secondary) p-3" data-slot="chat-settings-atlas">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium">Атлас знаний</div>
            <p className="mt-1 text-[11px] leading-relaxed text-(--ui-text-tertiary)">
              При выключении этот чат не получает ссылки из Атласа, не видит инструменты atlas_* и
              не индексируется в базу знаний.
            </p>
          </div>
          <button
            aria-checked={atlas === true}
            aria-label={atlas ? 'Атлас знаний: вкл' : 'Атлас знаний: выкл'}
            className={cn(
              'relative mt-0.5 h-5 w-9 shrink-0 rounded-full border transition-colors disabled:opacity-50',
              atlas
                ? 'border-[rgba(212,179,106,.7)] bg-[rgba(212,179,106,.35)]'
                : 'border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)'
            )}
            data-slot="chat-settings-atlas-toggle"
            disabled={busy || atlas === null}
            onClick={() => void toggleAtlas()}
            role="switch"
            type="button"
          >
            <span
              className={cn(
                'absolute top-0.5 size-3.5 rounded-full bg-[#F1EDE4] transition-all',
                atlas ? 'left-[18px]' : 'left-0.5'
              )}
            />
          </button>
        </div>
      </section>

      <section className="rounded-lg border border-(--ui-stroke-secondary) p-3" data-slot="chat-settings-prompt">
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12px] font-medium">Локальный промпт чата</div>
          <span className="text-[10.5px] text-(--ui-text-quaternary)">
            {prompt.length} / {MAX_PROMPT}
          </span>
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-(--ui-text-tertiary)">
          Дополнительные правила действуют только в этом чате и добавляются к общему системному
          промпту.
        </p>
        <textarea
          aria-label="Локальный системный промпт чата"
          className="mt-2 min-h-40 w-full resize-y rounded-md border border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary) p-2 text-[12px] leading-relaxed text-(--ui-text-primary) outline-none focus:border-[rgba(212,179,106,.5)]"
          maxLength={MAX_PROMPT}
          onChange={e => {
            setPrompt(e.target.value)
            setStatus('idle')
          }}
          placeholder="Например: отвечай кратко, всегда используй русский язык, не предлагай код без тестов…"
          value={prompt}
        />
        <div className="mt-2 flex items-center gap-2">
          <button
            className="rounded-md bg-[#D4B36A] px-2.5 py-1 text-[11.5px] font-medium text-[#14110C] disabled:opacity-50"
            data-slot="chat-settings-save"
            disabled={busy || !dirty}
            onClick={() => void savePrompt()}
            type="button"
          >
            Сохранить
          </button>
          <button
            className="rounded-md border border-(--ui-stroke-secondary) px-2.5 py-1 text-[11.5px] text-(--ui-text-secondary) disabled:opacity-50"
            data-slot="chat-settings-clear"
            disabled={busy || (!prompt && !savedPrompt)}
            onClick={() => void savePrompt('')}
            type="button"
          >
            Очистить
          </button>
          <span className="ms-auto text-[11px] text-(--ui-text-tertiary)" data-slot="chat-settings-status">
            {status === 'saving'
              ? 'Сохранение…'
              : status === 'saved'
                ? 'Сохранено'
                : status === 'error'
                  ? 'Ошибка сохранения'
                  : dirty
                    ? 'Есть изменения'
                    : ''}
          </span>
        </div>
      </section>
    </aside>
  )
}

/** Compact header hint shown only when the chat has Atlas off or a local prompt. */
export function ChatSettingsIndicator() {
  const view = useSessionView()
  const storedId = useStore(view.$storedId)
  const runtimeId = useStore(view.$runtimeId)
  const sessionId = storedId || runtimeId || ''
  const profile = useStore($activeGatewayProfile) || undefined
  const [state, setState] = useState<{ atlas: boolean; prompt: boolean } | null>(null)

  useEffect(() => {
    let live = true
    setState(null)
    if (!sessionId) return
    getSession(sessionId, profile)
      .then(row => {
        if (!live) return
        const atlas = row.atlas_enabled !== false
        const prompt = Boolean((row.custom_system_prompt || '').trim())
        setState(atlas || prompt ? { atlas, prompt } : null)
      })
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [profile, sessionId])

  if (!state) return null
  const label = [!state.atlas ? 'Атлас выкл' : '', state.prompt ? 'Промпт чата' : ''].filter(Boolean).join(' · ')
  return (
    <button
      aria-label={`Открыть настройки чата: ${label}`}
      className="pointer-events-auto me-2 flex shrink-0 items-center gap-1 rounded-full border border-(--ui-stroke-secondary) px-2 py-0.5 text-[10.5px] text-(--ui-text-tertiary)"
      data-slot="chat-settings-indicator"
      onClick={() => openChatSettings()}
      type="button"
    >
      <Codicon name="settings-gear" size="0.75rem" />
      <span>{label}</span>
    </button>
  )
}

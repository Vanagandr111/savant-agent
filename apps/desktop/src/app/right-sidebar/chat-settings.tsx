import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { getSession, setSessionAtlasEnabled, setSessionCustomPrompt } from '@/api/sessions'
import { Codicon } from '@/components/ui/codicon'
import { Switch } from '@/components/ui/switch'
import { useI18n } from '@/i18n'
import { $activeGatewayProfile } from '@/store/profile'
import { notifyError } from '@/store/notifications'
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
    } catch (error) {
      setAtlas(!next)
      notifyError(error, 'Не удалось переключить «Атлас знаний»')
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
      <div className="mb-3 flex items-center gap-2 text-[var(--portal-text-brand,var(--ui-accent))]">
        <Codicon name="settings-gear" size="0.875rem" />
        <h2 className="text-[13px] font-medium text-[var(--portal-text-primary,var(--ui-text-primary))]">Настройки чата</h2>
      </div>

      <section
        className="mb-3 rounded-[var(--portal-radius-settings-card,0.625rem)] border border-[color:var(--portal-stroke-control,var(--ui-stroke-secondary))] bg-[var(--portal-surface-card,var(--ui-bg-card))] p-3"
        data-slot="chat-settings-atlas"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium">Атлас знаний</div>
            <p className="mt-1 text-[11px] leading-relaxed text-(--ui-text-tertiary)">
              При выключении этот чат не получает ссылки из Атласа, не видит инструменты atlas_* и
              не индексируется в базу знаний.
            </p>
          </div>
          <Switch
            aria-label={atlas ? 'Атлас знаний: вкл' : 'Атлас знаний: выкл'}
            checked={atlas === true}
            disabled={busy || atlas === null}
            onCheckedChange={() => void toggleAtlas()}
          />
        </div>
      </section>

      <section
        className="rounded-[var(--portal-radius-settings-card,0.625rem)] border border-[color:var(--portal-stroke-control,var(--ui-stroke-secondary))] bg-[var(--portal-surface-card,var(--ui-bg-card))] p-3"
        data-slot="chat-settings-prompt"
      >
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
          className="mt-2 min-h-40 w-full resize-y rounded-[var(--portal-radius-control,0.25rem)] border border-[color:var(--portal-stroke-field,var(--ui-stroke-secondary))] bg-[var(--portal-surface-control,var(--ui-bg-tertiary))] p-2 text-[12px] leading-relaxed text-[var(--portal-text-primary,var(--ui-text-primary))] outline-none focus:border-[color:var(--portal-surface-brand,var(--ui-accent))]"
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
            className="rounded-[var(--portal-radius-control,0.25rem)] bg-[var(--portal-surface-brand,var(--ui-accent-secondary))] px-2.5 py-1 text-[11.5px] font-medium text-[var(--portal-text-on-brand,var(--dt-primary-foreground,#fff))] transition-colors hover:bg-[var(--portal-surface-brand-hover,var(--ui-accent-secondary))] disabled:opacity-50"
            data-slot="chat-settings-save"
            disabled={busy || !dirty}
            onClick={() => void savePrompt()}
            type="button"
          >
            Сохранить
          </button>
          <button
            className="rounded-[var(--portal-radius-control,0.25rem)] border border-[color:var(--portal-stroke-control,var(--ui-stroke-secondary))] px-2.5 py-1 text-[11.5px] text-[var(--portal-text-secondary,var(--ui-text-secondary))] transition-colors hover:bg-[var(--portal-surface-control-hover,var(--ui-control-hover-background))] disabled:opacity-50"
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

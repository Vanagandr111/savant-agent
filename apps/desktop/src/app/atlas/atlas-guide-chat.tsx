import { useEffect, useRef, useState } from 'react'

import { Tip } from '@/components/ui/tooltip'

import {
  type AtlasGuideFocus,
  type AtlasGuideResponse,
  type AtlasGuideTask,
  type AtlasMutations,
  getAtlasGuideTasks,
  postAtlasGuide
} from '@/api/atlas'

import { buildGuideHistory, type GuideChatMessage, messageFromGuide } from './atlas-guide'

export interface AtlasGuideChatProps {
  open: boolean
  onClose: () => void
  onOpenNote: (path: string) => void
  onOpenCard?: (path: string) => void
  onFocus: (focus: AtlasGuideFocus, highlights: string[]) => void
  onMutations?: (mutations: AtlasMutations) => void
  activeCore?: string
  activePath?: string | null
}

export function AtlasGuideChat({
  open,
  onClose,
  onOpenNote,
  onOpenCard,
  onFocus,
  onMutations,
  activeCore,
  activePath
}: AtlasGuideChatProps) {
  const [messages, setMessages] = useState<GuideChatMessage[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [activeTasks, setActiveTasks] = useState<AtlasGuideTask[]>([])
  const nextId = useRef(0)
  const tasksInitialized = useRef(false)
  const notifiedJobs = useRef<Set<string>>(new Set())
  const mutationsRef = useRef(onMutations)
  mutationsRef.current = onMutations

  useEffect(() => {
    if (!open) {
      return
    }
    let cancelled = false
    const poll = async () => {
      try {
        const info = await getAtlasGuideTasks()
        if (cancelled) {
          return
        }
        setActiveTasks(info.active ?? [])
        const completed = info.completed ?? []
        if (!tasksInitialized.current) {
          tasksInitialized.current = true
          completed.forEach(task => notifiedJobs.current.add(task.job_id))
          return
        }
        for (const task of [...completed].reverse()) {
          if (notifiedJobs.current.has(task.job_id)) {
            continue
          }
          notifiedJobs.current.add(task.job_id)
          const failed = task.status === 'error'
          const text = failed
            ? `⚠ Фоновая задача «${task.title}» завершилась с ошибкой: ${task.error || 'неизвестная ошибка'}`
            : `⚙ Фоновая задача «${task.title}» завершена.\n${task.report || ''}`
          setMessages(previous => [
            ...previous,
            { id: `task-${task.job_id}`, role: 'assistant', text }
          ])
          if (task.mutations) {
            mutationsRef.current?.(task.mutations)
          }
        }
      } catch {
        // quiet background poll
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 2200)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [open])

  if (!open) {
    return null
  }

  const send = async (raw = input) => {
    const query = raw.trim()
    if (!query || loading) {
      return
    }
    const userId = `u-${nextId.current++}`
    const userMessage: GuideChatMessage = { id: userId, role: 'user', text: query }
    const history = buildGuideHistory([...messages, userMessage])
    setMessages(previous => [...previous, userMessage])
    setInput('')
    setLoading(true)
    setError('')
    try {
      const response: AtlasGuideResponse = await postAtlasGuide({
        query,
        history: history.slice(0, -1),
        active_core: activeCore,
        active_path: activePath ?? undefined
      })
      setMessages(previous => [...previous, messageFromGuide(response, `a-${nextId.current++}`)])
      const actions = response.actions ?? []
      let handled = false
      for (const action of actions) {
        if (action.type === 'focus_node' || action.type === 'focus_core') {
          handled = true
          onFocus(
            action.type === 'focus_node'
              ? { type: 'node', path: action.path, core: action.core ?? '' }
              : { type: 'core', path: '', core: action.core },
            response.highlights ?? []
          )
        } else if (action.type === 'open_card') {
          handled = true
          onFocus({ type: 'node', path: action.path, core: action.core ?? '' }, response.highlights ?? [])
          onOpenCard?.(action.path)
        } else if (action.type === 'open_tab') {
          handled = true
          onOpenNote(action.path)
        }
      }
      if (!handled && response.focus && response.focus.type !== 'none') {
        onFocus(response.focus, response.highlights ?? [])
      }
      if (response.mutations) {
        onMutations?.(response.mutations)
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLoading(false)
    }
  }

  return (
    <aside className='atlas-guide-chat' data-slot='atlas-guide-chat'>
      <header className='atlas-guide-head'>
        <span className='atlas-guide-title'>✦ ИИ-гид</span>
        {activeTasks.length > 0 && (
          <span
            className='atlas-guide-task-indicator'
            data-slot='atlas-guide-task-indicator'
            title={activeTasks.map(task => task.title).join(' · ')}
          >
            ⚙ В работе: {activeTasks[0]?.title?.slice(0, 28) || 'задача'}
            {activeTasks.length > 1 ? ` +${activeTasks.length - 1}` : ''}
          </span>
        )}
        <div className='atlas-guide-head-actions'>
          <Tip label='Очистить историю мини-чата'>
            <button
              aria-label='Очистить историю мини-чата'
              className='atlas-guide-icon-btn'
              onClick={() => {
                setMessages([])
                setError('')
              }}
              type='button'
            >
              ⌫
            </button>
          </Tip>
          <Tip label='Свернуть ИИ-гида'>
            <button aria-label='Свернуть ИИ-гида' className='atlas-guide-icon-btn' onClick={onClose} type='button'>
              ×
            </button>
          </Tip>
        </div>
      </header>
      <div className='atlas-guide-messages'>
        {messages.length === 0 && (
          <div className='atlas-guide-empty'>
            Спросите о ядрах, заметках и связях Атласа. Например: «Покажи ядро skills» или «Где про настройку моделей?».
          </div>
        )}
        {messages.map(message => (
          <div className={`atlas-guide-message is-${message.role}`} key={message.id}>
            <div className='atlas-guide-bubble'>{message.text}</div>
            {message.references && message.references.length > 0 && (
              <div className='atlas-guide-chips'>
                {message.references.map(reference => (
                  <span className='atlas-guide-chip-wrap' key={reference.path}>
                    <Tip label={`Перелететь к «${reference.title}» и подсветить`}>
                      <button
                        className='atlas-guide-chip'
                        onClick={() =>
                          onFocus(
                            { type: 'node', path: reference.path, core: reference.core },
                            message.highlights ?? [reference.path]
                          )
                        }
                        type='button'
                      >
                        ✦ {reference.title}
                      </button>
                    </Tip>
                    <Tip label='Открыть заметку во вкладке'>
                      <button
                        aria-label={`Открыть ${reference.title}`}
                        className='atlas-guide-chip-open'
                        onClick={() => onOpenNote(reference.path)}
                        type='button'
                      >
                        ↗
                      </button>
                    </Tip>
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
        {loading && <div className='atlas-guide-pending'>Думает…</div>}
        {error && (
          <div className='atlas-guide-error' role='alert'>
            {error}
          </div>
        )}
      </div>
      <form
        className='atlas-guide-form'
        onSubmit={event => {
          event.preventDefault()
          void send()
        }}
      >
        <input
          aria-label='Вопрос ИИ-гиду'
          className='atlas-guide-input'
          disabled={loading}
          onChange={event => setInput(event.target.value)}
          placeholder='Спросить Атлас…'
          value={input}
        />
        <button className='atlas-guide-send' disabled={loading || !input.trim()} type='submit'>
          ↑
        </button>
      </form>
    </aside>
  )
}

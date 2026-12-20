import { useCallback, useEffect, useRef, useState } from 'react'

import { Tip } from '@/components/ui/tooltip'

import {
  type AtlasLibrarianStatus,
  getLibrarianPending,
  getLibrarianStatus,
  postLibrarianEvolve,
  postLibrarianIngest,
  postLibrarianLint
} from '@/api/atlas'

import { cn } from '@/lib/utils'

export interface AtlasDockProps {
  hidden?: boolean
  docked?: boolean
  activeCore?: string
  guideOpen: boolean
  onOpenAudit: () => void
  onOpenScan: () => void
  onRefresh: () => void
  onToggleGuide: () => void
}

type CommandKind = 'ingest' | 'lint' | 'evolve'

export function AtlasDock({ hidden, docked, activeCore, guideOpen, onOpenAudit, onOpenScan, onRefresh, onToggleGuide }: AtlasDockProps) {
  const [status, setStatus] = useState<AtlasLibrarianStatus | null>(null)
  const [pending, setPending] = useState(0)
  const [busy, setBusy] = useState<CommandKind | null>(null)
  const [error, setError] = useState('')
  const [showStatus, setShowStatus] = useState(false)
  const previousActive = useRef(0)

  const poll = useCallback(async () => {
    try {
      const [nextStatus, nextPending] = await Promise.all([
        getLibrarianStatus(),
        getLibrarianPending().catch(() => null)
      ])
      setStatus(nextStatus)
      if (nextPending) {
        setPending(nextPending.count ?? 0)
      }
      const active = nextStatus.active_count ?? 0
      if (previousActive.current > 0 && active === 0) {
        onRefresh()
      }
      previousActive.current = active
    } catch {
      // quiet dock: transient failures should not spam the graph
    }
  }, [onRefresh])

  useEffect(() => {
    void poll()
    const timer = window.setInterval(() => void poll(), 2200)
    return () => window.clearInterval(timer)
  }, [poll])

  const activeKinds = new Set(
    (status?.jobs ?? [])
      .filter(job => job.status === 'queued' || job.status === 'running')
      .map(job => job.kind)
      .filter((kind): kind is CommandKind => kind === 'ingest' || kind === 'lint' || kind === 'evolve')
  )
  const lintIssues = status?.last_report?.total_issues ?? 0
  const guideActive = (status?.jobs ?? []).filter(
    job => job.kind === 'delegate' && (job.status === 'queued' || job.status === 'running')
  ).length

  const run = async (kind: CommandKind) => {
    if (busy || activeKinds.has(kind)) {
      return
    }
    setBusy(kind)
    setError('')
    try {
      if (kind === 'ingest') {
        // Pass the focused core so the Librarian can resolve the target even
        // without a project session context on the backend.
        await postLibrarianIngest({ core: activeCore || undefined })
      } else if (kind === 'lint') {
        await postLibrarianLint({})
      } else {
        await postLibrarianEvolve({})
      }
      await poll()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
    }
  }

  if (hidden) {
    return null
  }

  return (
    <div className={cn('atlas-dock-wrap', docked && 'is-docked')} data-slot='atlas-dock'>
      {showStatus && (
        <div className='atlas-dock-status' role='status'>
          <div className='atlas-dock-status-title'>Статус Атласа</div>
          <div className='atlas-dock-status-row'>
            <span>Библиотекарь</span>
            <strong>{(status?.active_count ?? 0) > 0 ? `работает · ${status?.active_count}` : 'свободен'}</strong>
          </div>
          <div className='atlas-dock-status-row'>
            <span>Предложения</span>
            <strong>{pending}</strong>
          </div>
          <div className='atlas-dock-status-row'>
            <span>Проблемы графа</span>
            <strong>{lintIssues}</strong>
          </div>
          {(status?.jobs ?? [])
            .filter(job => job.status === 'running' || job.status === 'queued')
            .slice(0, 4)
            .map(job => (
              <div className='atlas-dock-status-job' key={job.job_id}>
                {job.kind} · {job.status} {job.progress ? `· ${job.progress}` : ''}
              </div>
            ))}
          {status?.last_lint?.error && <div className='atlas-dock-status-error'>{status.last_lint.error}</div>}
        </div>
      )}
      <div className='atlas-dock'>
        <Tip label='Сканировать проект и обновить индекс Атласа — /atlas scan'>
          <button className='atlas-dock-btn' onClick={onOpenScan} type='button'>
            <span aria-hidden>⌕</span> Сканировать
          </button>
        </Tip>
        <Tip label='Скомпилировать новые знания из сессий и сырых заметок — /atlas ingest'>
          <button
            aria-busy={activeKinds.has('ingest') || busy === 'ingest'}
            className={cn('atlas-dock-btn', activeKinds.has('ingest') && 'is-busy')}
            disabled={busy !== null || activeKinds.has('ingest')}
            onClick={() => void run('ingest')}
            type='button'
          >
            <span aria-hidden>✦</span> Ingest
          </button>
        </Tip>
        <Tip label='Проверить граф: битые ссылки, сироты, дубли и осиротевший кэш — /atlas lint'>
          <button
            aria-busy={activeKinds.has('lint') || busy === 'lint'}
            className={cn('atlas-dock-btn', activeKinds.has('lint') && 'is-busy')}
            disabled={busy !== null || activeKinds.has('lint')}
            onClick={() => void run('lint')}
            type='button'
          >
            <span aria-hidden>⚠</span> Lint
            {lintIssues > 0 && <em className='atlas-dock-badge'>{lintIssues}</em>}
          </button>
        </Tip>
        <Tip label='Запустить самосовершенствование и self-heal графа — /atlas evolve'>
          <button
            aria-busy={activeKinds.has('evolve') || busy === 'evolve'}
            className={cn('atlas-dock-btn', activeKinds.has('evolve') && 'is-busy')}
            disabled={busy !== null || activeKinds.has('evolve')}
            onClick={() => void run('evolve')}
            type='button'
          >
            <span aria-hidden>↗</span> Эволюция
          </button>
        </Tip>
        <Tip label='Открыть ожидающие предложения Библиотекаря — /atlas pending'>
          <button className='atlas-dock-btn' onClick={onOpenAudit} type='button'>
            <span aria-hidden>◈</span> Предложения
            {pending > 0 && <em className='atlas-dock-badge'>{pending}</em>}
          </button>
        </Tip>
        <Tip label='Показать состояние базы и активных задач Библиотекаря — /atlas status'>
          <button
            className={cn('atlas-dock-btn', showStatus && 'is-active')}
            onClick={() => {
              setShowStatus(value => !value)
              void poll()
            }}
            type='button'
          >
            <span aria-hidden>●</span> Статус
          </button>
        </Tip>
        <span className='atlas-dock-sep' aria-hidden />
        <Tip label='Открыть или свернуть мини-чат с Библиотекарем — ИИ-гид по базе знаний'>
          <button className={cn('atlas-dock-btn is-accent', guideOpen && 'is-active')} onClick={onToggleGuide} type='button'>
            ✦ ИИ-гид
            {guideActive > 0 && (
              <em className='atlas-dock-badge atlas-dock-guide-active' data-slot='atlas-guide-active'>
                ⚙ {guideActive}
              </em>
            )}
          </button>
        </Tip>
        {error && <span className='atlas-dock-error'>{error}</span>}
      </div>
    </div>
  )
}

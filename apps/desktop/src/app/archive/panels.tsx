/**
 * Native Archive panels: collapsible tree, virtual session overlay, memory
 * audit, Librarian LOG viewer, trash and scan status.
 * Aggregation patterns adapted from hermes-memory-wiki (MIT, NousResearch).
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router'

import {
  type ArchiveAudit,
  type ArchiveLogs,
  type ArchiveScanJob,
  type ArchiveSessionDetail,
  type ArchiveSessionsOverlay,
  type ArchiveTrashItem,
  type ArchiveTree,
  type ArchiveTreeCore,
  type ArchiveTreeItem,
  getArchiveAudit,
  getArchiveLogs,
  getArchiveSessionDay,
  getArchiveSessionSubject,
  getArchiveSessionsOverview,
  getArchiveTrash,
  restoreArchiveTrash
} from '@/api/archive'
import type { ArchiveTranslations } from '@/i18n/types_archive'

import { openSessionFromPicker } from '../open-session'

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function splitLogLine(line: string): { time: string; rest: string } {
  const match = /^- (\S+) \| (.*)$/.exec(line)
  if (!match) return { time: '', rest: line }
  return { time: match[1], rest: match[2] }
}

export function ArchiveTreePanel({
  tree,
  copy,
  selectedPath,
  core,
  onOpen,
  onFocusCore
}: {
  tree: ArchiveTree | null
  copy: ArchiveTranslations
  selectedPath: string | null
  core: string
  onOpen: (path: string, core?: string) => void
  onFocusCore: (core: string) => void
}) {
  const renderBranch = (item: ArchiveTreeItem, depth: number): ReactNode => {
    if (item.kind === 'folder') {
      return (
        <details className='archive-tree-folder' key={item.id} open={depth < 2}>
          <summary>
            <span>{item.name}</span>
            <em>{item.notes_count}</em>
          </summary>
          <div className='archive-tree-children'>
            {(item.children || []).map(child => renderBranch(child, depth + 1))}
          </div>
        </details>
      )
    }
    const active = selectedPath === item.path
    return (
      <button
        className={`archive-tree-note ${active ? 'is-active' : ''}`}
        key={item.id}
        onClick={() => onOpen(item.path, item.core)}
        title={item.path}
        type='button'
      >
        <span>{item.title || item.name}</span>
        {item.reviewed && <i className='archive-dot is-reviewed' />}
        {item.auto_generated && <i className='archive-dot is-auto' />}
      </button>
    )
  }

  const renderCore = (node: ArchiveTreeCore, isMain = false) => (
    <section className='archive-tree-core' key={node.slug}>
      <button
        className={`archive-tree-core-head ${core === node.slug ? 'is-active' : ''}`}
        onClick={() => onFocusCore(node.slug)}
        type='button'
      >
        <i className='archive-core-dot' style={{ background: node.color }} />
        <span>{isMain ? copy.allCores : node.name}</span>
        <em>{node.notes_count}</em>
      </button>
      <div className='archive-tree-core-body'>{(node.children || []).map(child => renderBranch(child, 0))}</div>
    </section>
  )

  if (!tree || ((tree.main?.children || []).length === 0 && tree.cores.length === 0)) {
    return <div className='archive-panel-empty'>{copy.emptyTree}</div>
  }

  return (
    <div className='archive-tree' data-slot='archive-tree'>
      {tree.main && renderCore(tree.main, true)}
      {tree.cores.map(node => renderCore(node))}
    </div>
  )
}

export function ArchiveSessionsPanel({
  copy,
  core,
  cwd
}: {
  copy: ArchiveTranslations
  core?: string
  cwd?: string
}) {
  const navigate = useNavigate()
  const [overlay, setOverlay] = useState<ArchiveSessionsOverlay | null>(null)
  const [tab, setTab] = useState<'days' | 'subjects' | 'recent'>('days')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [search, setSearch] = useState('')
  const [dayDetail, setDayDetail] = useState<ArchiveSessionDetail | null>(null)
  const [subjectDetail, setSubjectDetail] = useState<ArchiveSessionDetail | null>(null)

  const load = useCallback(() => {
    setLoading(true)
    setError('')
    getArchiveSessionsOverview({ core: core || undefined, cwd: cwd || undefined })
      .then(setOverlay)
      .catch(err => setError(errText(err)))
      .finally(() => setLoading(false))
  }, [core, cwd])
  useEffect(load, [load])

  const openSession = (id: string) => {
    openSessionFromPicker(id, navigate, 'stack')
  }

  const needle = search.trim().toLowerCase()
  const filteredRecent = useMemo(() => {
    if (!overlay) return []
    if (!needle) return overlay.recent_sessions
    return overlay.recent_sessions.filter(item =>
      `${item.title}\n${item.preview}\n${item.id}`.toLowerCase().includes(needle)
    )
  }, [needle, overlay])

  const openDay = (date: string) => {
    setSubjectDetail(null)
    getArchiveSessionDay(date, { core: core || undefined, cwd: cwd || undefined })
      .then(setDayDetail)
      .catch(err => setError(errText(err)))
  }

  const openSubject = (slug: string) => {
    setDayDetail(null)
    getArchiveSessionSubject(slug, { core: core || undefined, cwd: cwd || undefined })
      .then(setSubjectDetail)
      .catch(err => setError(errText(err)))
  }

  const detailSessions = dayDetail?.sessions || subjectDetail?.sessions || []
  const detailIds = dayDetail?.session_ids || subjectDetail?.session_ids || []

  return (
    <div className='archive-panel archive-sessions-workspace' data-slot='archive-sessions-panel'>
      <div className='archive-panel-note'>{copy.virtualNote}</div>
      <div className='archive-panel-tabs'>
        {(
          [
            ['days', copy.days],
            ['subjects', copy.subjects],
            ['recent', copy.recentSessions]
          ] as const
        ).map(([key, label]) => (
          <button
            className={`archive-tab ${tab === key ? 'is-active' : ''}`}
            key={key}
            onClick={() => {
              setTab(key)
              setDayDetail(null)
              setSubjectDetail(null)
            }}
            type='button'
          >
            {label}
          </button>
        ))}
        <button className='archive-tool-btn' onClick={load} title={copy.refresh} type='button'>
          ↻
        </button>
      </div>
      {error && <div className='archive-error'>{`${copy.errorPrefix}: ${error}`}</div>}
      {loading && !overlay && <div className='archive-panel-empty'>…</div>}

      {tab === 'days' && overlay && (
        <div className='archive-sessions-grid'>
          <div className='archive-list'>
            {overlay.days.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
            {overlay.days.map(day => (
              <button
                className={`archive-session-row ${dayDetail?.date === day.date ? 'is-active' : ''}`}
                key={day.date}
                onClick={() => openDay(day.date)}
                type='button'
              >
                <span>{day.date}</span>
                <em>{day.session_count} · {day.message_count}</em>
                {day.snippets.slice(0, 2).map((snippet, index) => (
                  <p key={index}>{snippet.text}</p>
                ))}
              </button>
            ))}
          </div>
          {dayDetail && (
            <div className='archive-session-detail'>
              <div className='archive-section-label'>{dayDetail.date}</div>
              {detailIds.map(id => {
                const session = detailSessions.find(item => item.id === id)
                return (
                  <button className='archive-btn is-small' key={id} onClick={() => openSession(id)} type='button'>
                    {copy.openSession} · {session?.title || id.slice(0, 8)}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'subjects' && overlay && (
        <div className='archive-sessions-grid'>
          <div className='archive-list'>
            {overlay.subjects.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
            {overlay.subjects.map(subject => (
              <button
                className={`archive-session-row ${subjectDetail?.slug === subject.slug ? 'is-active' : ''}`}
                key={subject.slug}
                onClick={() => openSubject(subject.slug)}
                type='button'
              >
                <span>{subject.name}</span>
                <em>{subject.count}</em>
                {subject.snippet && <p>{subject.snippet}</p>}
              </button>
            ))}
          </div>
          {subjectDetail && (
            <div className='archive-session-detail'>
              <div className='archive-section-label'>{subjectDetail.subject?.name || subjectDetail.slug}</div>
              {detailIds.map(id => {
                const session = detailSessions.find(item => item.id === id)
                return (
                  <button className='archive-btn is-small' key={id} onClick={() => openSession(id)} type='button'>
                    {copy.openSession} · {session?.title || id.slice(0, 8)}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      {tab === 'recent' && overlay && (
        <>
          <input
            aria-label={copy.sessionSearchPlaceholder}
            className='archive-input'
            onChange={event => setSearch(event.target.value)}
            placeholder={copy.sessionSearchPlaceholder}
            value={search}
          />
          <div className='archive-list'>
            {filteredRecent.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
            {filteredRecent.map(session => (
              <button
                className='archive-session-row'
                key={session.id}
                onClick={() => openSession(session.id)}
                type='button'
              >
                <span>{session.title}</span>
                <code>{session.source}</code>
                {session.preview && <p>{session.preview}</p>}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

export function ArchiveAuditPanel({ copy }: { copy: ArchiveTranslations }) {
  const [audit, setAudit] = useState<ArchiveAudit | null>(null)
  const [error, setError] = useState('')
  const load = useCallback(() => {
    setError('')
    getArchiveAudit()
      .then(setAudit)
      .catch(err => setError(errText(err)))
  }, [])
  useEffect(load, [load])

  const entries = (items: string[]) =>
    items.length === 0 ? <div className='archive-muted'>{copy.noEntries}</div> : items.map((item, index) => (
      <div className='archive-memory-entry' key={index}>
        {item}
      </div>
    ))

  return (
    <div className='archive-panel' data-slot='archive-audit-panel'>
      <div className='archive-panel-note'>{copy.memoryAudit}</div>
      <div className='archive-panel-tabs'>
        <button className='archive-tool-btn' onClick={load} title={copy.refresh} type='button'>
          ↻
        </button>
      </div>
      {error && <div className='archive-error'>{`${copy.errorPrefix}: ${error}`}</div>}
      {audit && (
        <>
          {audit.integration && (
            <div className='archive-integration' data-slot='archive-integration'>
              <div className='archive-section-label'>{copy.integrationStatus}</div>
              <div className='archive-integration-grid'>
                <span>{copy.memoryProvider}</span>
                <strong>{audit.integration.memory_provider}</strong>
                <span>{copy.activeCores}</span>
                <strong>{audit.integration.cores_count}</strong>
                <span>{copy.notesTotal}</span>
                <strong>{audit.integration.notes_total}</strong>
                <span>{copy.linksTotal}</span>
                <strong>{audit.integration.links_total}</strong>
              </div>
              {audit.integration.active_cores.length > 0 && (
                <div className='archive-chip-row'>
                  {audit.integration.active_cores.map(item => (
                    <span className='archive-chip' key={item.slug}>
                      {item.slug} · {item.notes}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className='archive-section-label'>
            {copy.memoryNotes} <em>{audit.memory_count}</em>
          </div>
          {entries(audit.memory)}
          <div className='archive-section-label'>
            {copy.userProfile} <em>{audit.user_count}</em>
          </div>
          {entries(audit.user)}
          <div className='archive-section-label'>
            {copy.pending} <em>{audit.pending_count ?? audit.pending.length}</em>
          </div>
          {audit.pending.length === 0 ? (
            <div className='archive-muted'>{copy.noEntries}</div>
          ) : (
            audit.pending.map(item => (
              <div className='archive-memory-entry' key={item.id || item.action}>
                <strong>{item.action || 'memory'}</strong> {item.summary}
              </div>
            ))
          )}
        </>
      )}
    </div>
  )
}

export function ArchiveLibrarianPanel({
  copy,
  core,
  onCoreChange,
  cores
}: {
  copy: ArchiveTranslations
  core: string
  onCoreChange: (core: string) => void
  cores: Array<{ slug: string; name: string }>
}) {
  const [logs, setLogs] = useState<ArchiveLogs | null>(null)
  const [error, setError] = useState('')
  const load = useCallback(() => {
    setError('')
    getArchiveLogs(core || '_core', 100)
      .then(setLogs)
      .catch(err => setError(errText(err)))
  }, [core])
  useEffect(load, [load])
  const lines = useMemo(() => (logs ? [...logs.lines].reverse() : []), [logs])

  return (
    <div className='archive-panel' data-slot='archive-librarian-panel'>
      <div className='archive-panel-tabs'>
        <span className='archive-section-label'>{copy.logSection}</span>
        <select
          aria-label={copy.core}
          className='archive-input archive-core-select'
          onChange={event => onCoreChange(event.target.value)}
          value={core || '_core'}
        >
          <option value='_core'>_core</option>
          {cores.map(item => (
            <option key={item.slug} value={item.slug}>
              {item.name || item.slug}
            </option>
          ))}
        </select>
        <button className='archive-tool-btn' onClick={load} title={copy.refresh} type='button'>
          ↻
        </button>
      </div>
      <div className='archive-stage4-actions'>
        <button className='archive-btn is-small' disabled title={`${copy.stage4Hint} ${copy.librarian}`} type='button'>
          {copy.ingestButton}
        </button>
        <button className='archive-btn is-small' disabled title={`${copy.stage4Hint} ${copy.librarian}`} type='button'>
          {copy.lintButton}
        </button>
      </div>
      <div className='archive-panel-note'>{copy.stage4Hint}</div>
      {error && <div className='archive-error'>{`${copy.errorPrefix}: ${error}`}</div>}
      <div className='archive-log-list'>
        {lines.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
        {lines.map((line, index) => {
          const parsed = splitLogLine(line)
          return (
            <div className='archive-log-line' key={index}>
              {parsed.time && <time>{parsed.time.replace('T', ' ').replace('Z', '')}</time>}
              <span>{parsed.rest}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function ArchiveTrashPanel({
  copy,
  refreshKey,
  onRestored,
  onError
}: {
  copy: ArchiveTranslations
  refreshKey: number
  onRestored: (path: string) => void
  onError: (message: string) => void
}) {
  const [items, setItems] = useState<ArchiveTrashItem[]>([])
  const [loading, setLoading] = useState(false)
  const load = useCallback(() => {
    setLoading(true)
    getArchiveTrash()
      .then(result => setItems(result.items || []))
      .catch(error => onError(`${copy.errorPrefix}: ${errText(error)}`))
      .finally(() => setLoading(false))
  }, [copy.errorPrefix, onError])
  useEffect(load, [load, refreshKey])

  const restore = (id: string) => {
    restoreArchiveTrash(id)
      .then(note => {
        load()
        onRestored(note.path)
      })
      .catch(error => onError(`${copy.errorPrefix}: ${errText(error)}`))
  }

  return (
    <div className='archive-panel' data-slot='archive-trash-panel'>
      <div className='archive-panel-tabs'>
        <span className='archive-section-label'>{copy.trash}</span>
        <button className='archive-tool-btn' onClick={load} title={copy.refresh} type='button'>
          ↻
        </button>
      </div>
      {loading && items.length === 0 && <div className='archive-panel-empty'>…</div>}
      {!loading && items.length === 0 && <div className='archive-panel-empty'>{copy.emptyTrash}</div>}
      <div className='archive-list'>
        {items.map(item => (
          <div className='archive-trash-row' key={item.trash_id}>
            <div>
              <strong>{item.title || item.path}</strong>
              <code>{item.path}</code>
              <time>{item.deleted_at}</time>
            </div>
            <button className='archive-btn is-small' onClick={() => restore(item.trash_id)} type='button'>
              {copy.restore}
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export function ArchiveScanStatus({
  job,
  copy
}: {
  job: ArchiveScanJob | null
  copy: ArchiveTranslations
}) {
  if (!job) return null
  const done = job.status === 'done' || job.status === 'error'
  return (
    <div className={`archive-scan-status ${job.status === 'error' || (job.result && !job.result.ok) ? 'is-error' : ''}`}>
      <span>
        {job.status === 'running' || job.status === 'queued'
          ? copy.scanRunning
          : done && (job.error || (job.result && !job.result.ok))
            ? copy.scanError
            : copy.scanDone}
      </span>
      {job.result && (
        <span>
          {job.result.slug} · {job.result.notes_total} · {job.result.cards_created}+/{job.result.cards_updated}~
          {job.result.hint ? ` · ${job.result.hint}` : ''}
        </span>
      )}
      {job.error && <span>{job.error}</span>}
    </div>
  )
}

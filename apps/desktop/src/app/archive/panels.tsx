/**
 * Native Archive side panels: tree, virtual sessions overlay, persistent
 * memory audit, librarian LOG viewer, trash and scan status.
 * Session-overlay/audit aggregation adapted from hermes-memory-wiki (MIT,
 * NousResearch); implemented natively against Savant's Archive API.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'

import {
  type ArchiveAudit,
  type ArchiveLogs,
  type ArchiveScanJob,
  type ArchiveSessionsOverlay,
  type ArchiveTrashItem,
  type ArchiveTree,
  type ArchiveTreeCore,
  type ArchiveTreeItem,
  getArchiveAudit,
  getArchiveLogs,
  getArchiveSessions,
  getArchiveTrash,
  restoreArchiveTrash
} from '@/api/archive'

import { openSessionFromPicker } from '../open-session'

import type { ArchiveCopy } from './copy'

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
  copy: ArchiveCopy
  selectedPath: string | null
  core: string
  onOpen: (path: string, core?: string) => void
  onFocusCore: (core: string) => void
}) {
  const renderBranch = (item: ArchiveTreeItem, depth: number) => {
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

  if (!tree || (tree.main?.children || []).length === 0 && tree.cores.length === 0) {
    return <div className='archive-panel-empty'>{copy.emptyTree}</div>
  }

  return (
    <div className='archive-tree' data-slot='archive-tree'>
      {tree.main && renderCore(tree.main, true)}
      {tree.cores.map(node => renderCore(node))}
    </div>
  )
}

export function ArchiveSessionsPanel({ copy }: { copy: ArchiveCopy }) {
  const navigate = useNavigate()
  const [overlay, setOverlay] = useState<ArchiveSessionsOverlay | null>(null)
  const [tab, setTab] = useState<'subjects' | 'days' | 'recent'>('subjects')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const load = useCallback(() => {
    setLoading(true)
    setError('')
    getArchiveSessions()
      .then(setOverlay)
      .catch(err => setError(errText(err)))
      .finally(() => setLoading(false))
  }, [])
  useEffect(load, [load])

  const openSession = (id: string) => {
    openSessionFromPicker(id, navigate, 'stack')
  }

  return (
    <div className='archive-panel' data-slot='archive-sessions-panel'>
      <div className='archive-panel-note'>{copy.virtualNote}</div>
      <div className='archive-panel-tabs'>
        {(
          [
            ['subjects', copy.subjects],
            ['days', copy.days],
            ['recent', copy.recentSessions]
          ] as const
        ).map(([key, label]) => (
          <button className={`archive-tab ${tab === key ? 'is-active' : ''}`} key={key} onClick={() => setTab(key)} type='button'>
            {label}
          </button>
        ))}
        <button className='archive-tool-btn' onClick={load} title={copy.refresh} type='button'>
          ↻
        </button>
      </div>
      {error && <div className='archive-error'>{`${copy.errorPrefix}: ${error}`}</div>}
      {loading && !overlay && <div className='archive-panel-empty'>…</div>}
      {overlay && tab === 'subjects' && (
        <div className='archive-list'>
          {overlay.subjects.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
          {overlay.subjects.map(subject => (
            <details className='archive-subject' key={subject.slug}>
              <summary>
                <span>{subject.name}</span>
                <em>{subject.count}</em>
              </summary>
              {subject.snippet && <p>{subject.snippet}</p>}
              <div className='archive-session-buttons'>
                {subject.sessions.slice(0, 5).map(id => (
                  <button className='archive-btn is-small' key={id} onClick={() => openSession(id)} type='button'>
                    {copy.openSession} · {id.slice(0, 8)}
                  </button>
                ))}
              </div>
            </details>
          ))}
        </div>
      )}
      {overlay && tab === 'days' && (
        <div className='archive-list'>
          {overlay.days.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
          {overlay.days.map(day => (
            <details className='archive-subject' key={day.date}>
              <summary>
                <span>{day.date}</span>
                <em>
                  {day.session_count} · {day.message_count}
                </em>
              </summary>
              {day.snippets.slice(0, 4).map((snippet, index) => (
                <button className='archive-snippet' key={index} onClick={() => openSession(snippet.session_id)} type='button'>
                  <span>{snippet.title}</span>
                  <p>{snippet.text}</p>
                </button>
              ))}
            </details>
          ))}
        </div>
      )}
      {overlay && tab === 'recent' && (
        <div className='archive-list'>
          {overlay.recent_sessions.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
          {overlay.recent_sessions.map(session => (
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
      )}
    </div>
  )
}

export function ArchiveAuditPanel({ copy }: { copy: ArchiveCopy }) {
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

export function ArchiveLibrarianPanel({ copy, core }: { copy: ArchiveCopy; core: string }) {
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
        <span className='archive-section-label'>
          {copy.logLines} · {core || '_core'}
        </span>
        <button className='archive-tool-btn' onClick={load} title={copy.refresh} type='button'>
          ↻
        </button>
      </div>
      <div className='archive-stage4-actions'>
        {['Ingest', 'File-back', 'Lint'].map(label => (
          <button className='archive-btn is-small' disabled key={label} title={`${copy.stage4Button}: ${copy.stage4Hint}`} type='button'>
            {label} · {copy.stage4Button}
          </button>
        ))}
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
  copy: ArchiveCopy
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
  }, [copy, onError])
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

export function ArchiveScanStatus({ job, copy }: { job: ArchiveScanJob | null; copy: ArchiveCopy }) {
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

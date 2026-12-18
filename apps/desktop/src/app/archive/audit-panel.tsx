/**
 * Audit & Librarian tab: project scan (POST scan + GET scan/status, with the
 * force flag and ARCHITECTURE.md freshness), the append-only LOG.md journal
 * filtered by core, the Stage-4 librarian buttons (disabled, tooltip-only)
 * and the read-only Persistent Memory audit of MEMORY.md / USER.md / pending.
 *
 * The memory-audit shape adapts hermes-memory-wiki (MIT, NousResearch),
 * implemented natively against Savant's Archive API.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import {
  type ArchiveAudit,
  type ArchiveCoreMeta,
  type ArchiveLogs,
  type ArchiveScanJob,
  getArchiveAudit,
  getArchiveLogs,
  getArchiveScanStatus,
  postArchiveScan
} from './api'

interface ArchiveAuditPanelProps {
  cores: ArchiveCoreMeta[]
  /** Refresh the graph/tree after a finished scan. */
  onScanned?: () => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `- <ISO> | <action>` LOG.md lines, newest first. */
function splitLogLine(line: string): { time: string; rest: string } {
  const match = /^- (\S+) \| (.*)$/.exec(line)
  if (!match) {
    return { time: '', rest: line }
  }
  return { time: match[1]!, rest: match[2]! }
}

export function ArchiveAuditPanel({ cores, onScanned }: ArchiveAuditPanelProps) {
  const { locale, t } = useI18n()
  const copy = t.archive

  // ── Scan ──────────────────────────────────────────────────────────────────
  const [rootPath, setRootPath] = useState('')
  const [slug, setSlug] = useState('')
  const [force, setForce] = useState(false)
  const [scanBusy, setScanBusy] = useState(false)
  const [job, setJob] = useState<ArchiveScanJob | null>(null)
  const [scanError, setScanError] = useState('')

  const startScan = async () => {
    if (scanBusy) {
      return
    }
    setScanBusy(true)
    setScanError('')
    try {
      const started = await postArchiveScan({ root_path: rootPath.trim() || undefined, slug: slug.trim() || undefined, force })
      setJob(started)
    } catch (reason) {
      setScanError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setScanBusy(false)
    }
  }

  // Poll the job until it settles; one interval, cleared in the same effect.
  useEffect(() => {
    if (!job || (job.status !== 'running' && job.status !== 'queued')) {
      return
    }
    const jobId = job.job_id
    const timer = window.setInterval(() => {
      getArchiveScanStatus(jobId)
        .then(status => {
          setJob(status)
          if (status.status === 'done' && status.result?.ok) {
            onScanned?.()
          }
        })
        .catch(reason => {
          setScanError(`${copy.errorPrefix}: ${errorText(reason)}`)
          setJob(current => (current ? { ...current, status: 'error' } : current))
        })
    }, 700)
    return () => window.clearInterval(timer)
  }, [job, onScanned, copy.errorPrefix])

  // ── LOG.md ────────────────────────────────────────────────────────────────
  const [logCore, setLogCore] = useState('_core')
  const [logQuery, setLogQuery] = useState('')
  const [logs, setLogs] = useState<ArchiveLogs | null>(null)
  const [logError, setLogError] = useState('')

  const loadLogs = useCallback(() => {
    setLogError('')
    getArchiveLogs(logCore, 300)
      .then(result => setLogs(result))
      .catch(reason => setLogError(`${copy.errorPrefix}: ${errorText(reason)}`))
  }, [logCore, copy.errorPrefix])

  useEffect(() => {
    loadLogs()
  }, [loadLogs])

  const logLines = useMemo(() => {
    const lines = logs ? [...logs.lines].reverse() : []
    const needle = logQuery.trim().toLowerCase()
    return needle ? lines.filter(line => line.toLowerCase().includes(needle)) : lines
  }, [logs, logQuery])

  // ── Memory audit (read-only) ──────────────────────────────────────────────
  const [audit, setAudit] = useState<ArchiveAudit | null>(null)
  const [auditError, setAuditError] = useState('')

  const loadAudit = useCallback(() => {
    setAuditError('')
    getArchiveAudit()
      .then(result => setAudit(result))
      .catch(reason => setAuditError(`${copy.errorPrefix}: ${errorText(reason)}`))
  }, [copy.errorPrefix])

  useEffect(() => {
    loadAudit()
  }, [loadAudit])

  const freshnessLabel = (status?: string) => {
    if (status === 'up to date') {
      return copy.archUpToDate
    }
    if (status === 'stale') {
      return copy.archStale
    }
    return copy.archMissing
  }

  const scanning = job?.status === 'running' || job?.status === 'queued'

  return (
    <div className='archive-panel' data-slot='archive-audit-panel'>
      {/* ── Project scan ── */}
      <section className='archive-block'>
        <h3>{copy.scanSection}</h3>
        <div className='archive-scan-row'>
          <input
            aria-label={copy.scanPathPlaceholder}
            className='archive-input'
            onChange={event => setRootPath(event.target.value)}
            placeholder={copy.scanPathPlaceholder}
            value={rootPath}
          />
          <input
            aria-label={copy.slug}
            className='archive-input is-narrow'
            onChange={event => setSlug(event.target.value)}
            placeholder={copy.slug}
            value={slug}
          />
          <label className='archive-check'>
            <input checked={force} onChange={event => setForce(event.target.checked)} type='checkbox' />
            {copy.force}
          </label>
          <button
            className='archive-btn is-primary'
            disabled={scanBusy || scanning}
            onClick={() => void startScan()}
            type='button'
          >
            {scanning ? copy.scanRunning : copy.scanStart}
          </button>
        </div>
        {scanError && (
          <div className='archive-error' role='alert'>
            {scanError}
          </div>
        )}
        {job && !scanning && (
          <div
            className={cn('archive-status', job.status === 'error' || (job.result && !job.result.ok) ? 'is-error' : 'is-ok')}
            role='status'
          >
            <span>
              {job.status === 'error' || (job.result && !job.result.ok)
                ? `${copy.scanError}${job.error || job.result?.error ? `: ${job.error || job.result?.error}` : ''}`
                : copy.scanDone}
            </span>
            {job.result?.slug && (
              <span>
                {job.result.slug} · {copy.notesTotal} {job.result.notes_total ?? 0}
              </span>
            )}
          </div>
        )}

        <h4>{copy.scanFreshness}</h4>
        {cores.length === 0 ? (
          <div className='archive-muted'>{copy.noEntries}</div>
        ) : (
          <ul className='archive-freshness'>
            {cores
              .filter(core => !core.is_main)
              .map(core => (
                <li key={core.slug}>
                  <span className='archive-core-dot' style={{ background: core.color }} />
                  <span>{core.name}</span>
                  <em className={cn(`is-${String(core.architecture_status || 'missing').replace(/\s+/g, '-')}`)}>
                    {freshnessLabel(core.architecture_status)}
                  </em>
                </li>
              ))}
          </ul>
        )}
      </section>

      {/* ── Librarian (Stage 4) ── */}
      <section className='archive-block'>
        <h3>{copy.librarian}</h3>
        <div className='archive-stage4'>
          <Tip label={copy.stage4Hint} side='top'>
            <button className='archive-btn' disabled type='button'>
              {copy.ingestButton}
            </button>
          </Tip>
          <Tip label={copy.stage4Hint} side='top'>
            <button className='archive-btn' disabled type='button'>
              {copy.lintButton}
            </button>
          </Tip>
          <span className='archive-badge'>{copy.stage4Button}</span>
        </div>
      </section>

      {/* ── Operation log ── */}
      <section className='archive-block'>
        <h3>{copy.logSection}</h3>
        <div className='archive-scan-row'>
          <select aria-label={copy.cores} className='archive-input is-narrow' onChange={event => setLogCore(event.target.value)} value={logCore}>
            <option value='_core'>_core</option>
            {cores
              .filter(core => !core.is_main)
              .map(core => (
                <option key={core.slug} value={core.slug}>
                  {core.name}
                </option>
              ))}
          </select>
          <input
            aria-label={copy.filterLabel}
            className='archive-input'
            onChange={event => setLogQuery(event.target.value)}
            placeholder={copy.logFilterPlaceholder}
            type='search'
            value={logQuery}
          />
          <Tip label={copy.refresh} side='top'>
            <button aria-label={copy.refresh} className='archive-icon-btn' onClick={loadLogs} type='button'>
              ↻
            </button>
          </Tip>
        </div>
        {logError && (
          <div className='archive-error' role='alert'>
            {logError}
          </div>
        )}
        <div className='archive-log'>
          {logLines.length === 0 ? (
            <div className='archive-muted'>{copy.noEntries}</div>
          ) : (
            logLines.map((line, index) => {
              const parsed = splitLogLine(line)
              return (
                <div className='archive-log-line' key={`${index}-${line.slice(0, 12)}`}>
                  {parsed.time && <time>{parsed.time.replace('T', ' ').replace('Z', '')}</time>}
                  <span>{parsed.rest}</span>
                </div>
              )
            })
          )}
        </div>
        {logs && (
          <div className='archive-muted'>
            {copy.logLines} · {logs.path} · {logs.total_lines}
          </div>
        )}
      </section>

      {/* ── Memory audit (read-only) ── */}
      <section className='archive-block'>
        <h3>{copy.auditSection}</h3>
        <p className='archive-muted'>{copy.memoryAudit}</p>
        {auditError && (
          <div className='archive-error' role='alert'>
            {auditError}
          </div>
        )}
        {!audit && !auditError && <div className='archive-panel-empty'>{copy.loading}</div>}
        {audit && (
          <>
            {audit.integration && (
              <div className='archive-integration' data-slot='archive-integration'>
                <h4>{copy.integrationStatus}</h4>
                <p className='archive-muted'>
                  {copy.memoryProvider}: <strong>{audit.integration.memory_provider}</strong> ·{' '}
                  {copy.activeCores}: <strong>{audit.integration.cores_count}</strong> ·{' '}
                  {copy.notesTotal}: <strong>{audit.integration.notes_total}</strong> ·{' '}
                  {copy.linksTotal}: <strong>{audit.integration.links_total}</strong>
                </p>
              </div>
            )}
            <div className='archive-audit-grid'>
            <div>
              <h4>
                {copy.memoryNotes} <em>{audit.memory_count}</em>
              </h4>
              {audit.memory.length === 0 ? (
                <div className='archive-muted'>{copy.noEntries}</div>
              ) : (
                audit.memory.map((entry, index) => (
                  <p className='archive-memory-entry' key={`memory-${index}`}>
                    {entry}
                  </p>
                ))
              )}
            </div>
            <div>
              <h4>
                {copy.userProfile} <em>{audit.user_count}</em>
              </h4>
              {audit.user.length === 0 ? (
                <div className='archive-muted'>{copy.noEntries}</div>
              ) : (
                audit.user.map((entry, index) => (
                  <p className='archive-memory-entry' key={`user-${index}`}>
                    {entry}
                  </p>
                ))
              )}
            </div>
            <div>
              <h4>
                {copy.pending} <em>{audit.pending_count ?? audit.pending.length}</em>
              </h4>
              {audit.pending.length === 0 ? (
                <div className='archive-muted'>{copy.noEntries}</div>
              ) : (
                audit.pending.map((item, index) => (
                  <p className='archive-memory-entry' key={item.id || `pending-${index}`}>
                    <strong>{item.action || 'memory'}</strong>
                    {item.summary}
                    {item.created_at && <time>{new Date(item.created_at).toLocaleString(locale)}</time>}
                  </p>
                ))
              )}
            </div>
            </div>
          </>
        )}
      </section>
    </div>
  )
}

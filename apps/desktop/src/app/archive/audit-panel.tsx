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
  type ArchiveLibrarianJob,
  type ArchiveLibrarianStatus,
  type ArchiveLintIssue,
  type ArchiveLintReport,
  type ArchiveLogs,
  type ArchivePendingProposal,
  type ArchiveScanJob,
  getArchiveAudit,
  getArchiveLogs,
  getArchiveScanStatus,
  getLibrarianPending,
  getLibrarianStatus,
  postArchiveScan,
  postLibrarianEvolve,
  postLibrarianIngest,
  postLibrarianLint,
  postPendingDecision
} from './api'

interface ArchiveAuditPanelProps {
  cores: ArchiveCoreMeta[]
  /** Selected sub-core filter from the graph/header. */
  focusCore?: string
  /** Refresh the graph/tree after a finished scan. */
  onScanned?: () => void
  /** Jump from a lint issue to the note editor. */
  onOpenPath?: (path: string) => void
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

export function ArchiveAuditPanel({ cores, focusCore, onScanned, onOpenPath }: ArchiveAuditPanelProps) {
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

  // ── Librarian jobs/report ─────────────────────────────────────────────────
  const [libStatus, setLibStatus] = useState<ArchiveLibrarianStatus | null>(null)
  const [pending, setPending] = useState<ArchivePendingProposal[]>([])
  const [libError, setLibError] = useState('')
  const [libBusy, setLibBusy] = useState('')
  const [fixIndex, setFixIndex] = useState(false)
  const [useLlm, setUseLlm] = useState(false)

  const loadLibrarian = useCallback(() => {
    return getLibrarianStatus({ core: focusCore || undefined })
      .then(result => {
        setLibStatus(result)
        setLibError('')
      })
      .catch(reason => setLibError(`${copy.errorPrefix}: ${errorText(reason)}`))
  }, [copy.errorPrefix, focusCore])

  const loadPending = useCallback(() => {
    return getLibrarianPending({ core: focusCore || undefined })
      .then(result => setPending(result.proposals || []))
      .catch(reason => setLibError(`${copy.errorPrefix}: ${errorText(reason)}`))
  }, [copy.errorPrefix, focusCore])

  useEffect(() => {
    void loadLibrarian()
    void loadPending()
  }, [loadLibrarian, loadPending])

  const libActive = [...(libStatus?.jobs || [])].some(
    item => item.status === 'queued' || item.status === 'running'
  )
  useEffect(() => {
    if (!libActive) {
      void loadPending()
    }
  }, [libActive, loadPending])
  useEffect(() => {
    if (!libActive) {
      return
    }
    const timer = window.setInterval(() => {
      void loadLibrarian()
    }, 800)
    return () => window.clearInterval(timer)
  }, [libActive, loadLibrarian])

  const ingestTarget = focusCore || cores.find(core => !core.is_main)?.slug
  const triggerIngest = async () => {
    if (libBusy) return
    setLibBusy('ingest')
    setLibError('')
    try {
      const started = await postLibrarianIngest({ core: ingestTarget || undefined, source: 'ui' })
      if (started.ok) {
        await loadLibrarian()
      }
    } catch (reason) {
      setLibError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setLibBusy('')
    }
  }
  const triggerLint = async () => {
    if (libBusy) return
    setLibBusy('lint')
    setLibError('')
    try {
      const started = await postLibrarianLint({
        core: focusCore || undefined,
        all_cores: !focusCore,
        fix_index: fixIndex,
        use_llm: useLlm
      })
      if (started.ok) {
        await loadLibrarian()
      }
    } catch (reason) {
      setLibError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setLibBusy('')
    }
  }

  const triggerEvolve = async () => {
    if (libBusy) return
    setLibBusy('evolve')
    setLibError('')
    try {
      const started = await postLibrarianEvolve({ core: focusCore || undefined, use_llm: useLlm })
      if (started.ok) {
        await loadLibrarian()
      }
    } catch (reason) {
      setLibError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setLibBusy('')
    }
  }

  const decidePending = async (proposalId: string, action: 'approve' | 'reject') => {
    if (libBusy) return
    setLibBusy(`${action}:${proposalId}`)
    setLibError('')
    try {
      await postPendingDecision(proposalId, action)
      await Promise.all([loadPending(), loadLibrarian()])
      onScanned?.()
    } catch (reason) {
      setLibError(`${copy.errorPrefix}: ${errorText(reason)}`)
      await loadPending()
    } finally {
      setLibBusy('')
    }
  }

  const report: ArchiveLintReport | null = libStatus?.last_report || null
  const reportIssues: ArchiveLintIssue[] = useMemo(() => {
    if (!report) return []
    if (Array.isArray(report.issues) && report.issues.length > 0) return report.issues
    if (report.cores) {
      const flat: ArchiveLintIssue[] = []
      for (const [coreSlug, coreReport] of Object.entries(report.cores)) {
        for (const issue of coreReport.issues || []) flat.push({ core: coreSlug, ...issue })
      }
      return flat
    }
    return report.issues || []
  }, [report])

  const issuePath = (issue: ArchiveLintIssue): string | null => {
    const raw = issue.target || issue.path || ''
    if (!raw || raw.includes("'") || raw.includes(' ')) return null
    if (raw.endsWith('.md')) {
      if (raw.startsWith('cores/') || raw.startsWith('_core/')) return raw
      const coreSlug = issue.core || focusCore
      if (coreSlug && raw.includes('/wiki/')) return `cores/${coreSlug}/${raw.replace(/^.*?\/wiki\//, 'wiki/')}`
    }
    return null
  }

  const issueLabel = (kind: string): string => {
    if (kind === 'broken_link') return copy.lintBrokenLinks
    if (kind === 'orphan') return copy.lintOrphans
    if (kind === 'index_desync') return copy.lintIndexDesync
    if (kind === 'duplicate') return copy.lintDuplicates
    if (kind === 'architecture_stale' || kind === 'architecture_missing') return copy.lintStaleArch
    if (kind === 'contradiction') return copy.lintContradictions
    return kind
  }

  const latestJob = [...(libStatus?.jobs || [])].find(item => item.status === 'queued' || item.status === 'running') || libStatus?.last_ingest || libStatus?.last_lint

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

      {/* ── Librarian (background ingest / lint) ── */}
      <section className='archive-block'>
        <h3>{copy.librarian}</h3>
        <div className='archive-stage4'>
          <Tip label={`${copy.ingestButton}: ${copy.stage4Hint}`} side='top'>
            <button
              className='archive-btn is-primary'
              disabled={libBusy === 'ingest'}
              onClick={() => void triggerIngest()}
              type='button'
            >
              {libBusy === 'ingest' ? copy.librarianRunning : copy.ingestButton}
            </button>
          </Tip>
          <Tip label={`${copy.lintButton}: ${copy.stage4Hint}`} side='top'>
            <button
              className='archive-btn'
              disabled={libBusy === 'lint'}
              onClick={() => void triggerLint()}
              type='button'
            >
              {libBusy === 'lint' ? copy.librarianRunning : copy.lintButton}
            </button>
          </Tip>
          <Tip label={copy.evolveHint} side='top'>
            <button
              className='archive-btn'
              disabled={libBusy === 'evolve'}
              onClick={() => void triggerEvolve()}
              type='button'
            >
              {libBusy === 'evolve' ? copy.librarianRunning : copy.evolveButton}
            </button>
          </Tip>
          <label className='archive-check'>
            <input checked={fixIndex} onChange={event => setFixIndex(event.target.checked)} type='checkbox' />
            {copy.lintFixIndex}
          </label>
          <label className='archive-check'>
            <input checked={useLlm} onChange={event => setUseLlm(event.target.checked)} type='checkbox' />
            {copy.lintUseLlm}
          </label>
        </div>
        {libError && (
          <div className='archive-error' role='alert'>
            {libError}
          </div>
        )}
        {latestJob && (
          <div className='archive-librarian-status' data-slot='archive-librarian-status'>
            <span className={cn('archive-badge', `is-${latestJob.status}`)}>
              {latestJob.status === 'queued'
                ? copy.librarianQueued
                : latestJob.status === 'running'
                  ? copy.librarianRunning
                  : latestJob.status === 'error'
                    ? copy.librarianFailed
                    : copy.librarianDone}
            </span>
            <span>
              {latestJob.kind}
              {latestJob.core ? ` · ${latestJob.core}` : ''}
              {latestJob.error ? ` · ${latestJob.error}` : ''}
            </span>
          </div>
        )}
        {libStatus && libStatus.active_count > 0 && (
          <div className='archive-muted'>
            {copy.librarianActive}: {libStatus.active_count}
          </div>
        )}
        {libStatus && !latestJob && <div className='archive-muted'>{copy.librarianNoJobs}</div>}
      </section>

      {/* ── Lint report (clickable issue paths) ── */}
      {report && (
        <section className='archive-block' data-slot='archive-lint-report'>
          <h3>
            {copy.lintReport} <em>{report.total_issues ?? reportIssues.length} {copy.lintIssues}</em>
          </h3>
          {reportIssues.length === 0 ? (
            <div className='archive-muted'>{copy.lintClean}</div>
          ) : (
            <ul className='archive-lint-issues'>
              {reportIssues.slice(0, 80).map((issue, index) => {
                const path = issuePath(issue)
                const detail = issue.target || issue.other || issue.reason || issue.message || ''
                const label = `${issueLabel(issue.type)}: ${issue.path || issue.target || ''}`
                return (
                  <li key={`${issue.type}-${issue.path || index}`} className={cn('archive-lint-issue', `is-${issue.type}`)}>
                    {path && onOpenPath ? (
                      <button className='archive-link-btn' onClick={() => onOpenPath(path)} title={copy.openNote} type='button'>
                        {label}
                      </button>
                    ) : (
                      <span>{label}</span>
                    )}
                    {detail && detail !== issue.path && <em> — {String(detail)}</em>}
                  </li>
                )
              })}
            </ul>
          )}
          {report.report_path && <div className='archive-muted'>{report.report_path}</div>}
        </section>
      )}

      {/* ── Pending approval proposals ── */}
      <section className='archive-block' data-slot='archive-pending'>
        <h3>
          {copy.pendingTitle} <em>{pending.length}</em>
        </h3>
        {pending.length === 0 ? (
          <div className='archive-muted'>{copy.pendingEmpty}</div>
        ) : (
          <ul className='archive-pending-list'>
            {pending.map(proposal => (
              <li className='archive-pending-item' key={proposal.id}>
                <div className='archive-pending-head'>
                  <strong>{proposal.kind}</strong>
                  <span className='archive-chip'>{proposal.core}</span>
                  <code>{proposal.id}</code>
                </div>
                <div>
                  <span className='archive-muted'>{copy.pendingReason}: </span>
                  {proposal.reason}
                </div>
                <div className='archive-pending-paths'>
                  <span className='archive-muted'>{copy.pendingTargets}: </span>
                  {(proposal.target_paths || []).map(path => (
                    <button
                      className='archive-link-btn'
                      key={path}
                      onClick={() => onOpenPath?.(path)}
                      title={copy.openNote}
                      type='button'
                    >
                      {path}
                    </button>
                  ))}
                </div>
                {proposal.preview_diff && (
                  <pre className='archive-pending-preview'>
                    <span className='archive-muted'>{copy.pendingPreview}: </span>
                    {proposal.preview_diff}
                  </pre>
                )}
                <div className='archive-pending-actions'>
                  <button
                    className='archive-btn is-small is-primary'
                    disabled={libBusy === `approve:${proposal.id}`}
                    onClick={() => void decidePending(proposal.id, 'approve')}
                    type='button'
                  >
                    {copy.pendingApprove}
                  </button>
                  <button
                    className='archive-btn is-small'
                    disabled={libBusy === `reject:${proposal.id}`}
                    onClick={() => void decidePending(proposal.id, 'reject')}
                    type='button'
                  >
                    {copy.pendingReject}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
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

/**
 * Native Archive workspace — local Obsidian-style memory graph, Markdown
 * editor, virtual session overlay, memory audit, librarian LOG viewer/trash
 * and project scan. Native Savant React/TS + CSS tokens.
 *
 * Graph/editor/trash and session-overlay/audit interaction patterns adapt
 * brain-graph (MIT, PIR8-Software/hermes-brain-graph) and hermes-memory-wiki
 * (MIT, NousResearch); implementation and API are native to Savant.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  type ArchiveGraph,
  type ArchiveNote,
  type ArchiveScanJob,
  type ArchiveTree,
  getArchiveGraph,
  getArchiveNote,
  getArchiveScanStatus,
  getArchiveTree,
  startArchiveScan
} from '@/api/archive'
import { useI18n } from '@/i18n'

import { ArchiveNoteEditor, ArchiveNewNoteForm } from './editor'
import { archiveCopy } from './copy'
import { ArchiveGraphView } from './graph'
import {
  ArchiveAuditPanel,
  ArchiveLibrarianPanel,
  ArchiveScanStatus,
  ArchiveSessionsPanel,
  ArchiveTrashPanel,
  ArchiveTreePanel
} from './panels'
import './archive.css'

type RightTab = 'note' | 'new' | 'sessions' | 'memory' | 'librarian' | 'trash'

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ArchiveView() {
  const { locale } = useI18n()
  const copy = useMemo(() => archiveCopy(locale), [locale])
  const [graph, setGraph] = useState<ArchiveGraph | null>(null)
  const [tree, setTree] = useState<ArchiveTree | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [focusCore, setFocusCore] = useState('')
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [tab, setTab] = useState<RightTab>('note')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [note, setNote] = useState<ArchiveNote | null>(null)
  const [trashKey, setTrashKey] = useState(0)

  const [scanOpen, setScanOpen] = useState(false)
  const [scanPath, setScanPath] = useState('')
  const [scanSlug, setScanSlug] = useState('')
  const [scanForce, setScanForce] = useState(false)
  const [scanJob, setScanJob] = useState<ArchiveScanJob | null>(null)
  const [scanBusy, setScanBusy] = useState(false)
  const scanTimer = useRef<number | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 220)
    return () => window.clearTimeout(timer)
  }, [query])

  const loadGraph = useCallback(() => {
    const request = focusCore
      ? getArchiveGraph({ scope: 'core', core: focusCore, q: debouncedQuery })
      : getArchiveGraph({ scope: 'all', q: debouncedQuery })
    return request
      .then(result => {
        setGraph(result)
        setError('')
      })
      .catch(err => setError(`${copy.errorPrefix}: ${errText(err)}`))
  }, [copy.errorPrefix, debouncedQuery, focusCore])

  const loadTree = useCallback(() => {
    return getArchiveTree()
      .then(setTree)
      .catch(err => setError(`${copy.errorPrefix}: ${errText(err)}`))
  }, [copy.errorPrefix])

  const refreshAll = useCallback(() => {
    setLoading(true)
    Promise.all([loadGraph(), loadTree()]).finally(() => setLoading(false))
  }, [loadGraph, loadTree])

  useEffect(() => {
    setLoading(true)
    loadGraph().finally(() => setLoading(false))
  }, [loadGraph])

  useEffect(() => {
    loadTree()
  }, [loadTree])

  useEffect(() => {
    if (!selectedPath) {
      setNote(null)
      return
    }
    getArchiveNote(selectedPath)
      .then(result => setNote(result))
      .catch(err => {
        setError(`${copy.errorPrefix}: ${errText(err)}`)
        setSelectedPath(null)
        setNote(null)
      })
  }, [copy.errorPrefix, selectedPath, trashKey])

  useEffect(() => {
    if (!scanJob || (scanJob.status !== 'running' && scanJob.status !== 'queued')) return
    const jobId = scanJob.job_id
    scanTimer.current = window.setInterval(() => {
      getArchiveScanStatus(jobId)
        .then(status => {
          setScanJob(status)
          if (status.status === 'done' || status.status === 'error') {
            if (scanTimer.current) window.clearInterval(scanTimer.current)
            scanTimer.current = null
            if (status.status === 'done' && status.result?.ok) {
              refreshAll()
            } else if (status.status === 'error' || status.result?.error) {
              setError(`${copy.errorPrefix}: ${status.error || status.result?.error || copy.scanError}`)
            }
          }
        })
        .catch(err => {
          if (scanTimer.current) window.clearInterval(scanTimer.current)
          scanTimer.current = null
          setScanJob(prev => (prev ? { ...prev, status: 'error', error: errText(err) } : prev))
        })
    }, 650)
    return () => {
      if (scanTimer.current) window.clearInterval(scanTimer.current)
      scanTimer.current = null
    }
  }, [copy.errorPrefix, copy.scanError, refreshAll, scanJob])

  useEffect(() => () => {
    if (scanTimer.current) window.clearInterval(scanTimer.current)
  }, [])

  const openPath = (path: string) => {
    if (!path) {
      setSelectedPath(null)
      setNote(null)
      if (tab === 'note') setTab('note')
      return
    }
    setSelectedPath(path)
    setTab('note')
  }

  const focusOnCore = (core: string) => {
    setFocusCore(core)
  }

  const activeCoreSlug = graph?.active_core?.slug || tree?.cores[0]?.slug || ''
  const selectedCore = focusCore || activeCoreSlug
  const selectedCoreMeta = graph?.cores.find(item => item.slug === selectedCore)
  const coreOptions = useMemo(() => {
    const items = [{ slug: '', label: copy.allCores }]
    if (graph) {
      items.push(...graph.cores.map(item => ({ slug: item.slug, label: item.name })))
    }
    return items
  }, [copy.allCores, graph])

  const openScan = () => {
    const root = selectedCoreMeta?.root || selectedCoreMeta?.architecture?.replace(/[\\/]ARCHITECTURE\.md$/, '') || ''
    setScanPath(root)
    setScanSlug(focusCore || '')
    setScanForce(false)
    setScanJob(null)
    setScanOpen(true)
  }

  const runScan = () => {
    if (scanBusy) return
    if (!scanPath.trim() && !scanSlug.trim()) {
      setError(`${copy.errorPrefix}: ${copy.scanPathPlaceholder}`)
      return
    }
    setScanBusy(true)
    setError('')
    startArchiveScan({
      root_path: scanPath.trim() || undefined,
      slug: scanSlug.trim() || undefined,
      force: scanForce
    })
      .then(job => setScanJob(job))
      .catch(err => setError(`${copy.errorPrefix}: ${errText(err)}`))
      .finally(() => setScanBusy(false))
  }

  const handleSaved = (saved: ArchiveNote) => {
    setNote(saved)
    if (saved.path && saved.path !== selectedPath) setSelectedPath(saved.path)
    loadGraph()
    loadTree()
  }

  const handleRestored = (path: string) => {
    setTrashKey(value => value + 1)
    loadGraph()
    loadTree()
    if (path) openPath(path)
  }

  return (
    <section className='archive-page' data-slot='archive-view'>
      <header className='archive-header'>
        <div className='archive-heading'>
          <h1>{copy.title}</h1>
          <p>{copy.subtitle}</p>
        </div>
        <div className='archive-toolbar'>
          <input
            aria-label={copy.searchPlaceholder}
            className='archive-input archive-search'
            onChange={event => setQuery(event.target.value)}
            placeholder={copy.searchPlaceholder}
            value={query}
          />
          <select
            aria-label={copy.cores}
            className='archive-input archive-core-select'
            onChange={event => setFocusCore(event.target.value)}
            value={focusCore}
          >
            {coreOptions.map(item => (
              <option key={item.slug || 'all'} value={item.slug}>
                {item.label}
              </option>
            ))}
          </select>
          <button className='archive-btn is-primary' data-slot='archive-scan-button' onClick={openScan} type='button'>
            {copy.scan}
          </button>
          <button className='archive-btn' onClick={refreshAll} title={copy.refresh} type='button'>
            ↻
          </button>
        </div>
      </header>

      {scanOpen && (
        <div className='archive-scan-panel'>
          <input
            className='archive-input'
            onChange={event => setScanPath(event.target.value)}
            placeholder={copy.scanPathPlaceholder}
            value={scanPath}
          />
          <input
            className='archive-input archive-slug-input'
            onChange={event => setScanSlug(event.target.value)}
            placeholder={copy.slug}
            value={scanSlug}
          />
          <label className='archive-check'>
            <input checked={scanForce} onChange={event => setScanForce(event.target.checked)} type='checkbox' />
            {copy.force}
          </label>
          <button className='archive-btn is-primary' disabled={scanBusy} onClick={runScan} type='button'>
            {copy.scanStart}
          </button>
          <button className='archive-btn' onClick={() => setScanOpen(false)} type='button'>
            {copy.scanCancel}
          </button>
          <ArchiveScanStatus copy={copy} job={scanJob} />
        </div>
      )}

      {error && (
        <div className='archive-error archive-banner' role='alert'>
          {error}
        </div>
      )}

      <div className='archive-layout'>
        <aside className='archive-side archive-side-left'>
          <div className='archive-side-head'>
            <span>{copy.tree}</span>
            <span className='archive-muted'>{tree?.archive_root || ''}</span>
          </div>
          <ArchiveTreePanel
            copy={copy}
            core={focusCore}
            onFocusCore={focusCoreValue => focusOnCore(focusCoreValue === '_core' ? '' : focusCoreValue)}
            onOpen={(path, core) => {
              if (core) focusOnCore(core === '_core' ? '' : core)
              openPath(path)
            }}
            selectedPath={selectedPath}
            tree={tree}
          />
        </aside>

        <main className='archive-main'>
          {loading && !graph ? (
            <div className='archive-panel-empty'>…</div>
          ) : graph ? (
            <ArchiveGraphView
              copy={copy}
              focusCore={focusCore}
              graph={graph}
              onFocusCore={core => focusOnCore(core)}
              onSelect={(path, core) => {
                if (core) focusOnCore(core)
                openPath(path)
              }}
              selectedId={selectedPath}
            />
          ) : null}
        </main>

        <aside className='archive-side archive-side-right'>
          <div className='archive-panel-tabs archive-right-tabs'>
            <button
              className={`archive-tab ${tab === 'note' ? 'is-active' : ''}`}
              onClick={() => setTab('note')}
              type='button'
            >
              {copy.note}
            </button>
            <button
              className={`archive-tab ${tab === 'new' ? 'is-active' : ''}`}
              onClick={() => setTab('new')}
              type='button'
            >
              + {copy.newNote}
            </button>
            <button
              className={`archive-tab ${tab === 'sessions' ? 'is-active' : ''}`}
              onClick={() => setTab('sessions')}
              type='button'
            >
              {copy.sessions}
            </button>
            <button
              className={`archive-tab ${tab === 'memory' ? 'is-active' : ''}`}
              onClick={() => setTab('memory')}
              type='button'
            >
              {copy.memory}
            </button>
            <button
              className={`archive-tab ${tab === 'librarian' ? 'is-active' : ''}`}
              onClick={() => setTab('librarian')}
              type='button'
            >
              {copy.librarian}
            </button>
            <button
              className={`archive-tab ${tab === 'trash' ? 'is-active' : ''}`}
              onClick={() => setTab('trash')}
              type='button'
            >
              {copy.trash}
            </button>
          </div>
          <div className='archive-side-body'>
            {tab === 'note' && (
              <ArchiveNoteEditor
                copy={copy}
                note={note}
                onError={message => setError(message)}
                onOpenPath={path => openPath(path)}
                onSaved={handleSaved}
              />
            )}
            {tab === 'new' && (
              <ArchiveNewNoteForm
                copy={copy}
                cores={graph?.cores.map(item => item.slug) || ['_core']}
                defaultCore={selectedCore || '_core'}
                onCancel={() => setTab('note')}
                onCreated={created => {
                  handleSaved(created)
                  setTab('note')
                }}
                onError={message => setError(message)}
              />
            )}
            {tab === 'sessions' && <ArchiveSessionsPanel copy={copy} />}
            {tab === 'memory' && <ArchiveAuditPanel copy={copy} />}
            {tab === 'librarian' && <ArchiveLibrarianPanel copy={copy} core={selectedCore || '_core'} />}
            {tab === 'trash' && (
              <ArchiveTrashPanel
                copy={copy}
                onError={message => setError(message)}
                onRestored={handleRestored}
                refreshKey={trashKey}
              />
            )}
          </div>
        </aside>
      </div>
    </section>
  )
}

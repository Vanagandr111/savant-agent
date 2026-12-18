/**
 * Native Archive workspace — Canvas link graph + Markdown editor, the virtual
 * Sessions & days layer and the Audit & Librarian panel behind three
 * sub-tabs, with a global search and the project-scan action in the header.
 *
 * Graph/editor interaction patterns adapt brain-graph (MIT,
 * PIR8-Software/hermes-brain-graph) and the session overlay / memory audit
 * hermes-memory-wiki (MIT, NousResearch); the implementation and API are
 * native to Savant.
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'

import { PageSearchShell } from '../page-search-shell'

import {
  type ArchiveGraph,
  type ArchiveSearchResult,
  type ArchiveTrashItem,
  type ArchiveTree,
  type ArchiveTreeItem,
  getArchiveGraph,
  getArchiveTrash,
  getArchiveTree,
  postArchiveRestore,
  searchArchiveNotes
} from './api'
import { ArchiveAuditPanel } from './audit-panel'
import { ArchiveGraphCanvas } from './graph-canvas'
import type { GraphFilter } from './graph-model'
import { ArchiveNoteEditor } from './note-editor'
import { ArchiveSessionsPanel } from './sessions-panel'
import './archive.css'

type ArchiveTab = 'graph' | 'sessions' | 'audit'

const SEARCH_DEBOUNCE_MS = 260

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ArchiveView() {
  const { t } = useI18n()
  const copy = t.archive
  const [tab, setTab] = useState<ArchiveTab>('graph')
  const [graph, setGraph] = useState<ArchiveGraph | null>(null)
  const [tree, setTree] = useState<ArchiveTree | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [filter, setFilter] = useState<GraphFilter>({})
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<ArchiveSearchResult['results']>([])
  const [searching, setSearching] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [view, setView] = useState<'graph' | 'split' | 'editor'>('split')
  const [railCollapsed, setRailCollapsed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    Promise.all([
      getArchiveGraph({ scope: 'all' }).catch(reason => {
        if (!cancelled) {
          setError(`${copy.errorPrefix}: ${errorText(reason)}`)
        }
        return null
      }),
      getArchiveTree().catch(() => null)
    ]).then(([nextGraph, nextTree]) => {
      if (cancelled) {
        return
      }
      if (nextGraph) {
        setGraph(nextGraph)
      }
      if (nextTree) {
        setTree(nextTree)
      }
      setLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [copy.errorPrefix, refreshKey])

  // Global search: one debounced query against every note's index.
  useEffect(() => {
    const needle = search.trim()
    if (!needle) {
      setResults([])
      setSearching(false)
      return
    }
    setSearching(true)
    const timer = window.setTimeout(() => {
      searchArchiveNotes(needle, { limit: 12 })
        .then(result => {
          setResults(result.results ?? [])
        })
        .catch(() => setResults([]))
        .finally(() => setSearching(false))
    }, SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [search])

  const openPath = useCallback((path: string) => {
    setSelectedPath(path || null)
    setTab('graph')
  }, [])

  const refresh = useCallback(() => setRefreshKey(value => value + 1), [])

  const tabs = useMemo(
    () => [
      { id: 'graph', label: copy.modeGraph, meta: graph ? graph.nodes.length : null },
      { id: 'sessions', label: copy.modeSessions },
      { id: 'audit', label: copy.modeAudit }
    ],
    [copy.modeAudit, copy.modeGraph, copy.modeSessions, graph]
  )

  const cores = graph?.cores ?? []
  const showSearchResults = Boolean(search.trim())

  return (
    <PageSearchShell
      activeTab={tab}
      className='archive-page'
      onSearchChange={setSearch}
      onTabChange={id => setTab(id as ArchiveTab)}
      pageDescription={copy.subtitle}
      pageTitle={copy.title}
      searchPlaceholder={copy.searchPlaceholder}
      searchTrailingAction={
        <div className='archive-header-actions'>
          <Tip label={copy.refresh} side='top'>
            <Button aria-label={copy.refresh} onClick={refresh} size='icon-compact' variant='ghost'>
              ↻
            </Button>
          </Tip>
          <Tip label={copy.scan} side='top'>
            <Button data-slot='archive-scan-button' onClick={() => setTab('audit')} size='sm' variant='outline'>
              {copy.scan}
            </Button>
          </Tip>
        </div>
      }
      searchValue={search}
      tabs={tabs}
    >
      <div className='archive-body' data-slot='archive-view'>
        {error && (
          <div className='archive-error' role='alert'>
            {error}
          </div>
        )}

        {showSearchResults && (
          <div className='archive-search-results' data-slot='archive-search-results'>
            <div className='archive-search-head'>
              <span>{copy.searchPlaceholder}</span>
              {!searching && <em>{results.length}</em>}
            </div>
            {searching && <div className='archive-panel-empty'>{copy.loading}</div>}
            {!searching && results.length === 0 && <div className='archive-panel-empty'>{copy.noEntries}</div>}
            {!searching &&
              results.map(result => (
                <button className='archive-link-row' key={result.path} onClick={() => openPath(result.path)} type='button'>
                  <span>{result.title || result.path}</span>
                  <code>{result.path}</code>
                  {result.snippet && <p>{result.snippet}</p>}
                </button>
              ))}
          </div>
        )}

        {tab === 'graph' && (
          <>
            <div className='archive-center-bar' data-slot='archive-view-switch'>
              <div className='archive-segmented' role='tablist' aria-label={copy.modeGraph}>
                {(
                  [
                    ['graph', copy.viewGraph],
                    ['split', copy.viewSplit],
                    ['editor', copy.viewEditor]
                  ] as const
                ).map(([key, label]) => (
                  <button
                    aria-pressed={view === key}
                    className={view === key ? 'is-active' : undefined}
                    key={key}
                    onClick={() => setView(key)}
                    role='tab'
                    type='button'
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button className='archive-btn' onClick={() => openPath('')} type='button'>
                + {copy.newNote}
              </button>
              <Tip label={railCollapsed ? copy.expandTree : copy.collapseTree} side='top'>
                <button
                  aria-label={railCollapsed ? copy.expandTree : copy.collapseTree}
                  aria-pressed={railCollapsed}
                  className='archive-btn'
                  onClick={() => setRailCollapsed(value => !value)}
                  type='button'
                >
                  {railCollapsed ? '»' : '«'} {copy.tree}
                </button>
              </Tip>
            </div>
            <div
              className={`archive-graph-grid archive-view-${view} ${railCollapsed ? 'is-rail-collapsed' : ''}`}
            >
              {!railCollapsed && (
                <aside className='archive-tree-rail' data-slot='archive-tree'>
                  <div className='archive-rail-head'>
                    <span>{copy.tree}</span>
                    <em>{tree?.archive_root ?? ''}</em>
                    <Tip label={copy.newNote} side='top'>
                      <button
                        aria-label={copy.newNote}
                        className='archive-btn is-small'
                        onClick={() => openPath('')}
                        type='button'
                      >
                        + {copy.newNote}
                      </button>
                    </Tip>
                  </div>
                  {loading && !tree && <div className='archive-panel-empty'>{copy.loading}</div>}
                  {tree && <ArchiveTree tree={tree} selectedPath={selectedPath} onOpen={openPath} />}
                  <ArchiveTrash onRestore={openPath} />
                </aside>
              )}

              {view !== 'editor' && (
                <div className='archive-canvas-pane'>
                  {loading && !graph ? (
                    <div className='archive-panel-empty'>{copy.loading}</div>
                  ) : graph ? (
                    <ArchiveGraphCanvas
                      cores={graph.cores}
                      edges={graph.edges}
                      filter={filter}
                      nodes={graph.nodes}
                      onFocusCore={core => setFilter(previous => ({ ...previous, core }))}
                      onFilterChange={setFilter}
                      onOpen={node => openPath(node.path)}
                      onReset={() => setFilter({})}
                      selectedId={selectedPath}
                    />
                  ) : null}
                </div>
              )}

              {view !== 'graph' && (
                <section className='archive-editor-pane'>
                  <ArchiveNoteEditor
                    cores={cores}
                    onFocusCore={core => setFilter(previous => ({ ...previous, core }))}
                    onNoteChanged={refresh}
                    onOpenPath={openPath}
                    path={selectedPath}
                  />
                </section>
              )}
            </div>
          </>
        )}

        {tab === 'sessions' && <ArchiveSessionsPanel core={filter.core} />}

        {tab === 'audit' && (
          <ArchiveAuditPanel cores={cores} focusCore={filter.core} onOpenPath={openPath} onScanned={refresh} />
        )}
      </div>
    </PageSearchShell>
  )
}

/** Vault file tree: folders collapse, notes open in the editor. */
function ArchiveTree({
  tree,
  selectedPath,
  onOpen
}: {
  tree: ArchiveTree
  selectedPath: string | null
  onOpen: (path: string) => void
}) {
  const { t } = useI18n()
  const copy = t.archive

  const branch = (item: ArchiveTreeItem, depth: number): ReactNode => {
    if (item.kind === 'folder') {
      return (
        <details className='archive-tree-folder' key={item.id} open={depth < 1}>
          <summary>
            <span>{item.name}</span>
            <em>{item.notes_count}</em>
          </summary>
          <div className='archive-tree-children'>{(item.children ?? []).map(child => branch(child, depth + 1))}</div>
        </details>
      )
    }
    return (
      <button
        aria-current={selectedPath === item.path}
        className={selectedPath === item.path ? 'archive-tree-note is-active' : 'archive-tree-note'}
        key={item.id}
        onClick={() => onOpen(item.path)}
        type='button'
      >
        <span>{item.title || item.name}</span>
        {item.reviewed && <i className='archive-dot is-reviewed' aria-hidden />}
        {item.auto_generated && <i className='archive-dot is-auto' aria-hidden />}
      </button>
    )
  }

  const empty = (tree.main?.children ?? []).length === 0 && tree.cores.length === 0
  if (empty) {
    return <div className='archive-panel-empty'>{copy.emptyTree}</div>
  }

  return (
    <div className='archive-tree'>
      <details className='archive-tree-core' open>
        <summary>
          <span className='archive-core-dot' style={{ background: tree.main.color }} />
          <span>{tree.main.name}</span>
          <em>{tree.main.notes_count}</em>
        </summary>
        <div className='archive-tree-children'>{(tree.main.children ?? []).map(child => branch(child, 0))}</div>
      </details>
      {tree.cores.map(core => (
        <details className='archive-tree-core' key={core.slug} open>
          <summary>
            <span className='archive-core-dot' style={{ background: core.color }} />
            <span>{core.name}</span>
            <em>{core.notes_count}</em>
          </summary>
          <div className='archive-tree-children'>{(core.children ?? []).map(child => branch(child, 0))}</div>
        </details>
      ))}
    </div>
  )
}

/** Trash: the vault's `.trash/`, restorable from the graph rail. */
function ArchiveTrash({ onRestore }: { onRestore: (path: string) => void }) {
  const { t } = useI18n()
  const copy = t.archive
  const [items, setItems] = useState<ArchiveTrashItem[] | null>(null)

  const load = useCallback(() => {
    getArchiveTrash()
      .then(result => setItems(result.items ?? []))
      .catch(() => setItems([]))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const restore = (trashId: string) => {
    postArchiveRestore(trashId)
      .then(note => {
        onRestore(note.path)
        load()
      })
      .catch(() => undefined)
  }

  return (
    <details className='archive-trash' data-slot='archive-trash'>
      <summary>
        <span>{copy.trash}</span>
        <em>{items?.length ?? 0}</em>
      </summary>
      {items === null && <div className='archive-panel-empty'>{copy.loading}</div>}
      {items?.length === 0 && <div className='archive-muted'>{copy.emptyTrash}</div>}
      {items?.map(item => (
        <div className='archive-trash-row' key={item.trash_id}>
          <span>{item.title || item.path}</span>
          <button className='archive-btn' onClick={() => restore(item.trash_id)} type='button'>
            {copy.restore}
          </button>
        </div>
      ))}
    </details>
  )
}

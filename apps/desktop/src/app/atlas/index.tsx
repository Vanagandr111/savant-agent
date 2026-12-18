/**
 * Native Atlas workspace — Canvas link graph + Markdown editor, the virtual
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
  type AtlasGraph,
  type AtlasSearchResult,
  type AtlasTrashItem,
  type AtlasTree,
  type AtlasTreeItem,
  getAtlasGraph,
  getAtlasTrash,
  getAtlasTree,
  postAtlasRestore,
  searchAtlasNotes
} from '@/api/atlas'
import { AtlasAuditPanel } from './audit-panel'
import { AtlasGraphCanvas } from './graph-canvas'
import type { GraphFilter } from './graph-model'
import { AtlasNoteEditor } from './note-editor'
import { AtlasSessionsPanel } from './sessions-panel'
import './atlas.css'

type AtlasTab = 'graph' | 'sessions' | 'audit'

const SEARCH_DEBOUNCE_MS = 260

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function AtlasView() {
  const { t } = useI18n()
  const copy = t.atlas
  const [tab, setTab] = useState<AtlasTab>('graph')
  const [graph, setGraph] = useState<AtlasGraph | null>(null)
  const [tree, setTree] = useState<AtlasTree | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [filter, setFilter] = useState<GraphFilter>({})
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<AtlasSearchResult['results']>([])
  const [searching, setSearching] = useState(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [view, setView] = useState<'graph' | 'split' | 'editor'>('split')
  const [railCollapsed, setRailCollapsed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    Promise.all([
      getAtlasGraph({ scope: 'all' }).catch(reason => {
        if (!cancelled) {
          setError(`${copy.errorPrefix}: ${errorText(reason)}`)
        }
        return null
      }),
      getAtlasTree().catch(() => null)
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
      searchAtlasNotes(needle, { limit: 12 })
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
      className='atlas-page'
      onSearchChange={setSearch}
      onTabChange={id => setTab(id as AtlasTab)}
      pageDescription={copy.subtitle}
      pageTitle={copy.title}
      searchPlaceholder={copy.searchPlaceholder}
      searchTrailingAction={
        <div className='atlas-header-actions'>
          <Tip label={copy.refresh} side='top'>
            <Button aria-label={copy.refresh} onClick={refresh} size='icon-compact' variant='ghost'>
              ↻
            </Button>
          </Tip>
          <Tip label={copy.scan} side='top'>
            <Button data-slot='atlas-scan-button' onClick={() => setTab('audit')} size='sm' variant='outline'>
              {copy.scan}
            </Button>
          </Tip>
        </div>
      }
      searchValue={search}
      tabs={tabs}
    >
      <div className='atlas-body' data-slot='atlas-view'>
        {error && (
          <div className='atlas-error' role='alert'>
            {error}
          </div>
        )}

        {showSearchResults && (
          <div className='atlas-search-results' data-slot='atlas-search-results'>
            <div className='atlas-search-head'>
              <span>{copy.searchPlaceholder}</span>
              {!searching && <em>{results.length}</em>}
            </div>
            {searching && <div className='atlas-panel-empty'>{copy.loading}</div>}
            {!searching && results.length === 0 && <div className='atlas-panel-empty'>{copy.noEntries}</div>}
            {!searching &&
              results.map(result => (
                <button className='atlas-link-row' key={result.path} onClick={() => openPath(result.path)} type='button'>
                  <span>{result.title || result.path}</span>
                  <code>{result.path}</code>
                  {result.snippet && <p>{result.snippet}</p>}
                </button>
              ))}
          </div>
        )}

        {tab === 'graph' && (
          <>
            <div className='atlas-center-bar' data-slot='atlas-view-switch'>
              <div className='atlas-segmented' role='tablist' aria-label={copy.modeGraph}>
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
              <button className='atlas-btn' onClick={() => openPath('')} type='button'>
                + {copy.newNote}
              </button>
              <Tip label={railCollapsed ? copy.expandTree : copy.collapseTree} side='top'>
                <button
                  aria-label={railCollapsed ? copy.expandTree : copy.collapseTree}
                  aria-pressed={railCollapsed}
                  className='atlas-btn'
                  onClick={() => setRailCollapsed(value => !value)}
                  type='button'
                >
                  {railCollapsed ? '»' : '«'} {copy.tree}
                </button>
              </Tip>
            </div>
            <div
              className={`atlas-graph-grid atlas-view-${view} ${railCollapsed ? 'is-rail-collapsed' : ''}`}
            >
              {!railCollapsed && (
                <aside className='atlas-tree-rail' data-slot='atlas-tree'>
                  <div className='atlas-rail-head'>
                    <span>{copy.tree}</span>
                    <em>{tree?.atlas_root ?? ''}</em>
                    <Tip label={copy.newNote} side='top'>
                      <button
                        aria-label={copy.newNote}
                        className='atlas-btn is-small'
                        onClick={() => openPath('')}
                        type='button'
                      >
                        + {copy.newNote}
                      </button>
                    </Tip>
                  </div>
                  {loading && !tree && <div className='atlas-panel-empty'>{copy.loading}</div>}
                  {tree && <AtlasTree tree={tree} selectedPath={selectedPath} onOpen={openPath} />}
                  <AtlasTrash onRestore={openPath} />
                </aside>
              )}

              {view !== 'editor' && (
                <div className='atlas-canvas-pane'>
                  {loading && !graph ? (
                    <div className='atlas-panel-empty'>{copy.loading}</div>
                  ) : graph ? (
                    <AtlasGraphCanvas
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
                <section className='atlas-editor-pane'>
                  <AtlasNoteEditor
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

        {tab === 'sessions' && <AtlasSessionsPanel core={filter.core} />}

        {tab === 'audit' && (
          <AtlasAuditPanel cores={cores} focusCore={filter.core} onOpenPath={openPath} onScanned={refresh} />
        )}
      </div>
    </PageSearchShell>
  )
}

/** Vault file tree: folders collapse, notes open in the editor. */
function AtlasTree({
  tree,
  selectedPath,
  onOpen
}: {
  tree: AtlasTree
  selectedPath: string | null
  onOpen: (path: string) => void
}) {
  const { t } = useI18n()
  const copy = t.atlas

  const branch = (item: AtlasTreeItem, depth: number): ReactNode => {
    if (item.kind === 'folder') {
      return (
        <details className='atlas-tree-folder' key={item.id} open={depth < 1}>
          <summary>
            <span>{item.name}</span>
            <em>{item.notes_count}</em>
          </summary>
          <div className='atlas-tree-children'>{(item.children ?? []).map(child => branch(child, depth + 1))}</div>
        </details>
      )
    }
    return (
      <button
        aria-current={selectedPath === item.path}
        className={selectedPath === item.path ? 'atlas-tree-note is-active' : 'atlas-tree-note'}
        key={item.id}
        onClick={() => onOpen(item.path)}
        type='button'
      >
        <span>{item.title || item.name}</span>
        {item.reviewed && <i className='atlas-dot is-reviewed' aria-hidden />}
        {item.auto_generated && <i className='atlas-dot is-auto' aria-hidden />}
      </button>
    )
  }

  const empty = (tree.main?.children ?? []).length === 0 && tree.cores.length === 0
  if (empty) {
    return <div className='atlas-panel-empty'>{copy.emptyTree}</div>
  }

  return (
    <div className='atlas-tree'>
      <details className='atlas-tree-core' open>
        <summary>
          <span className='atlas-core-dot' style={{ background: tree.main.color }} />
          <span>{tree.main.name}</span>
          <em>{tree.main.notes_count}</em>
        </summary>
        <div className='atlas-tree-children'>{(tree.main.children ?? []).map(child => branch(child, 0))}</div>
      </details>
      {tree.cores.map(core => (
        <details className='atlas-tree-core' key={core.slug} open>
          <summary>
            <span className='atlas-core-dot' style={{ background: core.color }} />
            <span>{core.name}</span>
            <em>{core.notes_count}</em>
          </summary>
          <div className='atlas-tree-children'>{(core.children ?? []).map(child => branch(child, 0))}</div>
        </details>
      ))}
    </div>
  )
}

/** Trash: the vault's `.trash/`, restorable from the graph rail. */
function AtlasTrash({ onRestore }: { onRestore: (path: string) => void }) {
  const { t } = useI18n()
  const copy = t.atlas
  const [items, setItems] = useState<AtlasTrashItem[] | null>(null)

  const load = useCallback(() => {
    getAtlasTrash()
      .then(result => setItems(result.items ?? []))
      .catch(() => setItems([]))
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const restore = (trashId: string) => {
    postAtlasRestore(trashId)
      .then(note => {
        onRestore(note.path)
        load()
      })
      .catch(() => undefined)
  }

  return (
    <details className='atlas-trash' data-slot='atlas-trash'>
      <summary>
        <span>{copy.trash}</span>
        <em>{items?.length ?? 0}</em>
      </summary>
      {items === null && <div className='atlas-panel-empty'>{copy.loading}</div>}
      {items?.length === 0 && <div className='atlas-muted'>{copy.emptyTrash}</div>}
      {items?.map(item => (
        <div className='atlas-trash-row' key={item.trash_id}>
          <span>{item.title || item.path}</span>
          <button className='atlas-btn' onClick={() => restore(item.trash_id)} type='button'>
            {copy.restore}
          </button>
        </div>
      ))}
    </details>
  )
}

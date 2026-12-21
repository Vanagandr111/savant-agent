/**
 * Native Atlas workspace — edge-to-edge Obsidian-style IDE shell:
 * explorer • central tabbed workspace (graph / note sheet / secondary views)
 * • collapsible link inspector. Business logic lives in the existing API,
 * graph-model and note controller; this module owns layout and navigation.
 */

import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { markAtlasSeen } from '@/store/atlas-unseen'

import {
  type AtlasCoreMeta,
  type AtlasGraph,
  type AtlasGuideFocus,
  type AtlasNote,
  type AtlasScanJob,
  type AtlasTree,
  type AtlasTreeItem,
  type AtlasTrashItem,
  getAtlasGraph,
  getAtlasNote,
  getAtlasScanStatus,
  getAtlasSessionsOverview,
  getAtlasTrash,
  getAtlasTree,
  getAtlasUnseen,
  getLibrarianPending,
  postAtlasRestore,
  postAtlasScan
} from '@/api/atlas'
import { AtlasAuditPanel } from './audit-panel'
import { AtlasDock } from './atlas-dock'
import { AtlasGuideChat } from './atlas-guide-chat'
import { backlinkDisplayTitle, noteDisplayTitle, outlinkDisplayTitle, outlineHeadings } from './atlas-labels'
import { buildWikiTitleMap } from './wiki-links'
import { AtlasGraphViewport } from './AtlasGraphViewport'
import { AtlasIcon, type AtlasIconName } from './icons'
import { NoteTranslationToggle } from './note-translation-toggle'
import { splitContent } from './note-markdown'
import { AtlasNewNoteForm, AtlasNoteEditor } from './note-sheet'
import { AtlasSessionsPanel } from './sessions-panel'
import { useAtlasNoteEditor } from './use-note-editor'
import { useNoteTranslation } from './use-note-translation'
import './atlas.css'
import './atlas-obsidian.css'

type SecondaryTab = 'sessions' | 'audit' | 'trash' | 'new'
type TabId = string

const SPECIAL_TABS = new Set<TabId>(['graph', 'sessions', 'audit', 'trash', 'new'])
const MIN_EXPLORER = 180
const MAX_EXPLORER = 360

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isNoteTab(id: TabId): boolean {
  return !SPECIAL_TABS.has(id)
}

function noteLabel(path: string): string {
  const base = path.split('/').pop() || path
  return base.replace(/\.md$/i, '')
}

function filterTreeItem(item: AtlasTreeItem, needle: string): AtlasTreeItem | null {
  if (!needle) {
    return item
  }
  const match = `${item.name} ${item.title ?? ''} ${item.path}`.toLowerCase().includes(needle)
  if (item.kind === 'folder') {
    const children = (item.children ?? [])
      .map(child => filterTreeItem(child, needle))
      .filter((child): child is AtlasTreeItem => Boolean(child))
    if (!match && children.length === 0) {
      return null
    }
    return { ...item, children: match ? item.children : children }
  }
  return match ? item : null
}

function AtlasExplorerTree({
  tree,
  cores,
  query,
  foldersOpen,
  selectedPath,
  onOpen
}: {
  tree: AtlasTree | null
  cores: AtlasCoreMeta[]
  query: string
  foldersOpen: boolean
  selectedPath: string | null
  onOpen: (path: string) => void
}) {
  const { t } = useI18n()
  const copy = t.atlas
  const needle = query.trim().toLowerCase()

  const roots = useMemo(() => {
    if (!tree) {
      return []
    }
    return [tree.main, ...tree.cores]
      .map(item => filterTreeItem(item, needle))
      .filter((item): item is AtlasTreeItem => Boolean(item))
  }, [tree, needle])

  const colorOf = (item: AtlasTreeItem) => {
    const slug = item.core || (item.path.startsWith('cores/') ? item.path.split('/')[1] : '_core')
    return cores.find(core => core.slug === slug)?.color || 'var(--ui-accent)'
  }

  const folder = (item: AtlasTreeItem, children: AtlasTreeItem[]) => (
    <details className='atlas-tree-folder' key={item.id} open={foldersOpen}>
      <summary className='atlas-tree-summary'>
        <AtlasIcon name='chevron' size={12} />
        <i className='atlas-core-dot' style={{ background: colorOf(item) }} />
        <span className='atlas-tree-name'>{item.name}</span>
        <em>{item.notes_count}</em>
      </summary>
      <div className='atlas-tree-children'>{children.map(child => branch(child))}</div>
    </details>
  )

  const branch = (item: AtlasTreeItem): ReactNode => {
    if (item.kind === 'folder') {
      return folder(item, item.children ?? [])
    }
    return (
      <button
        className={cn('atlas-tree-note', selectedPath === item.path && 'is-active')}
        key={item.id}
        onClick={() => onOpen(item.path)}
        title={item.path}
        type='button'
      >
        <AtlasIcon name='file' size={13} />
        <span>{item.title || item.name}</span>
        {item.reviewed && <i className='atlas-tree-reviewed' aria-label={copy.reviewedOn} />}
      </button>
    )
  }

  return (
    <div className='atlas-tree' data-slot='atlas-explorer-tree'>
      {roots.length === 0 ? (
        <div className='atlas-muted atlas-tree-empty'>{copy.emptyTree}</div>
      ) : (
        roots.map(item => folder(item, item.children ?? []))
      )}
    </div>
  )
}

function AtlasTrashPane({ items, onRestored }: { items: AtlasTrashItem[]; onRestored: () => void }) {
  const { t } = useI18n()
  const copy = t.atlas
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState('')

  const restore = async (item: AtlasTrashItem) => {
    const id = item.trash_id || item.id
    if (!id || busyId) {
      return
    }
    setBusyId(id)
    setError('')
    try {
      await postAtlasRestore(id)
      onRestored()
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className='atlas-trash-view' data-slot='atlas-trash'>
      <div className='atlas-secondary-head'>
        <h2>{copy.trash}</h2>
        <span>{items.length}</span>
      </div>
      {error && (
        <div className='atlas-error' role='alert'>
          {error}
        </div>
      )}
      {items.length === 0 ? (
        <div className='atlas-muted'>{copy.emptyTrash}</div>
      ) : (
        <div className='atlas-trash-list'>
          {items.map(item => (
            <div className='atlas-trash-row' key={item.trash_id || item.id}>
              <div className='atlas-trash-meta'>
                <strong>{item.title || noteLabel(item.path)}</strong>
                <code>{item.path}</code>
                {item.deleted_at && <span>{item.deleted_at}</span>}
              </div>
              <button
                className='atlas-hud-btn'
                disabled={busyId === (item.trash_id || item.id)}
                onClick={() => void restore(item)}
                type='button'
              >
                <AtlasIcon name='restore' size={14} />
                <span>{copy.restore}</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export function AtlasView() {
  const { t } = useI18n()
  const copy = t.atlas
  const [graph, setGraph] = useState<AtlasGraph | null>(null)
  const [tree, setTree] = useState<AtlasTree | null>(null)
  const [trash, setTrash] = useState<AtlasTrashItem[]>([])
  const [pendingCount, setPendingCount] = useState(0)
  const [sessionsCount, setSessionsCount] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [focusCore, setFocusCore] = useState('')

  const [activeTab, setActiveTab] = useState<TabId>('graph')
  const [noteTabs, setNoteTabs] = useState<string[]>([])
  const [secondaryTabs, setSecondaryTabs] = useState<SecondaryTab[]>([])
  // Graph and note tabs keep their own side-panel state: graph opens as pure cosmos
  // (both collapsed), notes open the tree + link inspector (structure and neighbours in one click).
  const [graphExplorerOpen, setGraphExplorerOpen] = useState(false)
  const [graphInspectorOpen, setGraphInspectorOpen] = useState(false)
  const [noteExplorerOpen, setNoteExplorerOpen] = useState(true)
  const [noteInspectorOpen, setNoteInspectorOpen] = useState(true)
  const [inspectedPath, setInspectedPath] = useState<string | null>(null)
  const [inspectorNote, setInspectorNote] = useState<AtlasNote | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [galaxyFocus, setGalaxyFocus] = useState<{ path: string; nonce: number } | null>(null)
  const [birthPaths, setBirthPaths] = useState<string[]>([])
  const galaxyFocusNonce = useRef(0)

  const noteContext = activeTab !== 'graph' && isNoteTab(activeTab)
  const explorerOpen = noteContext ? noteExplorerOpen : graphExplorerOpen
  const inspectorOpen = noteContext ? noteInspectorOpen : graphInspectorOpen
  const setExplorerOpen = useCallback(
    (open: boolean) => {
      if (noteContext) {
        setNoteExplorerOpen(open)
      } else {
        setGraphExplorerOpen(open)
      }
    },
    [noteContext]
  )
  const setInspectorOpen = useCallback(
    (open: boolean) => {
      if (noteContext) {
        setNoteInspectorOpen(open)
      } else {
        setGraphInspectorOpen(open)
      }
    },
    [noteContext]
  )

  const [explorerWidth, setExplorerWidth] = useState(240)
  const [treeQuery, setTreeQuery] = useState('')
  const [foldersOpen, setFoldersOpen] = useState(true)
  const resizeRef = useRef<{ startX: number; startWidth: number } | null>(null)

  const [scanOpen, setScanOpen] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [guideFocus, setGuideFocus] = useState<AtlasGuideFocus | null>(null)
  const [guideHighlights, setGuideHighlights] = useState<string[]>([])
  const [cleanView, setCleanView] = useState(false)
  const [scanRoot, setScanRoot] = useState('')
  const [scanSlug, setScanSlug] = useState('')
  const [scanForce, setScanForce] = useState(false)
  const [scanJob, setScanJob] = useState<AtlasScanJob | null>(null)
  const [scanBusy, setScanBusy] = useState(false)
  const [scanError, setScanError] = useState('')

  const refresh = useCallback(() => setRefreshKey(value => value + 1), [])
  const cores = graph?.cores ?? []

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    getAtlasGraph({ scope: 'all' })
      .then(result => {
        if (!cancelled) {
          setGraph(result)
          setError('')
        }
      })
      .catch(reason => {
        if (!cancelled) {
          setError(`${copy.errorPrefix}: ${errorText(reason)}`)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    getAtlasTree()
      .then(result => {
        if (!cancelled) {
          setTree(result)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [copy.errorPrefix, refreshKey])

  useEffect(() => {
    let cancelled = false
    getAtlasTrash()
      .then(result => {
        if (!cancelled) {
          setTrash(result.items ?? [])
        }
      })
      .catch(() => undefined)
    getLibrarianPending()
      .then(result => {
        if (!cancelled) {
          setPendingCount(result.count ?? 0)
        }
      })
      .catch(() => undefined)
    getAtlasSessionsOverview({ limit: 1, subject_limit: 1, day_limit: 1 })
      .then(result => {
        if (!cancelled) {
          setSessionsCount(result.session_count ?? 0)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  const closeNotePath = useCallback(
    (path: string) => {
      setNoteTabs(previous => previous.filter(item => item !== path))
      setInspectedPath(previous => (previous === path ? null : previous))
      setActiveTab(previous => {
        if (previous !== path) {
          return previous
        }
        const remaining = noteTabs.filter(item => item !== path)
        return remaining[remaining.length - 1] ?? 'graph'
      })
    },
    [noteTabs]
  )

  const openNoteTab = useCallback((path: string) => {
    if (!path) {
      return
    }
    setNoteTabs(previous => (previous.includes(path) ? previous : [...previous, path]))
    setInspectedPath(path)
    setActiveTab(path)
    setMenuOpen(false)
  }, [])

  const handleOpenPath = useCallback(
    (path: string) => {
      if (!path) {
        if (isNoteTab(activeTab)) {
          closeNotePath(activeTab)
        }
        return
      }
      openNoteTab(path)
    },
    [activeTab, closeNotePath, openNoteTab]
  )

  const handleNoteChanged = useCallback(() => {
    setRefreshKey(value => value + 1)
  }, [])

  const handleNoteClosed = useCallback(
    (path: string) => {
      closeNotePath(path)
      setRefreshKey(value => value + 1)
    },
    [closeNotePath]
  )

  const handleNoteMoved = useCallback((from: string, to: string) => {
    setNoteTabs(previous => previous.map(item => (item === from ? to : item)))
    setInspectedPath(previous => (previous === from ? to : previous))
  }, [])

  const activeNotePath = isNoteTab(activeTab) ? activeTab : null
  const wikiTitles = useMemo(() => buildWikiTitleMap(graph?.nodes ?? []), [graph?.nodes])
  const noteController = useAtlasNoteEditor({
    path: activeNotePath,
    onOpenPath: handleOpenPath,
    onNoteChanged: handleNoteChanged,
    onNoteClosed: handleNoteClosed,
    onNoteMoved: handleNoteMoved
  })
  const noteTranslation = useNoteTranslation(activeNotePath)

  const flyToGalaxy = () => {
    const path = noteController.note?.path
    if (!path) {
      return
    }
    goTab('graph')
    galaxyFocusNonce.current += 1
    setGalaxyFocus({ path, nonce: galaxyFocusNonce.current })
  }

  // Ctrl+E toggles reading / editing for the open note (Obsidian muscle memory).
  useEffect(() => {
    if (!activeNotePath) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) {
        return
      }
      if (event.key.toLowerCase() !== 'e') {
        return
      }
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT')) {
        return
      }
      event.preventDefault()
      noteController.setMode(noteController.mode === 'edit' ? 'preview' : 'edit')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeNotePath, noteController.mode, noteController.setMode])

  useEffect(() => {
    const onAtlasRefresh = () => refresh()
    window.addEventListener('atlas:refresh', onAtlasRefresh)
    return () => window.removeEventListener('atlas:refresh', onAtlasRefresh)
  }, [refresh])

  useEffect(() => {
    let alive = true
    // Read unseen new_paths BEFORE marking the base as seen; the canvas animates them.
    void (async () => {
      try {
        const unseen = await getAtlasUnseen()
        if (alive && Array.isArray(unseen.new_paths) && unseen.new_paths.length > 0) {
          setBirthPaths(unseen.new_paths)
        }
      } catch {
        // best effort — no birth animation when the endpoint is unavailable
      }
      await markAtlasSeen()
      if (alive) {
        window.dispatchEvent(new Event('atlas:seen'))
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  const goTab = (id: TabId) => {
    if (activeNotePath && activeNotePath !== id && noteController.dirty) {
      void noteController.save()
    }
    setActiveTab(id)
    setMenuOpen(false)
  }

  const openSecondary = (tab: SecondaryTab) => {
    setSecondaryTabs(previous => (previous.includes(tab) ? previous : [...previous, tab]))
    goTab(tab)
  }

  const closeTab = (id: TabId) => {
    if (id === 'graph') {
      return
    }
    if (activeNotePath === id && noteController.dirty) {
      void noteController.save()
    }
    setNoteTabs(previous => previous.filter(item => item !== id))
    setSecondaryTabs(previous => previous.filter(item => item !== (id as SecondaryTab)))
    if (activeTab === id) {
      const remaining = noteTabs.filter(item => item !== id)
      setActiveTab(remaining[remaining.length - 1] ?? 'graph')
    }
    if (inspectedPath === id) {
      setInspectedPath(null)
    }
    setMenuOpen(false)
  }

  const openNewNote = () => {
    setSecondaryTabs(previous => (previous.includes('new') ? previous : [...previous, 'new']))
    goTab('new')
  }

  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    resizeRef.current = { startX: event.clientX, startWidth: explorerWidth }
    const onMove = (native: PointerEvent) => {
      const state = resizeRef.current
      if (!state) {
        return
      }
      const next = state.startWidth + (native.clientX - state.startX)
      setExplorerWidth(Math.max(MIN_EXPLORER, Math.min(MAX_EXPLORER, next)))
    }
    const onUp = () => {
      resizeRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const inspectPath = activeNotePath ?? (activeTab === 'graph' ? inspectedPath : null)

  useEffect(() => {
    if (!inspectorOpen || !inspectPath) {
      setInspectorNote(null)
      return
    }
    let cancelled = false
    getAtlasNote(inspectPath)
      .then(result => {
        if (!cancelled) {
          setInspectorNote(result)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInspectorNote(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [inspectorOpen, inspectPath, refreshKey, activeTab, noteController.note?.version])

  useEffect(() => {
    if (!scanJob || (scanJob.status !== 'running' && scanJob.status !== 'queued')) {
      return
    }
    let cancelled = false
    const jobId = scanJob.job_id
    const timer = window.setInterval(() => {
      getAtlasScanStatus(jobId)
        .then(status => {
          if (cancelled) {
            return
          }
          setScanJob(status)
          if (status.status === 'done') {
            refresh()
          }
        })
        .catch(reason => {
          if (!cancelled) {
            setScanError(`${copy.errorPrefix}: ${errorText(reason)}`)
            setScanJob(previous => (previous ? { ...previous, status: 'error' } : previous))
          }
        })
    }, 900)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [scanJob, copy.errorPrefix, refresh])

  const startScan = async () => {
    if (scanBusy) {
      return
    }
    setScanBusy(true)
    setScanError('')
    try {
      const started = await postAtlasScan({
        root_path: scanRoot.trim() || undefined,
        slug: scanSlug.trim() || undefined,
        force: scanForce
      })
      setScanJob(started)
    } catch (reason) {
      setScanError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setScanBusy(false)
    }
  }

  const tabLabel = (id: TabId): string => {
    if (id === 'sessions') {
      return copy.modeSessions
    }
    if (id === 'audit') {
      return copy.modeAudit
    }
    if (id === 'trash') {
      return copy.trash
    }
    if (id === 'new') {
      return copy.newNote
    }
    if (id === 'graph') {
      return copy.graph
    }
    return noteDisplayTitle(graph?.nodes, id)
  }

  const tabIds: TabId[] = ['graph', ...secondaryTabs, ...noteTabs]
  const inspectedNode = inspectPath ? graph?.nodes.find(node => node.path === inspectPath) : undefined
  const preview = inspectorNote ? splitContent(inspectorNote.content).body : ''
  const previewText = preview
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[\[([^\]|]+)(\|([^\]]+))?\]\]/g, '$1')
    .replace(/[#>*`_\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260)
  const degree =
    inspectedNode?.degree ??
    (inspectorNote ? inspectorNote.backlinks.length + inspectorNote.outlinks.length : 0)
  const updatedAt = inspectorNote
    ? String(inspectorNote.frontmatter?.updated ?? inspectorNote.frontmatter?.updated_at ?? '—')
    : '—'
  const showNoteInspector = activeTab !== 'graph' && isNoteTab(activeTab)
  const noteOutline = useMemo(() => {
    if (!showNoteInspector || !inspectorNote) {
      return []
    }
    const headings = outlineHeadings(inspectorNote.content)
    const title = (inspectorNote.title || '').trim().toLowerCase()
    const first = headings[0]
    // The first H1 duplicates the title and is hidden in the preview body; keep the outline in sync.
    if (first && first.level === 1 && title && first.text.trim().toLowerCase() === title) {
      return headings.slice(1)
    }
    return headings
  }, [inspectorNote, showNoteInspector])
  const activeNote = activeNotePath ? noteController.note : null
  const activeNoteCoreName = activeNote
    ? cores.find(core => core.slug === activeNote.core)?.name || activeNote.core
    : ''
  const activeNoteHub = activeNote
    ? (graph?.nodes ?? []).find(node => node.is_core_hub && node.core === activeNote.core && !node.unresolved)
    : undefined
  const jumpToHeading = (index: number) => {
    const scroll = () => {
      const headings = document.querySelectorAll('.atlas-pane-note .atlas-preview :is(h1, h2, h3)')
      const target = headings[index]
      if (target instanceof HTMLElement) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    }
    if (noteController.mode !== 'preview') {
      noteController.setMode('preview')
      window.setTimeout(scroll, 60)
    } else {
      scroll()
    }
  }

  return (
    <div className='atlas-ide' data-slot='atlas-workspace'>
      <div className='atlas-tabbar' data-slot='atlas-tabbar'>
        <div className='atlas-tabs'>
          {!explorerOpen && (
            <Tip label={copy.showExplorer} side='bottom'>
              <button className='atlas-tb-btn' onClick={() => setExplorerOpen(true)} type='button'>
                <AtlasIcon name='panelLeft' />
              </button>
            </Tip>
          )}
          {tabIds.map(id => {
            const active = activeTab === id
            return (
              <div
                aria-selected={active}
                className={cn('atlas-tab', active && 'is-active')}
                key={id}
                onClick={() => goTab(id)}
                onAuxClick={event => {
                  if (event.button === 1) {
                    closeTab(id)
                  }
                }}
                role='tab'
                title={isNoteTab(id) ? id : tabLabel(id)}
              >
                {id === 'graph' && <span className='atlas-tab-star'>✦</span>}
                <span className='atlas-tab-label'>{tabLabel(id)}</span>
                {id !== 'graph' && (
                  <button
                    aria-label={copy.closeTab}
                    className='atlas-tab-close'
                    onClick={event => {
                      event.stopPropagation()
                      closeTab(id)
                    }}
                    type='button'
                  >
                    <AtlasIcon name='x' size={12} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
        {!noteContext && (
          <div className='atlas-tabbar-right'>
            <Tip label={inspectorOpen ? copy.closeInspector : copy.openInspector} side='bottom'>
              <button
                aria-label={inspectorOpen ? copy.closeInspector : copy.openInspector}
                aria-pressed={inspectorOpen}
                className={cn('atlas-tb-btn', inspectorOpen && 'is-active')}
                onClick={() => setInspectorOpen(!inspectorOpen)}
                type='button'
              >
                <AtlasIcon name='panelRight' />
              </button>
            </Tip>
          </div>
        )}
      </div>
      <div className='atlas-ide-body'>
        {explorerOpen && (
          <>
            <aside className='atlas-explorer' data-slot='atlas-explorer' style={{ width: explorerWidth }}>
              <div className='atlas-explorer-head'>
                <Tip label={copy.newNote} side='bottom'>
                  <button className='atlas-explorer-btn' onClick={openNewNote} type='button'>
                    <AtlasIcon name='plus' />
                  </button>
                </Tip>
                <Tip label={copy.scan} side='bottom'>
                  <button className='atlas-explorer-btn' onClick={() => setScanOpen(true)} type='button'>
                    <AtlasIcon name='scan' />
                  </button>
                </Tip>
                <Tip label={foldersOpen ? copy.collapseFolders : copy.expandFolders} side='bottom'>
                  <button className='atlas-explorer-btn' onClick={() => setFoldersOpen(value => !value)} type='button'>
                    <AtlasIcon name={foldersOpen ? 'collapse' : 'expand'} />
                  </button>
                </Tip>
                <span className='atlas-explorer-spacer' />
                <Tip label={copy.hideExplorer} side='bottom'>
                  <button className='atlas-explorer-btn' onClick={() => setExplorerOpen(false)} type='button'>
                    <AtlasIcon name='panelLeft' />
                  </button>
                </Tip>
              </div>
              <div className='atlas-explorer-search'>
                <AtlasIcon name='search' size={13} />
                <input
                  aria-label={copy.filterNotesPlaceholder}
                  className='atlas-explorer-input'
                  onChange={event => setTreeQuery(event.target.value)}
                  placeholder={copy.filterNotesPlaceholder}
                  value={treeQuery}
                />
              </div>
              <div className='atlas-explorer-scroll'>
                <AtlasExplorerTree
                  cores={cores}
                  foldersOpen={foldersOpen}
                  onOpen={openNoteTab}
                  query={treeQuery}
                  selectedPath={activeNotePath}
                  tree={tree}
                />
              </div>
              <div className='atlas-explorer-footer'>
                <button
                  className={cn('atlas-footer-row', activeTab === 'sessions' && 'is-active')}
                  onClick={() => openSecondary('sessions')}
                  type='button'
                >
                  <AtlasIcon name='sessions' size={15} />
                  <span>{copy.modeSessions}</span>
                  <em>{sessionsCount}</em>
                </button>
                <button
                  className={cn('atlas-footer-row', activeTab === 'audit' && 'is-active')}
                  onClick={() => openSecondary('audit')}
                  type='button'
                >
                  <AtlasIcon name='librarian' size={15} />
                  <span>{copy.modeAudit}</span>
                  <em className={cn(pendingCount > 0 && 'is-warn')}>{pendingCount}</em>
                </button>
                <button
                  className={cn('atlas-footer-row', activeTab === 'trash' && 'is-active')}
                  onClick={() => openSecondary('trash')}
                  type='button'
                >
                  <AtlasIcon name='trash' size={15} />
                  <span>{copy.trash}</span>
                  <em>{trash.length}</em>
                </button>
              </div>
            </aside>
            <div
              aria-orientation='vertical'
              className='atlas-explorer-resizer'
              onPointerDown={onResizeStart}
              role='separator'
            />
          </>
        )}

        <section className='atlas-center'>
          {activeNote && (
            <div className='atlas-note-toolbar' data-slot='atlas-note-toolbar'>
              <div className='atlas-note-toolbar-left'>
                <nav aria-label={copy.breadcrumbLabel} className='atlas-note-crumbs'>
                  <button
                    className='atlas-note-crumb'
                    disabled={!activeNoteHub}
                    onClick={() => activeNoteHub && openNoteTab(activeNoteHub.path)}
                    title={activeNoteHub?.path ?? copy.coreLabel}
                    type='button'
                  >
                    {activeNoteCoreName}
                  </button>
                  <span className='atlas-note-crumb-sep'>/</span>
                  <button
                    className='atlas-note-crumb'
                    onClick={() => {
                      setExplorerOpen(true)
                      setTreeQuery(activeNote.category)
                    }}
                    title={copy.categoryLabel}
                    type='button'
                  >
                    {activeNote.category}
                  </button>
                </nav>
                <button className='atlas-galaxy-btn' onClick={flyToGalaxy} title={copy.inGalaxy} type='button'>
                  <span aria-hidden='true' className='atlas-galaxy-star'>✦</span>
                  {copy.inGalaxy}
                </button>
              </div>
              <div className='atlas-note-toolbar-right'>
                <div aria-label={copy.toggleMode} className='atlas-mode-segment' role='group'>
                  <button
                    aria-pressed={noteController.mode === 'preview'}
                    className={cn('atlas-mode-seg-btn', noteController.mode === 'preview' && 'is-active')}
                    onClick={() => noteController.setMode('preview')}
                    type='button'
                  >
                    {copy.read}
                  </button>
                  <button
                    aria-pressed={noteController.mode === 'edit'}
                    className={cn('atlas-mode-seg-btn', noteController.mode === 'edit' && 'is-active')}
                    onClick={() => noteController.setMode('edit')}
                    type='button'
                  >
                    {copy.edit}
                  </button>
                </div>
                <NoteTranslationToggle translation={noteTranslation} />
                <span
                  className={cn(
                    'atlas-save-state',
                    noteController.dirty && 'is-dirty',
                    noteController.conflict && 'is-conflict'
                  )}
                  title={noteController.dirty ? copy.unsaved : copy.savedAll}
                >
                  {noteController.conflict
                    ? '409'
                    : noteController.saving
                      ? copy.saving
                      : noteController.dirty
                        ? `• ${copy.modified}`
                        : copy.saved}
                </span>
                <div className='atlas-menu-wrap'>
                  <button
                    aria-expanded={menuOpen}
                    aria-label={copy.moreActions}
                    className={cn('atlas-tb-btn', menuOpen && 'is-active')}
                    onClick={() => {
                      if (menuOpen) {
                        noteController.setConfirmDelete(false)
                      }
                      setMenuOpen(value => !value)
                    }}
                    type='button'
                  >
                    <AtlasIcon name='dots' />
                  </button>
                  {menuOpen && (
                    <div className='atlas-tab-menu' role='menu'>
                      <button
                        aria-expanded={noteController.moveOpen}
                        className='atlas-menu-btn'
                        onClick={() => noteController.setMoveOpen(!noteController.moveOpen)}
                        role='menuitem'
                        type='button'
                      >
                        {copy.move}
                      </button>
                      {noteController.moveOpen && (
                        <div className='atlas-menu-form'>
                          <input
                            aria-label={copy.move}
                            className='atlas-input'
                            onChange={event => noteController.setMoveTo(event.target.value)}
                            placeholder={copy.movePlaceholder}
                            value={noteController.moveTo}
                          />
                          <label className='atlas-check'>
                            <input
                              checked={noteController.rewriteLinks}
                              onChange={event => noteController.setRewriteLinks(event.target.checked)}
                              type='checkbox'
                            />
                            <span>{copy.rewriteLinks}</span>
                          </label>
                          <button
                            className='atlas-menu-btn'
                            disabled={noteController.moveTo.trim() === activeNote.path}
                            onClick={() => {
                              void noteController.applyMove().finally(() => {
                                noteController.setMoveOpen(false)
                                setMenuOpen(false)
                              })
                            }}
                            type='button'
                          >
                            {copy.apply}
                          </button>
                        </div>
                      )}
                      <div className='atlas-menu-sep' />
                      <button
                        className={cn('atlas-menu-btn is-danger', noteController.confirmDelete && 'is-confirm')}
                        onClick={() => void noteController.applyDelete()}
                        role='menuitem'
                        type='button'
                      >
                        {noteController.confirmDelete ? copy.deleteConfirm : copy.deleteToTrash}
                      </button>
                    </div>
                  )}
                </div>
                <Tip label={inspectorOpen ? copy.closeInspector : copy.openInspector} side='bottom'>
                  <button
                    aria-label={inspectorOpen ? copy.closeInspector : copy.openInspector}
                    aria-pressed={inspectorOpen}
                    className={cn('atlas-tb-btn', inspectorOpen && 'is-active')}
                    onClick={() => setInspectorOpen(!inspectorOpen)}
                    type='button'
                  >
                    <AtlasIcon name='panelRight' />
                  </button>
                </Tip>
              </div>
            </div>
          )}

          {activeNotePath && noteController.conflict && (
            <div className='atlas-conflict-banner' data-slot='atlas-conflict' role='alert'>
              <span>{copy.conflictTitle}</span>
              <div className='atlas-conflict-actions'>
                <button onClick={() => void noteController.reload()} type='button'>
                  {copy.reload}
                </button>
                <button className='is-danger' onClick={() => void noteController.overwrite()} type='button'>
                  {copy.overwrite}
                </button>
              </div>
            </div>
          )}

          {error && <div className='atlas-error atlas-workspace-error'>{error}</div>}

          <div className='atlas-pane-stack'>
            <div className='atlas-pane' style={{ display: activeTab === 'graph' ? 'flex' : 'none' }}>
              <AtlasGraphViewport
                birthPaths={birthPaths}
                explorerCollapsed={!explorerOpen}
                focusRequest={galaxyFocus}
                graph={graph}
                guideFocus={guideFocus}
                guideHighlights={guideHighlights}
                onCleanViewChange={setCleanView}
                onClearSelection={() => setInspectedPath(null)}
                onFocusCore={setFocusCore}
                onNoteChanged={handleNoteChanged}
                onOpenNote={openNoteTab}
                onSelectNode={setInspectedPath}
                selectedPath={inspectedPath}
              />
            </div>

            {secondaryTabs.map(tab => (
              <div className='atlas-pane' key={tab} style={{ display: activeTab === tab ? 'flex' : 'none' }}>
                {tab === 'sessions' && (
                  <div className='atlas-secondary-pane'>
                    <AtlasSessionsPanel core={focusCore || undefined} />
                  </div>
                )}
                {tab === 'audit' && (
                  <div className='atlas-secondary-pane'>
                    <AtlasAuditPanel
                      cores={cores}
                      focusCore={focusCore || undefined}
                      onOpenPath={openNoteTab}
                      onScanned={refresh}
                    />
                  </div>
                )}
                {tab === 'trash' && (
                  <div className='atlas-secondary-pane'>
                    <AtlasTrashPane items={trash} onRestored={refresh} />
                  </div>
                )}
                {tab === 'new' && (
                  <div className='atlas-secondary-pane atlas-new-pane'>
                    <AtlasNewNoteForm
                      cores={cores}
                      onCancel={() => closeTab('new')}
                      onCreated={created => {
                        setSecondaryTabs(previous => previous.filter(item => item !== 'new'))
                        openNoteTab(created.path)
                        refresh()
                      }}
                    />
                  </div>
                )}
              </div>
            ))}

            {activeNotePath && (
              <div className='atlas-pane atlas-pane-note'>
                <AtlasNoteEditor
                  controller={noteController}
                  cores={cores}
                  translatedContent={noteTranslation.lang === 'ru' ? noteTranslation.translated : null}
                  wikiTitles={wikiTitles}
                />
              </div>
            )}
          </div>
          {activeTab !== 'graph' && (
            <AtlasDock
              docked
              activeCore={focusCore || undefined}
              guideOpen={guideOpen}
              hidden={cleanView}
              onOpenAudit={() => openSecondary('audit')}
              onOpenScan={() => setScanOpen(true)}
              onRefresh={refresh}
              onToggleGuide={() => setGuideOpen(value => !value)}
            />
          )}
        </section>

        {inspectorOpen && (
          <aside className='atlas-inspector' data-slot='atlas-inspector'>
            <div className='atlas-inspector-head'>
              <span>{copy.inspector}</span>
              <button
                aria-label={copy.closeInspector}
                className='atlas-tb-btn'
                onClick={() => setInspectorOpen(false)}
                type='button'
              >
                <AtlasIcon name='x' size={13} />
              </button>
            </div>
            {!inspectPath || !inspectorNote ? (
              <div className='atlas-inspector-empty atlas-muted'>{copy.inspectorEmpty}</div>
            ) : (
              <div className='atlas-inspector-scroll'>
                {showNoteInspector && (
                  <details className='atlas-inspector-section atlas-inspector-outline' data-slot='atlas-outline' open>
                    <summary>
                      {copy.outline} <em>{noteOutline.length}</em>
                    </summary>
                    {noteOutline.length === 0 ? (
                      <div className='atlas-muted'>{copy.noEntries}</div>
                    ) : (
                      noteOutline.map((heading, index) => (
                        <button
                          className={cn('atlas-outline-item', `is-h${heading.level}`)}
                          key={`${index}-${heading.text}`}
                          onClick={() => jumpToHeading(index)}
                          type='button'
                        >
                          {heading.text}
                        </button>
                      ))
                    )}
                  </details>
                )}
                {activeTab === 'graph' && (
                  <section className='atlas-inspector-section atlas-inspector-preview'>
                    <h4>{copy.quickPreview}</h4>
                    <strong>{inspectorNote.title || noteLabel(inspectorNote.path)}</strong>
                    <p>{previewText || copy.emptyPreview}</p>
                    <button
                      className='atlas-inspector-open'
                      onClick={() => openNoteTab(inspectorNote.path)}
                      type='button'
                    >
                      {copy.openInTab}
                    </button>
                  </section>
                )}
                <details className='atlas-inspector-section' open>
                  <summary>
                    {copy.backlinks} <em>{inspectorNote.backlinks.length}</em>
                  </summary>
                  {inspectorNote.backlinks.length === 0 ? (
                    <div className='atlas-muted'>{copy.noEntries}</div>
                  ) : (
                    inspectorNote.backlinks.map(item => (
                      <button
                        className='atlas-inspector-link'
                        key={item.path}
                        onClick={() => openNoteTab(item.path)}
                        title={item.path}
                        type='button'
                      >
                        <span>{backlinkDisplayTitle(item, wikiTitles)}</span>
                      </button>
                    ))
                  )}
                </details>
                <details className='atlas-inspector-section' open>
                  <summary>
                    {copy.outlinks} <em>{inspectorNote.outlinks.length}</em>
                  </summary>
                  {inspectorNote.outlinks.length === 0 ? (
                    <div className='atlas-muted'>{copy.noEntries}</div>
                  ) : (
                    inspectorNote.outlinks.map((item, index) => (
                      <button
                        className={cn('atlas-inspector-link', !item.resolved && 'is-unresolved')}
                        disabled={!item.path}
                        key={`${item.raw || index}`}
                        onClick={() => item.path && openNoteTab(item.path)}
                        type='button'
                      >
                        <span>{outlinkDisplayTitle(item, wikiTitles)}</span>
                        {!item.resolved && <small>{copy.unresolved}</small>}
                      </button>
                    ))
                  )}
                </details>
                {activeTab === 'graph' && (
                  <section className='atlas-inspector-section'>
                    <h4>{copy.properties}</h4>
                    <dl className='atlas-inspector-props'>
                      <dt>{copy.coreLabel}</dt>
                      <dd>{inspectorNote.core}</dd>
                      <dt>{copy.categoryLabel}</dt>
                      <dd>{copy.categories[inspectorNote.category] ?? inspectorNote.category}</dd>
                      <dt>{copy.reviewed}</dt>
                      <dd>{inspectorNote.reviewed ? '✓' : '—'}</dd>
                      <dt>{copy.autoGenerated}</dt>
                      <dd>{inspectorNote.auto_generated ? '✓' : '—'}</dd>
                      <dt>updated_at</dt>
                      <dd>{updatedAt}</dd>
                      <dt>{copy.degree(degree)}</dt>
                      <dd>{degree}</dd>
                    </dl>
                  </section>
                )}
              </div>
            )}
          </aside>
        )}
      </div>

      <AtlasDock
        activeCore={focusCore || undefined}
        guideOpen={guideOpen}
        hidden={cleanView || activeTab !== 'graph'}
        onOpenAudit={() => openSecondary('audit')}
        onOpenScan={() => setScanOpen(true)}
        onRefresh={refresh}
        onToggleGuide={() => setGuideOpen(value => !value)}
      />
      <AtlasGuideChat
        activeCore={focusCore || undefined}
        activePath={inspectedPath ?? activeNotePath}
        onClose={() => setGuideOpen(false)}
        onFocus={(focus, highlights) => {
          setGuideFocus({ ...focus })
          setGuideHighlights(highlights)
          if (focus.type !== 'none') {
            setActiveTab('graph')
          }
        }}
        onOpenNote={openNoteTab}
        onOpenCard={path => {
          setActiveTab('graph')
          setInspectedPath(path)
        }}
        onMutations={mutations => {
          void refresh()
          if (inspectedPath && mutations.deleted.includes(inspectedPath)) {
            setInspectedPath(null)
          }
        }}
        open={guideOpen}
      />

      {scanOpen && (
        <div className='atlas-modal-backdrop' onClick={() => setScanOpen(false)} role='presentation'>
          <div className='atlas-modal' onClick={event => event.stopPropagation()} role='dialog'>
            <div className='atlas-modal-head'>
              <strong>{copy.scan}</strong>
              <button
                aria-label={copy.cancel}
                className='atlas-tb-btn'
                onClick={() => setScanOpen(false)}
                type='button'
              >
                <AtlasIcon name='x' size={13} />
              </button>
            </div>
            <label className='atlas-modal-field'>
              <span>{copy.scanPathPlaceholder}</span>
              <input
                className='atlas-input'
                onChange={event => setScanRoot(event.target.value)}
                placeholder={copy.scanPathPlaceholder}
                value={scanRoot}
              />
            </label>
            <label className='atlas-modal-field'>
              <span>{copy.slugLabel}</span>
              <input
                className='atlas-input'
                onChange={event => setScanSlug(event.target.value)}
                placeholder={copy.slugLabel}
                value={scanSlug}
              />
            </label>
            <label className='atlas-check'>
              <input checked={scanForce} onChange={event => setScanForce(event.target.checked)} type='checkbox' />
              <span>{copy.force}</span>
            </label>
            {scanJob && (
              <div className='atlas-notice'>
                {scanJob.status === 'done'
                  ? copy.scanDone
                  : scanJob.status === 'error'
                    ? copy.scanError
                    : copy.scanRunning}
              </div>
            )}
            {scanError && (
              <div className='atlas-error' role='alert'>
                {scanError}
              </div>
            )}
            <div className='atlas-modal-actions'>
              <button
                className='atlas-hud-btn is-primary'
                disabled={scanBusy || scanJob?.status === 'running' || scanJob?.status === 'queued'}
                onClick={() => void startScan()}
                type='button'
              >
                {scanJob?.status === 'running' || scanJob?.status === 'queued' ? copy.scanRunning : copy.scanStart}
              </button>
              <button className='atlas-hud-btn' onClick={() => setScanOpen(false)} type='button'>
                {copy.scanCancel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

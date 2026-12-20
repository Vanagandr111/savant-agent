import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AtlasGraph, AtlasNote, AtlasTree } from '@/api/atlas'

const api = vi.hoisted(() => {
  const demoPath = 'cores/developer-guide/wiki/concepts/demo-note.md'
  const sourcePath = 'cores/developer-guide/wiki/concepts/source-note.md'
  const targetPath = 'cores/developer-guide/wiki/concepts/target-note.md'
  const hubPath = 'cores/developer-guide/INDEX.md'
  const note: AtlasNote = {
    ok: true,
    path: demoPath,
    content:
      '# Demo Note\n\nIntro paragraph.\n\n## Section\n\n### Deep\n\n#### Hidden heading\n\nBody text.',
    frontmatter: {
      id: 'developer-guide/concepts/demo-note',
      title: 'Demo Note',
      type: 'concept',
      core: 'developer-guide',
      category: 'concepts',
      tags: ['dev'],
      reviewed: false,
      auto_generated: true,
      updated: '2026-12-19T10:20:30Z'
    },
    title: 'Demo Note',
    core: 'developer-guide',
    category: 'concepts',
    reviewed: false,
    auto_generated: true,
    version: 'v1',
    size: 42,
    backlinks: [{ path: sourcePath }],
    outlinks: [
      { raw: 'cores/developer-guide/wiki/concepts/target-note', path: targetPath, resolved: true },
      { raw: 'missing-target', resolved: false }
    ]
  }
  const graph: AtlasGraph = {
    ok: true,
    scope: 'all',
    core: null,
    q: '',
    nodes: [
      {
        id: 'developer-guide/concepts/demo-note',
        path: demoPath,
        title: 'Demo Note',
        core: 'developer-guide',
        category: 'concepts',
        reviewed: false,
        auto_generated: true,
        degree: 2,
        is_core_hub: false,
        unresolved: false
      },
      {
        id: 'developer-guide/concepts/source-note',
        path: sourcePath,
        title: 'Source Note',
        core: 'developer-guide',
        category: 'concepts',
        reviewed: false,
        auto_generated: true,
        degree: 1,
        is_core_hub: false,
        unresolved: false
      },
      {
        id: 'developer-guide/concepts/target-note',
        path: targetPath,
        title: 'Target Note',
        core: 'developer-guide',
        category: 'concepts',
        reviewed: false,
        auto_generated: true,
        degree: 1,
        is_core_hub: false,
        unresolved: false
      },
      {
        id: 'developer-guide/INDEX',
        path: hubPath,
        title: 'Developer guide',
        core: 'developer-guide',
        category: '',
        reviewed: false,
        auto_generated: false,
        degree: 1,
        is_core_hub: true,
        unresolved: false
      }
    ],
    edges: [],
    cores: [
      { slug: 'developer-guide', name: 'Developer guide', notes: 3, links: 2, color: '#e08b4f' },
      { slug: '_core', name: 'Main core', notes: 0, links: 0, color: '#888888' }
    ]
  }
  const tree: AtlasTree = {
    ok: true,
    atlas_root: '/tmp/atlas',
    main: {
      id: '_core',
      path: '_core',
      name: 'Main core',
      kind: 'folder',
      notes_count: 0,
      slug: '_core',
      color: '#888888',
      children: []
    },
    cores: [
      {
        id: 'developer-guide',
        path: 'cores/developer-guide',
        name: 'Developer guide',
        kind: 'folder',
        notes_count: 1,
        slug: 'developer-guide',
        color: '#e08b4f',
        children: [
          {
            id: demoPath,
            path: demoPath,
            name: 'demo-note',
            title: 'Demo Note',
            kind: 'note',
            notes_count: 0
          }
        ]
      }
    ]
  }
  return {
    demoPath,
    hubPath,
    note,
    graph,
    tree,
    getAtlasGraph: vi.fn(async () => graph),
    getAtlasTree: vi.fn(async () => tree),
    getAtlasNote: vi.fn(async (path: string) => (path === demoPath ? note : { ...note, path, title: path })),
    getAtlasTrash: vi.fn(async () => ({ ok: true, items: [] })),
    getLibrarianPending: vi.fn(async () => ({ ok: true, count: 0 })),
    getAtlasSessionsOverview: vi.fn(async () => ({
      ok: true,
      session_count: 0,
      subjects: [],
      days: []
    })),
    getAtlasScanStatus: vi.fn(async () => ({ job_id: 'j', status: 'done' })),
    postAtlasScan: vi.fn(async () => ({ job_id: 'j', status: 'queued' })),
    postAtlasRestore: vi.fn(async () => ({ ok: true })),
    postAtlasNote: vi.fn(async () => note),
    postAtlasNoteTranslate: vi.fn(async () => ({ ok: true, text: null })),
    getAtlasTranslation: vi.fn(async () => ({ ok: true, text: null })),
    putAtlasNote: vi.fn(async () => note),
    patchAtlasReviewed: vi.fn(async () => note),
    postAtlasDelete: vi.fn(async () => ({ ok: true })),
    postAtlasMove: vi.fn(async () => note),
    completeAtlasLink: vi.fn(async () => ({ ok: true, suggestions: [] })),
    resolveAtlasLink: vi.fn(async () => ({ resolved: false })),
    isAtlasConflict: vi.fn(() => false)
  }
})

vi.mock('@/api/atlas', () => api)
vi.mock('@/store/atlas-unseen', () => ({ markAtlasSeen: vi.fn(async () => {}) }))
vi.mock('./audit-panel', () => ({ AtlasAuditPanel: () => null }))
vi.mock('./sessions-panel', () => ({ AtlasSessionsPanel: () => null }))
vi.mock('./atlas-dock', () => ({ AtlasDock: () => null }))
vi.mock('./atlas-guide-chat', () => ({ AtlasGuideChat: () => null }))
vi.mock('./note-translation-toggle', () => ({ NoteTranslationToggle: () => null }))
vi.mock('./use-note-translation', () => ({
  stripFrontmatter: (text: string) => text,
  useNoteTranslation: () => ({
    lang: 'en' as const,
    translated: null,
    loading: false,
    stale: false,
    error: '',
    progress: null,
    choose: async () => {},
    refresh: async () => {},
    reset: () => {}
  })
}))
vi.mock('./AtlasGraphViewport', () => ({
  AtlasGraphViewport: (props: {
    explorerCollapsed?: boolean
    focusRequest?: { path: string; nonce: number } | null
    selectedPath: string | null
    onSelectNode: (path: string) => void
  }) => (
    <div
      className='atlas-graph-viewport'
      data-explorer-collapsed={String(Boolean(props.explorerCollapsed))}
      data-focus-path={props.focusRequest?.path ?? ''}
      data-focus-nonce={String(props.focusRequest?.nonce ?? '')}
      data-slot='atlas-graph-viewport'
      data-selected-path={props.selectedPath ?? ''}
    >
      <button data-slot='fake-select-node' onClick={() => props.onSelectNode('cores/developer-guide/wiki/concepts/source-note.md')} type='button'>
        select
      </button>
    </div>
  )
}))

import { AtlasView } from './workspace'

async function openDemoNote(container: HTMLElement): Promise<HTMLElement> {
  render(<AtlasView />)
  await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
  // Graph tab defaults to the pure cosmos: neither side panel is mounted.
  expect(container.querySelector('.atlas-explorer')).toBeNull()
  expect(container.querySelector('.atlas-inspector')).toBeNull()

  const tabbar = container.querySelector('.atlas-tabbar') as HTMLElement
  expect(tabbar).toBeTruthy()
  const showExplorer = tabbar.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement
  fireEvent.click(showExplorer)

  await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
  fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)

  await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())
  return container.querySelector('.atlas-tabbar') as HTMLElement
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe('Atlas workspace note tab', () => {
  it('opens a note tab with its human title and keeps actions out of the tab bar', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())

    const root = container.querySelector('.atlas-ide') as HTMLElement
    // The tab bar spans the top row itself; the body (explorer + center + inspector) sits below it.
    const tabbar = root.firstElementChild as HTMLElement
    expect(tabbar.classList.contains('atlas-tabbar')).toBe(true)
    expect(container.querySelector('.atlas-ide-body .atlas-tabbar')).toBeNull()

    // Open the tree from the graph, then open the demo note.
    fireEvent.click(tabbar.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    // The tree already shows the human title, not the slug.
    expect(container.querySelector('.atlas-tree-note')?.textContent).toContain('Demo Note')
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)

    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())

    const activeTab = container.querySelector('.atlas-tab.is-active') as HTMLElement
    expect(activeTab.textContent).toContain('Demo Note')
    expect(activeTab.textContent).not.toContain('demo-note')
    expect(activeTab.getAttribute('title')).toBe(api.demoPath)

    // No note actions in the tab bar anymore (no save label, no mode toggle, no ⋯ menu).
    const tabbarNow = container.querySelector('.atlas-tabbar') as HTMLElement
    expect(within(tabbarNow).queryByText('Сохранено')).toBeNull()
    expect(tabbarNow.querySelector('.atlas-menu-wrap')).toBeNull()
    expect(tabbarNow.querySelector('.atlas-tabbar-right')).toBeNull()
    expect(tabbarNow.querySelector('.atlas-mode-segment')).toBeNull()
  })

  it('renders the note action toolbar: crumbs, galaxy jump, reading/editing segment, save state, actions menu, inspector button', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())

    const toolbar = container.querySelector('.atlas-note-toolbar') as HTMLElement
    const crumbs = [...toolbar.querySelectorAll('.atlas-note-crumb')].map(node => node.textContent)
    expect(crumbs).toEqual(['Developer guide', 'concepts'])
    expect(toolbar.querySelector('.atlas-galaxy-btn')?.textContent).toContain('В галактике')
    expect([...toolbar.querySelectorAll('.atlas-mode-seg-btn')].map(node => node.textContent)).toEqual([
      'Чтение',
      'Правка'
    ])
    expect(toolbar.querySelector('.atlas-save-state')?.textContent).toBe('Сохранено')
    expect(toolbar.querySelector('.atlas-note-toolbar-right .atlas-menu-wrap')).toBeTruthy()
    expect(toolbar.querySelector('button[aria-label="Открыть инспектор связей"], button[aria-label="Закрыть инспектор связей"]')).toBeTruthy()

    // The core crumb jumps to the core hub note; the category crumb filters the tree.
    fireEvent.click(toolbar.querySelectorAll('.atlas-note-crumb')[0] as HTMLButtonElement)
    await waitFor(() =>
      expect(container.querySelector('.atlas-tab.is-active')?.getAttribute('title')).toBe(api.hubPath)
    )
  })

  it('opens the note inspector with H1-H3 outline and human-titled links by default', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())

    // Notes open the explorer tree and the right inspector by default.
    expect(container.querySelector('.atlas-explorer')).toBeTruthy()
    const inspector = container.querySelector('.atlas-inspector') as HTMLElement
    expect(inspector).toBeTruthy()

    await waitFor(() => expect(inspector.querySelector('.atlas-inspector-outline')).toBeTruthy())
    const outline = [...inspector.querySelectorAll('.atlas-outline-item')].map(node => node.textContent)
    expect(outline).toEqual(['Section', 'Deep'])

    await waitFor(() => expect(inspector.querySelectorAll('.atlas-inspector-link').length).toBe(3))
    const links = [...inspector.querySelectorAll('.atlas-inspector-link')].map(node => node.textContent)
    expect(links[0]).toBe('Source Note')
    expect(links[1]).toBe('Target Note')
    expect(links[2]).toContain('missing-target')
  })

  it('toggles reading/editing with the segment, Ctrl+E and double click, and shows a compact dirty marker', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())

    const editBtn = [...container.querySelectorAll('.atlas-mode-seg-btn')].find(node => node.textContent === 'Правка') as HTMLButtonElement
    fireEvent.click(editBtn)
    await waitFor(() => expect(container.querySelector('textarea.atlas-sheet-textarea')).toBeTruthy())

    const textarea = container.querySelector('textarea.atlas-sheet-textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: 'Changed body' } })
    await waitFor(() => expect(container.querySelector('.atlas-save-state')?.textContent).toBe('• Изменено'))

    // Ctrl+E returns to reading mode.
    fireEvent.keyDown(window, { key: 'e', ctrlKey: true })
    await waitFor(() => expect(container.querySelector('textarea.atlas-sheet-textarea')).toBeNull())
    expect(container.querySelector('.atlas-preview')).toBeTruthy()

    // Double click on the reading view re-enters editing.
    fireEvent.doubleClick(container.querySelector('.atlas-sheet-body') as HTMLElement)
    await waitFor(() => expect(container.querySelector('textarea.atlas-sheet-textarea')).toBeTruthy())
  })

  it('jumps to the graph tab and forwards a camera focus request from "В галактике"', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-galaxy-btn')).toBeTruthy())

    fireEvent.click(container.querySelector('.atlas-galaxy-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tab.is-active')?.textContent).toContain('Граф'))
    const viewport = container.querySelector('.atlas-graph-viewport') as HTMLElement
    expect(viewport.getAttribute('data-focus-path')).toBe(api.demoPath)
    expect(Number(viewport.getAttribute('data-focus-nonce'))).toBeGreaterThan(0)
  })

  it('keeps side-panel state separate for graph and note tabs', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())

    // Note tab: tree + inspector open by default.
    expect(container.querySelector('.atlas-explorer')).toBeTruthy()
    expect(container.querySelector('.atlas-inspector')).toBeTruthy()

    // Close the note inspector from the note toolbar.
    const closeInspector = container.querySelector(
      '.atlas-note-toolbar button[aria-label="Закрыть инспектор связей"]'
    ) as HTMLButtonElement
    fireEvent.click(closeInspector)
    await waitFor(() => expect(container.querySelector('.atlas-inspector')).toBeNull())

    // Switch to the graph tab: the graph remembers its own state — the tree was opened
    // there earlier, while its inspector stays collapsed on its own.
    const graphTab = [...container.querySelectorAll('.atlas-tab')].find(node =>
      node.textContent?.includes('Граф')
    ) as HTMLElement
    fireEvent.click(graphTab)
    await waitFor(() => expect(container.querySelector('.atlas-tab.is-active')?.textContent).toContain('Граф'))
    expect(container.querySelector('.atlas-explorer')).toBeTruthy()
    expect(container.querySelector('.atlas-inspector')).toBeNull()

    // Graph inspector toggle lives in the tab bar for the graph tab.
    const graphInspectorToggle = container.querySelector(
      '.atlas-tabbar-right button'
    ) as HTMLButtonElement
    expect(graphInspectorToggle).toBeTruthy()
    fireEvent.click(graphInspectorToggle)
    await waitFor(() => expect(container.querySelector('.atlas-inspector')).toBeTruthy())

    // Back to the note tab: note's own state (tree open, inspector closed) is restored.
    const noteTab = [...container.querySelectorAll('.atlas-tab')].find(node =>
      node.textContent?.includes('Demo Note')
    ) as HTMLElement
    fireEvent.click(noteTab)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())
    expect(container.querySelector('.atlas-explorer')).toBeTruthy()
    expect(container.querySelector('.atlas-inspector')).toBeNull()
  })

  it('opens the full actions menu with rename/move and delete-to-trash', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar .atlas-menu-wrap')).toBeTruthy())

    fireEvent.click(container.querySelector('.atlas-note-toolbar .atlas-menu-wrap button') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tab-menu')).toBeTruthy())
    const menu = container.querySelector('.atlas-tab-menu') as HTMLElement
    expect(menu.textContent).toContain('Переместить / переименовать')
    expect(menu.textContent).toContain('Удалить в корзину')
    fireEvent.click(within(menu).getByText('Переместить / переименовать'))
    await waitFor(() => expect(menu.querySelector('.atlas-menu-form input')).toBeTruthy())
  })

  it('shows the title-first note sheet without raw path crumbs and with the reviewed chip', async () => {
    const { container } = render(<AtlasView />)
    await waitFor(() => expect(api.getAtlasGraph).toHaveBeenCalled())
    fireEvent.click(container.querySelector('.atlas-tabs .atlas-tb-btn') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-tree-note')).toBeTruthy())
    fireEvent.click(container.querySelector('.atlas-tree-note') as HTMLButtonElement)
    await waitFor(() => expect(container.querySelector('.atlas-note-toolbar')).toBeTruthy())

    const sheet = container.querySelector('.atlas-sheet') as HTMLElement
    expect(sheet.querySelector('.atlas-sheet-crumbs')).toBeNull()
    expect(sheet.querySelector('.atlas-chip-core')?.textContent).toBe('Developer guide')
    expect(screen.getByRole('button', { name: 'Черновик' })).toBeTruthy()
  })
})

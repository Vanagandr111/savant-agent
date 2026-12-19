import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AtlasCoreMeta, AtlasNote } from '@/api/atlas'

import { AtlasNoteEditor } from './note-sheet'
import type { AtlasNoteController } from './use-note-editor'

afterEach(cleanup)

const cores: AtlasCoreMeta[] = [
  {
    slug: 'developer-guide',
    name: 'Developer guide',
    notes: 3,
    links: 2,
    color: '#e08b4f'
  }
]

function makeNote(overrides: Partial<AtlasNote> = {}): AtlasNote {
  return {
    ok: true,
    path: 'cores/developer-guide/wiki/concepts/demo-note.md',
    content: '# Demo Note\n\nIntro paragraph.',
    frontmatter: {
      id: 'developer-guide/concepts/demo-note',
      title: 'Demo Note',
      type: 'concept',
      core: 'developer-guide',
      category: 'concepts',
      tags: ['dev', 'atlas'],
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
    size: 24,
    backlinks: [],
    outlinks: [],
    ...overrides
  }
}

function makeController(overrides: Partial<AtlasNoteController> = {}): AtlasNoteController {
  const note = overrides.note === undefined ? makeNote() : overrides.note
  return {
    note,
    loading: false,
    saving: false,
    dirty: false,
    error: '',
    flash: '',
    linkNotice: '',
    mode: 'preview',
    setMode: vi.fn(),
    title: note?.title ?? '',
    setTitle: vi.fn(),
    body: 'Intro paragraph.',
    setBody: vi.fn(),
    conflict: null,
    save: vi.fn(async () => true),
    reload: vi.fn(async () => {}),
    overwrite: vi.fn(async () => {}),
    toggleReviewed: vi.fn(async () => {}),
    openWikilink: vi.fn(async () => {}),
    moveOpen: false,
    setMoveOpen: vi.fn(),
    moveTo: note?.path ?? '',
    setMoveTo: vi.fn(),
    rewriteLinks: true,
    setRewriteLinks: vi.fn(),
    applyMove: vi.fn(async () => {}),
    confirmDelete: false,
    setConfirmDelete: vi.fn(),
    applyDelete: vi.fn(async () => {}),
    suggestions: [],
    linkQuery: null,
    activeSuggestion: 0,
    insertSuggestion: vi.fn(),
    handleEditorKeyDown: vi.fn(),
    updateLinkQuery: vi.fn(),
    textareaRef: { current: null },
    ...overrides
  }
}

describe('AtlasNoteEditor chips and sheet layout', () => {
  it('renders human meta chips under the title instead of raw path crumbs', () => {
    const controller = makeController()
    const { container } = render(<AtlasNoteEditor controller={controller} cores={cores} />)

    const meta = container.querySelector('[data-slot="atlas-note-chips"]')
    expect(meta).toBeTruthy()
    expect(container.querySelector('.atlas-sheet-crumbs')).toBeNull()
    expect(meta?.textContent).not.toContain('cores/developer-guide/wiki/concepts')

    expect(container.querySelector('.atlas-chip-core')?.textContent).toBe('Developer guide')
    expect(container.querySelector('.atlas-chip-category')?.textContent).toBe('Концепции')
    const chips = [...container.querySelectorAll('.atlas-chip-tag')].map(node => node.textContent)
    expect(chips).toEqual(['#dev', '#atlas'])
    expect(container.querySelector('.atlas-chip-date')?.textContent).toBe('19.12.2026')
  })

  it('shows a clickable reviewed/draft status chip that toggles reviewed', () => {
    const toggleReviewed = vi.fn(async () => {})
    const { container, rerender } = render(
      <AtlasNoteEditor controller={makeController({ toggleReviewed })} cores={cores} />
    )
    const status = container.querySelector('.atlas-chip-status') as HTMLButtonElement
    expect(status.textContent).toBe('Черновик')
    expect(status.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(status)
    expect(toggleReviewed).toHaveBeenCalledTimes(1)

    rerender(
      <AtlasNoteEditor
        controller={makeController({ toggleReviewed, note: makeNote({ reviewed: true }) })}
        cores={cores}
      />
    )
    const reviewed = container.querySelector('.atlas-chip-status') as HTMLButtonElement
    expect(reviewed.textContent).toBe('Проверено')
    expect(reviewed.classList.contains('is-reviewed')).toBe(true)
    expect(reviewed.getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps full YAML properties collapsed behind a compact summary by default', () => {
    const { container } = render(<AtlasNoteEditor controller={makeController()} cores={cores} />)
    const details = container.querySelector('details.atlas-properties') as HTMLDetailsElement
    expect(details).toBeTruthy()
    expect(details.open).toBe(false)
    expect(details.querySelector('summary')?.textContent).toBe('Свойства')
    const rows = [...details.querySelectorAll('.atlas-property-row')].map(
      row => `${row.querySelector('dt')?.textContent}=${row.querySelector('dd')?.textContent}`
    )
    expect(rows).toContain('type=concept')
    expect(rows).toContain('core=developer-guide')
    expect(rows).toContain('tags=dev, atlas')
    expect(rows).toContain('updated=2026-12-19T10:20:30Z')
  })

  it('enters edit mode on double click over the reading view', () => {
    const setMode = vi.fn()
    const { container } = render(
      <AtlasNoteEditor controller={makeController({ mode: 'preview', setMode })} cores={cores} />
    )
    const body = container.querySelector('.atlas-sheet-body') as HTMLElement
    fireEvent.doubleClick(body)
    expect(setMode).toHaveBeenCalledWith('edit')
  })

  it('does not call setMode on double click while already editing', () => {
    const setMode = vi.fn()
    const { container } = render(
      <AtlasNoteEditor controller={makeController({ mode: 'edit', setMode })} cores={cores} />
    )
    fireEvent.doubleClick(container.querySelector('.atlas-sheet-body') as HTMLElement)
    expect(setMode).not.toHaveBeenCalled()
    expect(container.querySelector('textarea.atlas-sheet-textarea')).toBeTruthy()
  })
})

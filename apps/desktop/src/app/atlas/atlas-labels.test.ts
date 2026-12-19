import { describe, expect, it } from 'vitest'

import type { AtlasNote } from '@/api/atlas'

import {
  backlinkDisplayTitle,
  formatNoteDate,
  frontmatterRows,
  frontmatterTags,
  noteDisplayTitle,
  noteUpdatedValue,
  outlinkDisplayTitle,
  outlineHeadings
} from './atlas-labels'
import type { GraphNode } from './graph-model'
import { buildWikiTitleMap } from './wiki-links'

function node(overrides: Partial<GraphNode> = {}): GraphNode {
  return {
    id: 'core/concepts/demo.md',
    path: 'cores/core/wiki/concepts/demo.md',
    title: 'Demo Note',
    core: 'core',
    category: 'concepts',
    reviewed: false,
    auto_generated: false,
    degree: 1,
    is_core_hub: false,
    unresolved: false,
    ...overrides
  }
}

function note(overrides: Partial<AtlasNote> = {}): AtlasNote {
  return {
    ok: true,
    path: 'cores/core/wiki/concepts/demo.md',
    content: '# Demo Note\n\nBody',
    frontmatter: {
      title: 'Demo Note',
      type: 'concept',
      core: 'core',
      category: 'concepts',
      tags: ['alpha', 'beta'],
      reviewed: false,
      updated: '2026-12-19T10:20:30Z'
    },
    title: 'Demo Note',
    core: 'core',
    category: 'concepts',
    reviewed: false,
    auto_generated: false,
    version: 'v1',
    size: 10,
    backlinks: [],
    outlinks: [],
    ...overrides
  }
}

describe('atlas labels', () => {
  it('names a note tab with the human graph title, never the slug', () => {
    const nodes = [node()]
    expect(noteDisplayTitle(nodes, 'cores/core/wiki/concepts/demo.md')).toBe('Demo Note')
    expect(noteDisplayTitle(nodes, 'cores/core/wiki/concepts/unknown-slug.md')).toBe('unknown-slug')
    expect(noteDisplayTitle(undefined, 'a/b/c-01.md')).toBe('c-01')
  })

  it('extracts an H1-H3 outline in document order and drops deeper headings', () => {
    const md = '# One\ntext\n### Three\n#### Four\n## Two\n'
    expect(outlineHeadings(md)).toEqual([
      { level: 1, text: 'One' },
      { level: 3, text: 'Three' },
      { level: 2, text: 'Two' }
    ])
  })

  it('reads tags from arrays and comma separated frontmatter', () => {
    expect(frontmatterTags({ tags: ['a', 'b'] })).toEqual(['a', 'b'])
    expect(frontmatterTags({ tags: 'x, y,,z' })).toEqual(['x', 'y', 'z'])
    expect(frontmatterTags({})).toEqual([])
    expect(frontmatterTags(undefined)).toEqual([])
  })

  it('formats the updated date as a human DD.MM.YYYY and keeps raw text when unparseable', () => {
    expect(formatNoteDate('2026-12-19T10:20:30Z')).toBe('19.12.2026')
    expect(formatNoteDate('yesterday')).toBe('yesterday')
    expect(formatNoteDate(undefined)).toBe('')
    expect(noteUpdatedValue(note())).toBe('2026-12-19T10:20:30Z')
    expect(noteUpdatedValue(note({ frontmatter: { updated_at: '2026-01-02' } }))).toBe('2026-01-02')
  })

  it('resolves outgoing links to human titles instead of raw paths', () => {
    const map = buildWikiTitleMap([node({ path: 'cores/core/wiki/concepts/target.md', title: 'Target Note', id: 'core/concepts/target' })])
    expect(outlinkDisplayTitle({ raw: 'cores/core/wiki/concepts/target', path: 'cores/core/wiki/concepts/target.md', resolved: true }, map)).toBe('Target Note')
    expect(outlinkDisplayTitle({ raw: 'some/folder/target-slug', title: 'Given Title', resolved: true })).toBe('Given Title')
    expect(outlinkDisplayTitle({ raw: '[[missing/thing]]', resolved: false }, map)).toBe('thing')
  })

  it('resolves backlink titles through the wiki map', () => {
    const map = buildWikiTitleMap([node({ path: 'cores/core/wiki/concepts/src.md', title: 'Source Note' })])
    expect(backlinkDisplayTitle({ path: 'cores/core/wiki/concepts/src.md' }, map)).toBe('Source Note')
    expect(backlinkDisplayTitle({ path: 'cores/core/wiki/concepts/src.md', title: 'Explicit' }, map)).toBe('Explicit')
    expect(backlinkDisplayTitle({ path: 'cores/core/wiki/concepts/plain.md' }, map)).toBe('plain')
  })

  it('lists full frontmatter rows for the optional properties panel', () => {
    const rows = frontmatterRows(note().frontmatter)
    expect(rows).toContainEqual({ key: 'type', value: 'concept' })
    expect(rows).toContainEqual({ key: 'tags', value: 'alpha, beta' })
    expect(rows).toContainEqual({ key: 'reviewed', value: '—' })
    expect(rows).toContainEqual({ key: 'updated', value: '2026-12-19T10:20:30Z' })
    expect(frontmatterRows(undefined)).toEqual([])
  })
})

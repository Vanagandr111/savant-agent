/** Pure display labels for the Atlas note tab: human titles, meta chips, outline and outlinks. */

import type { AtlasLink, AtlasNote } from '@/api/atlas'
import { type GraphNode } from './graph-model'
import { parseMarkdown } from './note-markdown'
import { type WikiTitleMap, resolveWikiTitle } from './wiki-links'

/** Basename slug fallback (never shown in the tab strip when a human title exists). */
export function noteLabelFromPath(path: string): string {
  const base = path.split('/').pop() || path
  return base.replace(/\.md$/i, '')
}

/** Human tab title: graph node title, else basename slug. */
export function noteDisplayTitle(nodes: readonly GraphNode[] | undefined, path: string): string {
  const node = nodes?.find(item => item.path === path)
  if (node?.title) {
    return node.title
  }
  return noteLabelFromPath(path)
}

export interface OutlineHeading {
  level: 1 | 2 | 3
  text: string
}

/** H1-H3 headings of a note, in document order. */
export function outlineHeadings(markdown: string): OutlineHeading[] {
  const headings: OutlineHeading[] = []
  for (const block of parseMarkdown(markdown)) {
    if (block.kind === 'heading' && block.level <= 3) {
      headings.push({
        level: Math.min(3, Math.max(1, block.level)) as 1 | 2 | 3,
        text: block.text
      })
    }
  }
  return headings
}

/** Tags from a note's frontmatter: array or comma-separated string. */
export function frontmatterTags(frontmatter: Record<string, unknown> | undefined): string[] {
  const raw = frontmatter?.tags
  if (Array.isArray(raw)) {
    return raw.map(item => String(item)).filter(Boolean)
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
  }
  return []
}

/** DD.MM.YYYY from an ISO timestamp; raw trimmed text when it does not parse. */
export function formatNoteDate(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    return ''
  }
  const raw = value.trim()
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) {
    return raw
  }
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`
}

/** ISO updated value of a note (frontmatter first, then `updated_at`). */
export function noteUpdatedValue(note: AtlasNote): string {
  const raw = note.frontmatter?.updated ?? note.frontmatter?.updated_at
  return typeof raw === 'string' ? raw : ''
}

/** Human display title for an outgoing link (never the raw path). */
export function outlinkDisplayTitle(item: AtlasLink, wikiTitles?: WikiTitleMap): string {
  if (item.title) {
    return item.title
  }
  if (item.path) {
    return wikiTitles?.get(item.path)?.title || noteLabelFromPath(item.path)
  }
  const raw = item.raw || ''
  const clean = raw.replace(/^\[\[/, '').replace(/\]\]$/, '')
  return resolveWikiTitle(wikiTitles, clean).title || clean
}

/** Human display title for a backlink row. */
export function backlinkDisplayTitle(
  item: { path?: string; title?: string },
  wikiTitles?: WikiTitleMap
): string {
  if (item.title) {
    return item.title
  }
  if (item.path) {
    return wikiTitles?.get(item.path)?.title || noteLabelFromPath(item.path)
  }
  return ''
}

export interface FrontmatterRow {
  key: string
  value: string
}

function frontmatterValueText(raw: unknown): string {
  if (raw === null || raw === undefined) {
    return '—'
  }
  if (typeof raw === 'boolean') {
    return raw ? '✓' : '—'
  }
  if (Array.isArray(raw)) {
    return raw.length === 0 ? '—' : raw.join(', ')
  }
  if (typeof raw === 'object') {
    return JSON.stringify(raw)
  }
  const text = String(raw)
  return text.trim() ? text : '—'
}

/** Full YAML frontmatter as ordered key/value rows for the optional properties panel. */
export function frontmatterRows(frontmatter: Record<string, unknown> | undefined): FrontmatterRow[] {
  if (!frontmatter) {
    return []
  }
  return Object.entries(frontmatter).map(([key, raw]) => ({ key, value: frontmatterValueText(raw) }))
}

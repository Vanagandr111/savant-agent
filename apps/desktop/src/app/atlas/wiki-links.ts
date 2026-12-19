/** Resolve [[wikilinks]] against the graph node map to human note titles. */

import type { GraphNode } from './graph-model'

export interface WikiLinkTarget {
  title: string
  path: string
}

export type WikiTitleMap = Map<string, WikiLinkTarget>

function cleanTarget(target: string): string {
  return target.split('|')[0]!.split('#')[0]!.trim()
}

function insert(map: WikiTitleMap, key: string, value: WikiLinkTarget): void {
  const normalized = key.trim()
  if (normalized && !map.has(normalized)) {
    map.set(normalized, value)
  }
}

/** Alias table: full path, path without .md, basename and node id → title/path. */
export function buildWikiTitleMap(nodes: readonly GraphNode[]): WikiTitleMap {
  const map: WikiTitleMap = new Map()
  for (const node of nodes) {
    if (node.unresolved || !node.path) {
      continue
    }
    const title = node.title || node.path.split('/').pop()?.replace(/\.md$/i, '') || node.path
    const value: WikiLinkTarget = { title, path: node.path }
    const noExt = node.path.replace(/\.md$/i, '')
    const base = node.path.split('/').pop() || node.path
    const baseNoExt = base.replace(/\.md$/i, '')
    for (const key of [node.path, noExt, base, baseNoExt, node.id]) {
      insert(map, key, value)
    }
  }
  return map
}

/** Find a human title for a wikilink target; path stays only in the tooltip. */
export function resolveWikiTitle(
  map: WikiTitleMap | undefined,
  target: string,
  fallbackLabel?: string
): WikiLinkTarget {
  const clean = cleanTarget(target)
  if (map) {
    const candidates = [clean, clean.replace(/\.md$/i, ''), `${clean}.md`]
    for (const candidate of candidates) {
      const found = map.get(candidate)
      if (found) {
        return found
      }
    }
    const base = clean.split('/').pop()
    if (base) {
      const found = map.get(base) || map.get(base.replace(/\.md$/i, '')) || map.get(`${base}.md`)
      if (found) {
        return found
      }
    }
  }
  const fallback = fallbackLabel || clean.split('/').pop()?.replace(/\.md$/i, '') || clean
  return { title: fallback, path: clean }
}

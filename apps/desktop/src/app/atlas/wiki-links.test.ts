import { describe, expect, it } from 'vitest'

import type { GraphNode } from './graph-model'
import { buildWikiTitleMap, resolveWikiTitle } from './wiki-links'

function node(path: string, title: string): GraphNode {
  return {
    id: path,
    path,
    title,
    core: 'cluster',
    category: 'concepts',
    reviewed: false,
    auto_generated: false,
    degree: 0,
    is_core_hub: false,
    unresolved: false
  }
}

describe('wiki-links', () => {
  it('resolves path links to human titles and keeps the path for the tooltip', () => {
    const map = buildWikiTitleMap([
      node('cores/cluster/wiki/concepts/c-02.md', 'Кластер 02'),
      node('_core/patterns/node-05.md', 'Запись 05')
    ])
    const resolved = resolveWikiTitle(map, 'cores/cluster/wiki/concepts/c-02')
    expect(resolved.title).toBe('Кластер 02')
    expect(resolved.path).toBe('cores/cluster/wiki/concepts/c-02.md')
    expect(resolveWikiTitle(map, '_core/patterns/node-05').title).toBe('Запись 05')
  })

  it('resolves basenames and falls back to a readable label when unknown', () => {
    const map = buildWikiTitleMap([node('cores/demo/wiki/entities/engine.md', 'Движок')])
    expect(resolveWikiTitle(map, 'engine').title).toBe('Движок')
    const unknown = resolveWikiTitle(map, 'cores/missing/wiki/concepts/unknown', 'Псевдоним')
    expect(unknown.title).toBe('Псевдоним')
    expect(unknown.path).toBe('cores/missing/wiki/concepts/unknown')
    expect(resolveWikiTitle(map, 'cores/missing/wiki/concepts/unknown').title).toBe('unknown')
  })
})

import { describe, expect, it } from 'vitest'

import type { GraphEdge, GraphNode } from './graph-model'
import {
  filterGraph,
  focusCoreSubgraph,
  indexNodesById,
  labelForNode,
  layoutGraph,
  nodeMatches,
  selectGraph,
  truncateLabel
} from './graph-model'

function node(partial: Partial<GraphNode> & { id: string }): GraphNode {
  return {
    path: partial.id,
    title: partial.id,
    core: '_core',
    category: 'note',
    reviewed: false,
    auto_generated: false,
    degree: 0,
    is_core_hub: false,
    unresolved: false,
    ...partial
  }
}

/** _core hub + note, two sub-cores with their own hubs, one dangling link. */
function fixture(): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const nodes: GraphNode[] = [
    node({ id: '_core/INDEX.md', title: 'Main core', core: '_core', is_core_hub: true, degree: 2 }),
    node({ id: '_core/patterns/atomic-writes.md', title: 'Atomic writes', core: '_core', tags: ['vault'], degree: 1 }),
    node({ id: 'cores/app/INDEX.md', title: 'app', core: 'app', is_core_hub: true, degree: 2 }),
    node({ id: 'cores/app/wiki/entities/router.md', title: 'Router', core: 'app', tags: ['routing'], degree: 2 }),
    node({ id: 'cores/app/wiki/gotchas/windows-path.md', title: 'Windows path', core: 'app', degree: 1 }),
    node({ id: 'cores/site/INDEX.md', title: 'site', core: 'site', is_core_hub: true, degree: 1 }),
    node({ id: 'cores/site/wiki/entities/landing.md', title: 'Landing page', core: 'site', degree: 1 }),
    node({ id: 'unresolved:ghost/note', title: 'ghost/note', core: '', unresolved: true, degree: 1 })
  ]
  const edges: GraphEdge[] = [
    { source: '_core/INDEX.md', target: 'cores/app/INDEX.md', cross_core: true, unresolved: false },
    { source: '_core/INDEX.md', target: 'cores/site/INDEX.md', cross_core: true, unresolved: false },
    { source: '_core/patterns/atomic-writes.md', target: '_core/INDEX.md', cross_core: false, unresolved: false },
    { source: 'cores/app/wiki/entities/router.md', target: 'cores/app/wiki/gotchas/windows-path.md', cross_core: false, unresolved: false },
    { source: 'cores/app/wiki/entities/router.md', target: '_core/patterns/atomic-writes.md', cross_core: true, unresolved: false },
    { source: 'cores/site/wiki/entities/landing.md', target: 'cores/site/INDEX.md', cross_core: false, unresolved: false },
    { source: 'cores/app/wiki/entities/router.md', target: 'unresolved:ghost/note', cross_core: false, unresolved: true }
  ]
  return { nodes, edges }
}

describe('graph-model / filter', () => {
  it('keeps everything when nothing narrows the view', () => {
    const { nodes } = fixture()
    const result = filterGraph(nodes)

    expect(result.count).toBe(nodes.length)
    expect(result.total).toBe(nodes.length)
    expect(result.nodes).toHaveLength(nodes.length)
  })

  it('matches the title case-insensitively and reports count vs total', () => {
    const { nodes } = fixture()
    const result = filterGraph(nodes, { q: 'rOuTeR' })

    expect(result.count).toBe(1)
    expect(result.total).toBe(nodes.length)
    expect(result.nodes.map(n => n.id)).toEqual(['cores/app/wiki/entities/router.md'])
  })

  it('matches path, core and tags, not just titles', () => {
    const { nodes } = fixture()

    expect(filterGraph(nodes, { q: 'gotchas' }).nodes).toHaveLength(1)
    expect(filterGraph(nodes, { q: 'cores/site' }).nodes.map(n => n.core)).toEqual(['site', 'site'])
    expect(filterGraph(nodes, { q: 'routing' }).nodes.map(n => n.id)).toEqual(['cores/app/wiki/entities/router.md'])
    expect(filterGraph(nodes, { q: 'vault' }).nodes.map(n => n.id)).toEqual(['_core/patterns/atomic-writes.md'])
  })

  it('narrows to one core', () => {
    const { nodes } = fixture()
    const result = filterGraph(nodes, { core: 'app' })

    expect(result.count).toBe(3)
    expect(result.total).toBe(nodes.length)
    expect(result.nodes.every(n => n.core === 'app')).toBe(true)
  })

  it('combines text and core, and an impossible pair matches nothing', () => {
    const { nodes } = fixture()

    expect(filterGraph(nodes, { core: 'app', q: 'router' }).count).toBe(1)
    expect(filterGraph(nodes, { core: 'site', q: 'router' })).toMatchObject({ count: 0, nodes: [] })
  })

  it('treats blank text as no text', () => {
    const { nodes } = fixture()

    expect(filterGraph(nodes, { q: '   ' }).count).toBe(nodes.length)
    expect(filterGraph(nodes, { q: undefined }).count).toBe(nodes.length)
    expect(filterGraph([], { q: 'x' })).toEqual({ nodes: [], count: 0, total: 0 })
  })

  it('nodeMatches never narrows on empty fields', () => {
    const { nodes } = fixture()

    expect(nodeMatches(nodes[0]!)).toBe(true)
    expect(nodeMatches(nodes[0]!, { core: '', q: '' })).toBe(true)
    expect(nodeMatches(nodes[0]!, { core: 'app' })).toBe(false)
  })
})

describe('graph-model / index', () => {
  it('maps every id to its node', () => {
    const { nodes } = fixture()
    const byId = indexNodesById(nodes)

    expect(byId.size).toBe(nodes.length)
    expect(byId.get('cores/site/wiki/entities/landing.md')?.title).toBe('Landing page')
    expect(byId.get('nope')).toBeUndefined()
  })

  it('indexes an empty graph to an empty map', () => {
    expect(indexNodesById([]).size).toBe(0)
  })
})

describe('graph-model / focus', () => {
  it('no focus keeps the whole graph and has no bridges', () => {
    const { nodes, edges } = fixture()
    const selection = focusCoreSubgraph(nodes, edges, '')

    expect(selection.nodes).toHaveLength(nodes.length)
    expect(selection.edges).toHaveLength(edges.length)
    expect(selection.bridges).toEqual([])
    expect(focusCoreSubgraph(nodes, edges, undefined).nodes).toHaveLength(nodes.length)
  })

  it('focuses a sub-core with its _core bridges', () => {
    const { nodes, edges } = fixture()
    const selection = focusCoreSubgraph(nodes, edges, 'app')

    const ids = selection.nodes.map(n => n.id)
    expect(ids).toContain('cores/app/INDEX.md')
    expect(ids).toContain('cores/app/wiki/entities/router.md')
    // The _core side of every bridge comes along…
    expect(ids).toContain('_core/INDEX.md')
    expect(ids).toContain('_core/patterns/atomic-writes.md')
    // …while other sub-cores and ghosts stay out.
    expect(ids).not.toContain('cores/site/INDEX.md')
    expect(ids).not.toContain('unresolved:ghost/note')

    expect(selection.bridges).toHaveLength(2)
    for (const bridge of selection.bridges) {
      const touchesMain = [bridge.source, bridge.target].some(id => id.startsWith('_core/'))
      expect(touchesMain).toBe(true)
    }
  })

  it('drops edges whose endpoints left the focus selection', () => {
    const { nodes, edges } = fixture()
    const selection = focusCoreSubgraph(nodes, edges, 'site')
    const seenCores = selection.nodes.map(node => node.core)

    // Both site notes and the one _core bridge — in the payload's own order.
    expect(seenCores.filter(core => core === 'site')).toHaveLength(2)
    expect(seenCores.filter(core => core === '_core')).toHaveLength(1)
    expect(selection.nodes).toHaveLength(3)
    expect(selection.edges.every(e => selection.nodes.some(n => n.id === e.source) && selection.nodes.some(n => n.id === e.target))).toBe(true)
    // The app→ghost link is gone with the app cluster.
    expect(selection.edges.some(e => e.unresolved)).toBe(false)
    expect(edges).toHaveLength(7)
  })

  it('focus on _core keeps the main core and the hubs bridging into it', () => {
    const { nodes, edges } = fixture()
    const selection = focusCoreSubgraph(nodes, edges, '_core')

    const ids = selection.nodes.map(n => n.id)
    expect(ids).toContain('_core/INDEX.md')
    expect(ids).toContain('_core/patterns/atomic-writes.md')
    expect(ids).toContain('cores/app/INDEX.md')
    expect(ids).toContain('cores/site/INDEX.md')
    expect(ids).not.toContain('cores/app/wiki/entities/router.md')
    expect(selection.bridges).toHaveLength(2)
  })

  it('an unknown core selects nothing', () => {
    const { nodes, edges } = fixture()
    const selection = focusCoreSubgraph(nodes, edges, 'does-not-exist')

    expect(selection.nodes).toEqual([])
    expect(selection.edges).toEqual([])
    expect(selection.bridges).toEqual([])
  })

  it('an empty graph stays empty', () => {
    expect(focusCoreSubgraph([], [], 'app')).toEqual({ nodes: [], edges: [], bridges: [] })
  })
})

describe('graph-model / selectGraph', () => {
  it('filters first, then focuses', () => {
    const { nodes, edges } = fixture()
    const view = selectGraph(nodes, edges, { core: 'app', q: 'router' })

    // The counter reports the filter hit…
    expect(view.count).toBe(1)
    expect(view.total).toBe(nodes.length)
    // …and the drawn slice still carries the matched note's _core bridge.
    expect(view.nodes.map(n => n.id)).toContain('_core/patterns/atomic-writes.md')
    expect(view.nodes.some(n => n.id === 'cores/site/INDEX.md')).toBe(false)
    expect(view.bridges.length).toBeGreaterThan(0)
  })

  it('no filter and no focus draws everything', () => {
    const { nodes, edges } = fixture()
    const view = selectGraph(nodes, edges)

    expect(view.nodes).toHaveLength(nodes.length)
    expect(view.edges).toHaveLength(edges.length)
    expect(view.bridges).toEqual([])
  })

  it('a filter that matches nothing empties the bridges too', () => {
    const { nodes, edges } = fixture()
    const view = selectGraph(nodes, edges, { core: 'app', q: 'nothing here' })

    expect(view.count).toBe(0)
    expect(view.nodes).toEqual([])
    expect(view.edges).toEqual([])
    expect(view.bridges).toEqual([])
  })
})

describe('graph-model / layout', () => {
  const cores = [
    { slug: '_core', name: 'Main core', color: '#d4a64a', notes: 2 },
    { slug: 'app', name: 'app', color: '#5b9cf6', notes: 3 },
    { slug: 'site', name: 'site', color: '#5bb98c', notes: 2 }
  ]

  it('places every node inside the canvas', () => {
    const { nodes } = fixture()
    const layout = layoutGraph(nodes, cores, { width: 1000, height: 640 })

    expect(layout.positions.size).toBe(nodes.length)
    for (const node of nodes) {
      const position = layout.positions.get(node.id)!
      expect(Number.isFinite(position.x)).toBe(true)
      expect(Number.isFinite(position.y)).toBe(true)
      expect(position.x).toBeGreaterThanOrEqual(0)
      expect(position.x).toBeLessThanOrEqual(1000)
      expect(position.y).toBeGreaterThanOrEqual(0)
      expect(position.y).toBeLessThanOrEqual(640)
    }
  })

  it('centres _core and puts sub-cores on their own hubs', () => {
    const { nodes } = fixture()
    const layout = layoutGraph(nodes, cores, { width: 1000, height: 640 })

    const main = layout.hubs.find(hub => hub.isMain)!
    expect(main.x).toBe(500)
    expect(main.y).toBe(320)
    expect(layout.hubs).toHaveLength(3)
    expect(layout.hubs.filter(hub => !hub.isMain).every(hub => hub.x !== 500 || hub.y !== 320)).toBe(true)

    // The INDEX.md rows sit exactly on their core's hub.
    const appHub = layout.hubs.find(h => h.slug === 'app')!
    expect(layout.positions.get('_core/INDEX.md')).toEqual({ x: 500, y: 320 })
    expect(layout.positions.get('cores/app/INDEX.md')).toEqual({ x: appHub.x, y: appHub.y })
  })

  it('is deterministic — the same input draws the same picture', () => {
    const { nodes } = fixture()
    const a = layoutGraph(nodes, cores, { width: 800, height: 600 })
    const b = layoutGraph(nodes, cores, { width: 800, height: 600 })

    expect([...a.positions.entries()]).toEqual([...b.positions.entries()])
  })

  it('keeps a cluster around its own hub, not the centre', () => {
    const { nodes } = fixture()
    const layout = layoutGraph(nodes, cores, { width: 1000, height: 640 })
    const hub = layout.hubs.find(h => h.slug === 'site')!
    const note = layout.positions.get('cores/site/wiki/entities/landing.md')!

    const distance = Math.hypot(note.x - hub.x, note.y - hub.y)
    expect(distance).toBeGreaterThan(20)
    expect(distance).toBeLessThan(200)
  })

  it('reports finite bounds and survives an empty graph', () => {
    const { nodes } = fixture()
    const bounds = layoutGraph(nodes, cores, { width: 900, height: 500 }).bounds

    expect(Number.isFinite(bounds.minX)).toBe(true)
    expect(bounds.maxX).toBeGreaterThanOrEqual(bounds.minX)

    const empty = layoutGraph([], cores, { width: 900, height: 500 })
    expect(empty.positions.size).toBe(0)
    expect(Number.isFinite(empty.bounds.minX)).toBe(true)
  })
})

describe('graph-model / labels', () => {
  it('always labels hubs with the core name', () => {
    const hub = node({ id: 'cores/app/INDEX.md', title: 'INDEX', core: 'app', is_core_hub: true })

    expect(labelForNode(hub, { zoom: 0.4, hubName: 'app' })).toBe('app')
    expect(labelForNode(hub, { zoom: 3 })).toBe('INDEX')
  })

  it('labels the hovered and selected node at any zoom', () => {
    const note = node({ id: 'a.md', title: 'A note', degree: 0 })

    expect(labelForNode(note, { zoom: 0.5, hovered: true })).toBe('A note')
    expect(labelForNode(note, { zoom: 0.5, selected: true })).toBe('A note')
    expect(labelForNode(note, { zoom: 0.5 })).toBeNull()
  })

  it('opens up with zoom and with degree', () => {
    const plain = node({ id: 'a.md', title: 'A note', degree: 1 })
    const connected = node({ id: 'b.md', title: 'B note', degree: 6 })

    expect(labelForNode(plain, { zoom: 1.35 })).toBe('A note')
    expect(labelForNode(plain, { zoom: 1.34 })).toBeNull()
    expect(labelForNode(connected, { zoom: 0.5 })).toBe('B note')
  })

  it('truncates long titles instead of flooding the canvas', () => {
    expect(truncateLabel('short')).toBe('short')
    expect(truncateLabel('  padded  ')).toBe('padded')
    expect(truncateLabel('x'.repeat(40), 10)).toHaveLength(10)
    expect(truncateLabel('x'.repeat(40), 10).endsWith('…')).toBe(true)
    expect(labelForNode(node({ id: 'a.md', title: 'y'.repeat(60), degree: 9 }), { zoom: 2 })!.length).toBeLessThanOrEqual(32)
  })
})

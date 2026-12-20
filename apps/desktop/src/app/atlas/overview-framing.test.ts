import { describe, expect, it } from 'vitest'

import { buildGalaxy, cosmosCameraDistance, cosmosDefaultQuat, galaxyOverviewFrame, projectCosmosPoint } from './cosmos-model'
import type { GraphEdge, GraphNode } from './graph-model'

function node(id: string, core: string, degree: number): GraphNode {
  return {
    id,
    path: `${id}.md`,
    title: id,
    core,
    category: 'concepts',
    reviewed: false,
    auto_generated: true,
    degree,
    is_core_hub: false,
    unresolved: false
  }
}

describe('galaxy overview framing', () => {
  it('fits all six cores inside the viewport with margin', () => {
    const cores = [
      { slug: '_core', name: 'Main core', notes: 6 },
      { slug: 'developer-guide', name: 'Developer guide', notes: 63 },
      { slug: 'getting-started', name: 'Getting started', notes: 47 },
      { slug: 'reference', name: 'Reference', notes: 14 },
      { slug: 'skills', name: 'Skills', notes: 186 },
      { slug: 'user-guide', name: 'User guide', notes: 125 }
    ].map(item => ({ ...item, root: '', project_id: '', links: 0, color: '#888', is_main: item.slug === '_core', is_core_hub: item.slug === '_core' }))
    const nodes: GraphNode[] = []
    for (const core of cores) {
      for (let index = 0; index < core.notes; index += 1) {
        nodes.push(node(`${core.slug}/n${index}`, core.slug, index === 0 ? 10 : index === 1 ? 4 : index === 0 ? 0 : 1))
      }
    }
    // Make one note per sub-core an orphan to exercise the outer meteor belt.
    const orphan = node('developer-guide/orphan', 'developer-guide', 0)
    nodes.push(orphan)
    const layout = buildGalaxy(nodes, [] as GraphEdge[], cores as never)
    expect(layout.systems).toHaveLength(6)
    expect(layout.galaxyRadius).toBeGreaterThan(0)
    const galaxyCenter = layout.systems.find(system => system.isMain)!
    expect(galaxyCenter.x).toBe(0)
    for (const system of layout.systems.filter(item => !item.isMain)) {
      const ratio = Math.hypot(system.x, system.z) / layout.galaxyRadius
      expect(ratio).toBeGreaterThanOrEqual(0.38)
      expect(ratio).toBeLessThanOrEqual(0.66)
    }
    for (const planet of layout.planets.filter(item => !item.meteor)) {
      expect(Math.hypot(planet.x, planet.z)).toBeLessThanOrEqual(layout.galaxyRadius)
    }
    for (const planet of layout.planets.filter(item => item.meteor)) {
      expect(Math.hypot(planet.x, planet.z)).toBeGreaterThanOrEqual(layout.galaxyRadius)
    }
    const w = 1499
    const h = 827
    const quat = cosmosDefaultQuat()
    const frame = galaxyOverviewFrame(layout, w, h, quat)
    const camera = {
      quat,
      zoom: 1,
      tx: 0,
      ty: 0,
      tz: 0,
      cx: frame.cx,
      cy: frame.cy,
      base: frame.base,
      camDist: cosmosCameraDistance(layout.galaxyRadius)
    }
    const points = layout.systems.map(system => ({ slug: system.slug, ...projectCosmosPoint(system.x, system.y, system.z, camera) }))
    console.log('SYSTEMS', JSON.stringify(points.map(p => ({ slug: p.slug, x: Math.round(p.x), y: Math.round(p.y) }))))
    const allPoints = [...points, ...layout.planets.filter(p => !p.meteor).map(p => ({ ...projectCosmosPoint(p.x, p.y, p.z, camera), slug: p.node.id }))]
    const xs = allPoints.map(point => point.x)
    const span = Math.max(...xs) - Math.min(...xs)
    console.log('SPAN', Math.round(span), 'WIDTH', w, 'PCT', Math.round((span / w) * 100))
    for (const point of points) {
      expect(point.x).toBeGreaterThan(w * 0.06)
      expect(point.x).toBeLessThan(w * 0.94)
      expect(point.y).toBeGreaterThan(h * 0.08)
      expect(point.y).toBeLessThan(h * 0.92)
    }
    // FOV is capped at 40° (full expanded disk in view), so the six cores span ~1/3 width.
    expect(span / w).toBeGreaterThan(0.3)
    expect(span / w).toBeLessThan(0.92)
  })
})

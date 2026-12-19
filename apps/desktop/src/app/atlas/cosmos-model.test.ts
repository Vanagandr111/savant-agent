import { describe, expect, it } from 'vitest'

import { type AtlasCoreMeta } from '@/api/atlas'
import { buildCosmos, COSMOS_DEFAULT_PITCH, projectCosmosPoint } from './cosmos-model'
import type { GraphEdge, GraphNode } from './graph-model'

const cores: AtlasCoreMeta[] = [
  { slug: '_core', name: 'Main core', color: '#e08b4f', notes: 0 },
  { slug: 'demo', name: 'Demo', color: '#7aa2f7', notes: 2 }
] as AtlasCoreMeta[]

function node(id: string, core: string, degree: number, hub = false): GraphNode {
  return {
    id,
    path: `${core}/${id}.md`,
    title: id,
    core,
    category: 'concepts',
    reviewed: false,
    auto_generated: false,
    degree,
    is_core_hub: hub,
    unresolved: false
  }
}

function edge(source: string, target: string): GraphEdge {
  return { source, target, cross_core: source.split('/')[0] !== target.split('/')[0], unresolved: false }
}

describe('cosmos-model', () => {
  it('keeps an empty vault alive with ambient belts', () => {
    const layout = buildCosmos([], [], cores)
    expect(layout.orbits.length).toBeGreaterThanOrEqual(4)
    expect(layout.orbits.some(orbit => orbit.ambient)).toBe(true)
    expect(layout.planets).toHaveLength(0)
    expect(layout.dust.length).toBeGreaterThan(3000)
    expect(layout.novas.length).toBeGreaterThan(0)
  })

  it('places notes on deterministic orbits around their core radius', () => {
    const nodes = [node('a', 'demo', 2), node('b', 'demo', 1), node('hub', '_core', 0, true)]
    const layout = buildCosmos(nodes, [edge('a', 'b')], cores)
    expect(layout.planets).toHaveLength(2)
    expect(layout.centerNode?.id).toBe('hub')
    const orbit = layout.orbits.find(item => item.core === 'demo')
    expect(orbit).toBeTruthy()
    for (const planet of layout.planets) {
      expect(Math.hypot(planet.x, planet.y, planet.z)).toBeGreaterThan(orbit!.radius - 0.2)
      expect(Math.hypot(planet.x, planet.y, planet.z)).toBeLessThan(orbit!.radius + 0.2)
    }
    const second = buildCosmos(nodes, [edge('a', 'b')], cores)
    expect(second.planets.map(planet => [planet.node.id, planet.x, planet.z])).toEqual(
      layout.planets.map(planet => [planet.node.id, planet.x, planet.z])
    )
  })

  it('projects the origin at the camera centre and scales with zoom', () => {
    const camera = {
      yaw: 0,
      pitch: COSMOS_DEFAULT_PITCH,
      zoom: 1,
      panX: 0,
      panY: 0,
      cx: 400,
      cy: 300,
      base: 80
    }
    const origin = projectCosmosPoint(0, 0, 0, camera)
    expect(origin.x).toBeCloseTo(400)
    expect(origin.y).toBeCloseTo(300)
    const zoomed = projectCosmosPoint(2, 0, 0, { ...camera, zoom: 2 })
    const normal = projectCosmosPoint(2, 0, 0, camera)
    expect(Math.abs(zoomed.x - 400)).toBeCloseTo(Math.abs(normal.x - 400) * 2)
  })

  it('applies perspective scale to depths in front and behind', () => {
    const camera = {
      yaw: 0,
      pitch: 0,
      zoom: 1,
      panX: 0,
      panY: 0,
      cx: 0,
      cy: 0,
      base: 100
    }
    const near = projectCosmosPoint(0, 0, 2, camera)
    const far = projectCosmosPoint(0, 0, -2, camera)
    expect(near.scale).toBeGreaterThan(far.scale)
  })
})

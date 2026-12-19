import { describe, expect, it } from 'vitest'

import { type AtlasCoreMeta } from '@/api/atlas'
import {
  buildGalaxy,
  buildGeodesicSphere,
  cameraTargetForNode,
  cameraTargetForOverview,
  cameraTargetForSystem,
  focusNeighborIds,
  FOCUS_RAY_FAR_ALPHA,
  FOCUS_RAY_NEAR_ALPHA,
  IDLE_EDGE_ALPHA,
  incidentEdges,
  panCameraTarget,
  projectCosmosPoint,
  stepCameraValue,
  doubleClickCameraTarget,
  galaxyRotationSpeed,
  galaxyZoomFade,
  cosmosCameraRig,
  cosmosCameraRayDirection,
  COSMOS_FOCAL,
  COSMOS_MIN_ZOOM
} from './cosmos-model'
import type { GraphEdge, GraphNode } from './graph-model'

const cores = [
  { slug: '_core', name: 'Main core', color: '#e08b4f', notes: 30 },
  { slug: 'cluster', name: 'Кластер', color: '#b8d2e4', notes: 5 }
] as unknown as AtlasCoreMeta[]

function note(id: string, core: string, degree = 2, hub = false): GraphNode {
  return {
    id,
    path: `${core}/${id}.md`,
    title: id,
    core,
    category: core === '_core' ? 'patterns' : 'concepts',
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

function sampleGraph() {
  const nodes: GraphNode[] = []
  const edges: GraphEdge[] = []
  for (let index = 1; index <= 30; index += 1) {
    nodes.push(note(`_core/patterns/node-${String(index).padStart(2, '0')}`, '_core', 4 + (index % 3)))
    const next = `_core/patterns/node-${String((index % 30) + 1).padStart(2, '0')}`
    edges.push(edge(`_core/patterns/node-${String(index).padStart(2, '0')}`, next))
  }
  nodes.push(note('_core/INDEX', '_core', 0, true))
  for (let index = 1; index <= 5; index += 1) {
    nodes.push(note(`cores/cluster/c-${index}`, 'cluster', 2))
    const next = `cores/cluster/c-${((index + 1) % 5) + 1}`
    edges.push(edge(`cores/cluster/c-${index}`, next))
  }
  nodes.push(note('cores/cluster/INDEX', 'cluster', 0, true))
  edges.push(edge('_core/patterns/node-05', 'cores/cluster/c-1'))
  return { nodes, edges }
}

describe('multi-star galaxy model', () => {
  it('keeps independent star systems with non-overlapping orbit envelopes', () => {
    const { nodes, edges } = sampleGraph()
    const layout = buildGalaxy(nodes, edges, cores)
    expect(layout.systems).toHaveLength(2)
    expect(layout.stats).toEqual({ notes: 35, links: expect.any(Number), systems: 2 })
    const main = layout.systems.find(system => system.isMain)!
    const cluster = layout.systems.find(system => system.slug === 'cluster')!
    expect(main.x).toBe(0)
    expect(main.z).toBe(0)
    expect(main.rings.length).toBeGreaterThanOrEqual(3)
    expect(cluster.rings).toHaveLength(1)
    expect(cluster.noteIds).toHaveLength(5)
    const distance = Math.hypot(cluster.x - main.x, cluster.z - main.z)
    expect(distance).toBeGreaterThan(main.extent + cluster.extent)
    for (const system of layout.systems) {
      const planets = layout.planets.filter(planet => planet.systemSlug === system.slug)
      expect(planets.length).toBe(system.noteIds.length)
      for (const planet of planets) {
        expect(Math.hypot(planet.x - system.x, planet.y - system.y, planet.z - system.z)).toBeLessThan(system.extent)
      }
    }
    expect(layout.planets).toHaveLength(35)
    expect(layout.dust.length).toBeGreaterThanOrEqual(3000)
    expect(layout.dust.length).toBeLessThanOrEqual(7000)
    expect(layout.planets.every(planet => planet.size >= 0.9 && planet.size <= 2.1)).toBe(true)
  })

  it('flies the camera to a system sun or a single star', () => {
    const { nodes, edges } = sampleGraph()
    const layout = buildGalaxy(nodes, edges, cores)
    const overview = cameraTargetForOverview()
    expect(overview.tx).toBe(0)
    expect(overview.zoom).toBe(1)
    expect(overview.focusCore).toBeNull()
    const cluster = layout.systems.find(system => system.slug === 'cluster')!
    const target = cameraTargetForSystem(layout, 'cluster', 1257, 827)
    expect(target.tx).toBe(cluster.x)
    expect(target.tz).toBe(cluster.z)
    expect(target.focusCore).toBe('cluster')
    expect(target.zoom).toBeGreaterThan(1)
    const planet = layout.planets.find(item => item.systemSlug === 'cluster')!
    const nodeTarget = cameraTargetForNode(layout, planet.node.id, 1257, 827)
    expect(nodeTarget.tx).toBe(planet.x)
    expect(nodeTarget.zoom).toBeGreaterThanOrEqual(target.zoom)
    const next = stepCameraValue(0, 10, 1)
    expect(next).toBeGreaterThan(0)
    expect(next).toBeLessThan(10)
  })

  it('hides edges at rest and lights only incident rays on focus', () => {
    const { nodes, edges } = sampleGraph()
    const layout = buildGalaxy(nodes, edges, cores)
    expect(IDLE_EDGE_ALPHA).toBeLessThanOrEqual(0.025)
    expect(FOCUS_RAY_NEAR_ALPHA).toBeGreaterThan(FOCUS_RAY_FAR_ALPHA)
    expect(FOCUS_RAY_FAR_ALPHA).toBeGreaterThan(0)
    const focus = '_core/patterns/node-05'
    const rays = incidentEdges(layout.edges, focus)
    expect(rays.length).toBeGreaterThan(0)
    expect(rays.every(edge => edge.source === focus || edge.target === focus)).toBe(true)
    const neighbors = focusNeighborIds(layout, focus)
    expect(neighbors.has(focus)).toBe(true)
    expect(neighbors.size).toBeGreaterThan(1)
    expect(neighbors.size).toBeLessThan(layout.planets.length)
  })

  it('builds a geodesic wireframe and projects from the camera target', () => {
    const mesh = buildGeodesicSphere(1)
    expect(mesh.vertices.length).toBeGreaterThan(12)
    expect(mesh.edges.length).toBeGreaterThan(30)
    const camera = { yaw: 0, pitch: 0, zoom: 1, tx: 0, ty: 0, tz: 0, cx: 400, cy: 300, base: 80 }
    const origin = projectCosmosPoint(0, 0, 0, camera)
    expect(origin.x).toBeCloseTo(400)
    expect(origin.y).toBeCloseTo(300)
    const target = projectCosmosPoint(2, 0, 0, camera)
    const zoomed = projectCosmosPoint(2, 0, 0, { ...camera, zoom: 2 })
    expect(Math.abs(zoomed.x - 400)).toBeCloseTo(Math.abs(target.x - 400) * 2)
  })

  it('pans the camera target in screen space with RMB semantics', () => {
    const camera = { yaw: 0, pitch: 0.4, zoom: 1, tx: 0, ty: 0, tz: 0, cx: 400, cy: 300, base: 80 }
    const moved = panCameraTarget({ tx: 0, ty: 0, tz: 0 }, 20, 10, camera)
    expect(moved.tx).toBeLessThan(0)
    expect(moved.tz).not.toBe(0)
    expect(Number.isFinite(moved.tx + moved.ty + moved.tz)).toBe(true)
    const yawed = panCameraTarget({ tx: 0, ty: 0, tz: 0 }, 20, 0, { ...camera, yaw: Math.PI / 2 })
    expect(Math.abs(yawed.tz)).toBeGreaterThan(Math.abs(yawed.tx))
  })

  it('fades galaxy haze at zoom and resolves double-click focus targets', () => {
    expect(galaxyZoomFade(1)).toBe(1)
    expect(galaxyZoomFade(1.15)).toBeCloseTo(1, 4)
    expect(galaxyZoomFade(2.4)).toBeCloseTo(0, 4)
    expect(galaxyZoomFade(3)).toBe(0)
    expect(galaxyRotationSpeed(1, false, false)).toBeGreaterThan(0.01)
    expect(galaxyRotationSpeed(1, true, false)).toBe(0)
    expect(galaxyRotationSpeed(1, false, true)).toBe(0)
    expect(galaxyRotationSpeed(2.2, false, false)).toBe(0)
    const { nodes, edges } = sampleGraph()
    const layout = buildGalaxy(nodes, edges, cores)
    const planet = layout.planets.find(item => item.node.id === '_core/patterns/node-05')!
    const nodeTarget = doubleClickCameraTarget(layout, { kind: 'node', nodeId: planet.node.id }, 1257, 827)
    expect(nodeTarget.tx).toBe(planet.x)
    const sunTarget = doubleClickCameraTarget(layout, { kind: 'sun', slug: 'cluster' }, 1257, 827)
    expect(sunTarget.focusCore).toBe('cluster')
  })

  it('keeps the full galaxy finite and unclipped at zoom 0.3 with pan', () => {
    const { nodes, edges } = sampleGraph()
    const layout = buildGalaxy(nodes, edges, cores)
    const camera = {
      yaw: 0.7,
      pitch: 0.35,
      zoom: 0.3,
      tx: 0.9,
      ty: 0.25,
      tz: -0.6,
      cx: 640,
      cy: 400,
      base: 120
    }
    expect(COSMOS_MIN_ZOOM).toBeGreaterThan(0)
    const rig = cosmosCameraRig(camera)
    expect(Math.hypot(rig.right.x, rig.right.y, rig.right.z)).toBeCloseTo(1, 6)
    expect(Math.hypot(rig.up.x, rig.up.y, rig.up.z)).toBeCloseTo(1, 6)
    expect(Math.hypot(rig.forward.x, rig.forward.y, rig.forward.z)).toBeCloseTo(1, 6)
    expect(rig.right.x * rig.up.x + rig.right.y * rig.up.y + rig.right.z * rig.up.z).toBeCloseTo(0, 6)
    for (const planet of layout.planets) {
      if (planet.meteor) {
        continue
      }
      const projected = projectCosmosPoint(planet.x, planet.y, planet.z, camera)
      expect(Number.isFinite(projected.x)).toBe(true)
      expect(Number.isFinite(projected.y)).toBe(true)
      expect(Number.isFinite(projected.scale)).toBe(true)
      expect(Number.isFinite(projected.depth)).toBe(true)
    }
    for (const star of layout.dust) {
      const projected = projectCosmosPoint(star.x, star.y, star.z, camera)
      expect(Number.isFinite(projected.x)).toBe(true)
      expect(Number.isFinite(projected.y)).toBe(true)
      expect(Number.isFinite(projected.scale)).toBe(true)
    }
    for (const planet of layout.planets.filter(item => item.meteor)) {
      const projected = projectCosmosPoint(planet.x, planet.y, planet.z, camera)
      expect(Number.isFinite(projected.x)).toBe(true)
      expect(Number.isFinite(projected.y)).toBe(true)
    }
    const centerTarget = { ...camera, yaw: 0, pitch: 0, tx: 0, ty: 0, tz: 0, zoom: 1 }
    const rigCenter = cosmosCameraRig(centerTarget)
    const world = { x: 1.2, y: 0.4, z: -0.8 }
    const projected = projectCosmosPoint(world.x, world.y, world.z, centerTarget)
    expect(COSMOS_FOCAL - projected.depth).toBeGreaterThan(2.5)
    const direction = cosmosCameraRayDirection(centerTarget, projected.x, projected.y)
    const toPoint = {
      x: world.x - rigCenter.position.x,
      y: world.y - rigCenter.position.y,
      z: world.z - rigCenter.position.z
    }
    const length = Math.hypot(toPoint.x, toPoint.y, toPoint.z)
    expect((direction.x * toPoint.x + direction.y * toPoint.y + direction.z * toPoint.z) / length).toBeCloseTo(1, 6)
  })

  it('places degree-zero notes in the outer meteor belt, outside local rings', () => {
    const nodes: GraphNode[] = [
      note('_core/patterns/hub', '_core', 3),
      note('_core/patterns/leaf', '_core', 0)
    ]
    const layout = buildGalaxy(nodes, [edge('_core/patterns/hub', '_core/patterns/hub')], cores)
    const meteor = layout.planets.find(planet => planet.node.id === '_core/patterns/leaf')
    const hub = layout.planets.find(planet => planet.node.id === '_core/patterns/hub')
    expect(meteor?.meteor).toBe(true)
    expect(hub?.meteor).toBeUndefined()
    const radius = Math.hypot((meteor?.x ?? 0), (meteor?.z ?? 0))
    expect(radius).toBeGreaterThan(layout.maxExtent * 0.55)
    expect(layout.systems.every(system => !system.noteIds.includes('_core/patterns/leaf'))).toBe(true)
  })
})

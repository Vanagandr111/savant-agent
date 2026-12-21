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
  cosmosDefaultQuat,
  dragCameraQuat,
  quatFromOrbit,
  quatIdentity,
  quatAngleBetween,
  COSMOS_DEFAULT_ELEVATION,
  COSMOS_FOCAL,
  COSMOS_MAX_ZOOM,
  COSMOS_MIN_ZOOM,
  COSMOS_SYSTEM_MAX_ZOOM,
  GALAXY_SPREAD,
  planetPositionAt,
  sharedOrbitCount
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
    expect(cluster.rings.length).toBeGreaterThanOrEqual(2)
    expect(cluster.rings.length).toBeLessThanOrEqual(3)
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
    expect(overview.quat).toBeTruthy()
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
    expect(target.zoom).toBeGreaterThan(5)
    expect(target.zoom).toBeLessThanOrEqual(COSMOS_SYSTEM_MAX_ZOOM)
    expect(nodeTarget.zoom).toBeLessThanOrEqual(COSMOS_MAX_ZOOM)
    expect(COSMOS_MAX_ZOOM).toBeGreaterThanOrEqual(60)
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
    const camera = { quat: quatIdentity(), zoom: 1, tx: 0, ty: 0, tz: 0, cx: 400, cy: 300, base: 80 }
    const origin = projectCosmosPoint(0, 0, 0, camera)
    expect(origin.x).toBeCloseTo(400)
    expect(origin.y).toBeCloseTo(300)
    const target = projectCosmosPoint(2, 0, 0, camera)
    const zoomed = projectCosmosPoint(2, 0, 0, { ...camera, zoom: 2 })
    expect(Math.abs(zoomed.x - 400)).toBeCloseTo(Math.abs(target.x - 400) * 2)
  })

  it('starts high above the galaxy, looking down, and allows free 360° trackball flips', () => {
    const quat = cosmosDefaultQuat()
    expect(Math.hypot(quat.x, quat.y, quat.z, quat.w)).toBeCloseTo(1, 8)
    const camera = { quat, zoom: 1, tx: 0, ty: 0, tz: 0, cx: 400, cy: 300, base: 80 }
    const rig = cosmosCameraRig(camera)
    expect(rig.position.y).toBeGreaterThan(0)
    expect(rig.forward.y).toBeLessThan(0)
    const elevation = Math.asin(-rig.forward.y)
    expect(elevation * (180 / Math.PI)).toBeGreaterThanOrEqual(60)
    expect(elevation * (180 / Math.PI)).toBeLessThanOrEqual(68)
    expect(COSMOS_DEFAULT_ELEVATION).toBeCloseTo(elevation, 5)
    const cross = {
      x: rig.right.y * rig.up.z - rig.right.z * rig.up.y,
      y: rig.right.z * rig.up.x - rig.right.x * rig.up.z,
      z: rig.right.x * rig.up.y - rig.right.y * rig.up.x
    }
    expect(cross.x).toBeCloseTo(-rig.forward.x, 5)
    expect(cross.y).toBeCloseTo(-rig.forward.y, 5)
    expect(cross.z).toBeCloseTo(-rig.forward.z, 5)
    // Flip through the pole: 180° around the local right axis puts the camera below.
    let flipped = quat
    for (let step = 0; step < 30; step += 1) {
      flipped = dragCameraQuat(flipped, 0, (Math.PI / 30) / 0.0055)
    }
    const below = cosmosCameraRig({ ...camera, quat: flipped })
    expect(below.position.y).toBeLessThan(0)
    expect(Math.hypot(flipped.x, flipped.y, flipped.z, flipped.w)).toBeCloseTo(1, 6)
    // Full horizontal orbit returns to the same orientation (no 180° stop).
    let orbited = quat
    for (let step = 0; step < 60; step += 1) {
      orbited = dragCameraQuat(orbited, (2 * Math.PI / 60) / 0.0055, 0)
    }
    expect(quatAngleBetween(orbited, quat)).toBeLessThan(0.02)
    let under = quat
    let crossedPole = false
    for (let step = 0; step < 120; step += 1) {
      under = dragCameraQuat(under, 0, (2 * Math.PI / 120) / 0.0055)
      if (step % 10 === 0) {
        expect(Math.hypot(under.x, under.y, under.z, under.w)).toBeCloseTo(1, 6)
        const loopRig = cosmosCameraRig({ ...camera, quat: under })
        expect(Number.isFinite(loopRig.position.x + loopRig.position.y + loopRig.position.z)).toBe(true)
        expect(loopRig.right.x * loopRig.up.x + loopRig.right.y * loopRig.up.y + loopRig.right.z * loopRig.up.z).toBeCloseTo(0, 6)
        if (loopRig.forward.y > 0) {
          crossedPole = true
        }
      }
    }
    expect(crossedPole).toBe(true)
    expect(quatAngleBetween(under, quat)).toBeLessThan(0.05)
  })

  it('gives every sub-core a symmetric 3D floor and tilted local orbit plane', () => {
    const multiCores = [
      { slug: '_core', name: 'Main core', color: '#e08b4f', notes: 6 },
      { slug: 'alpha', name: 'Alpha', color: '#b8d2e4', notes: 5 },
      { slug: 'beta', name: 'Beta', color: '#d2b8e4', notes: 5 },
      { slug: 'gamma', name: 'Gamma', color: '#e4d2b8', notes: 5 }
    ] as unknown as AtlasCoreMeta[]
    const nodes: GraphNode[] = [
      ...Array.from({ length: 6 }, (_, i) => note(`_core/p-${i}`, '_core', 2)),
      ...Array.from({ length: 5 }, (_, i) => note(`cores/alpha/a-${i}`, 'alpha', 2)),
      ...Array.from({ length: 5 }, (_, i) => note(`cores/beta/b-${i}`, 'beta', 2)),
      ...Array.from({ length: 5 }, (_, i) => note(`cores/gamma/g-${i}`, 'gamma', 2))
    ]
    const layout = buildGalaxy(nodes, [], multiCores)
    const subs = layout.systems.filter(system => !system.isMain)
    expect(subs).toHaveLength(3)
    const signs = subs.map(system => Math.sign(system.y))
    expect(signs[0]).toBe(-signs[1])
    expect(signs[1]).toBe(-signs[2])
    for (const system of subs) {
      const ratio = Math.abs(system.y) / layout.galaxyRadius
      expect(ratio).toBeGreaterThanOrEqual(0.07)
      expect(ratio).toBeLessThanOrEqual(0.15)
      for (const ring of system.rings) {
        const tilt = Math.max(Math.abs(ring.tiltX), Math.abs(ring.tiltZ)) * (180 / Math.PI)
        expect(tilt).toBeGreaterThanOrEqual(11.8)
        expect(tilt).toBeLessThanOrEqual(24.2)
      }
    }
    const ys = subs.map(system => system.y)
    expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(0.1 * layout.galaxyRadius)
    const meanDustY = layout.dust.reduce((sum, star) => sum + Math.abs(star.y), 0) / layout.dust.length
    expect(meanDustY).toBeGreaterThan(0.35)
    expect(GALAXY_SPREAD).toBeGreaterThanOrEqual(1.7)
    const stars = layout.planets.filter(planet => !planet.meteor)
    let nearestSum = 0
    for (const star of stars) {
      let nearest = Number.POSITIVE_INFINITY
      for (const other of stars) {
        if (other === star) {
          continue
        }
        const distance = Math.hypot(other.x - star.x, other.y - star.y, other.z - star.z)
        if (distance < nearest) {
          nearest = distance
        }
      }
      nearestSum += Number.isFinite(nearest) ? nearest : 0
    }
    // Local systems are now deliberately compact inside the wide disk; stars
    // stay distinct without matching the old sprawling orbit spacing.
    expect(nearestSum / Math.max(1, stars.length)).toBeGreaterThan(0.45)
  })

  it('pans the camera target in screen space with RMB semantics', () => {
    const camera = { quat: quatFromOrbit(0, 0.4), zoom: 1, tx: 0, ty: 0, tz: 0, cx: 400, cy: 300, base: 80 }
    const moved = panCameraTarget({ tx: 0, ty: 0, tz: 0 }, 20, 10, camera)
    expect(moved.tx).toBeLessThan(0)
    expect(moved.ty).toBeGreaterThan(0)
    expect(Number.isFinite(moved.tx + moved.ty + moved.tz)).toBe(true)
    const yawed = panCameraTarget({ tx: 0, ty: 0, tz: 0 }, 20, 0, { ...camera, quat: quatFromOrbit(Math.PI / 2, 0.4) })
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
      quat: quatFromOrbit(0.7, 0.35),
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
    const centerTarget = { ...camera, quat: quatIdentity(), tx: 0, ty: 0, tz: 0, zoom: 1 }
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

  it('builds wide volumetric belts with uneven arcs, scatter, a second belt and no collisions', () => {
    const { nodes, edges } = sampleGraph()
    const layout = buildGalaxy(nodes, edges, cores)
    const system = layout.systems.find(item => item.slug === '_core')!
    const planets = layout.planets.filter(planet => planet.systemSlug === '_core' && !planet.meteor)
    expect(planets.length).toBeGreaterThanOrEqual(20)
    expect(sharedOrbitCount(planets.length)).toBeLessThan(planets.length)
    const activeRings = system.rings.filter(ring => ring.count > 0)
    expect(activeRings.length).toBeLessThan(planets.length)
    const second = activeRings.find(ring => ring.secondBelt)
    expect(second).toBeTruthy()
    const mainRings = activeRings.filter(ring => !ring.secondBelt)
    const outerMain = mainRings.reduce((max, ring) => Math.max(max, ring.radius), 0)
    // Dark clearance between the dense main disk and the sparse outer belt.
    expect(second!.radius).toBeGreaterThan(outerMain + 0.15)
    const dt = 2
    let minDistance = Number.POSITIVE_INFINITY
    for (const time of [0, dt]) {
      const moved = planets.map(planet => {
        const angle = planet.angle + planet.angularSpeed * time
        const pos = planetPositionAt(planet, system, angle)
        return { ...pos, x: pos.x - system.x, y: pos.y - system.y, z: pos.z - system.z }
      })
      for (let a = 0; a < moved.length; a += 1) {
        for (let b = a + 1; b < moved.length; b += 1) {
          const pa = moved[a]!
          const pb = moved[b]!
          minDistance = Math.min(minDistance, Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z))
        }
      }
    }
    expect(minDistance).toBeGreaterThan(0.05)
    let sawUneven = false
    let sawRadialScatter = false
    let sawVerticalScatter = false
    for (const ring of activeRings) {
      const group = planets.filter(planet => planet.ringId === ring.id).sort((a, b) => a.angle - b.angle)
      expect(group.length).toBe(ring.count)
      if (group.length < 3) {
        continue
      }
      const first = group[0]!
      const radii = group.map(planet => planet.orbitRadius)
      const heights = group.map(planet => planet.orbitY ?? 0)
      if (Math.max(...radii) - Math.min(...radii) > 1e-4) {
        sawRadialScatter = true
      }
      if (Math.max(...heights) - Math.min(...heights) > 1e-4) {
        sawVerticalScatter = true
      }
      for (const planet of group) {
        expect(planet.orbitTiltX).toBeCloseTo(first.orbitTiltX, 9)
        expect(planet.orbitTiltZ).toBeCloseTo(first.orbitTiltZ, 9)
        expect(planet.orbitEllipse).toBeCloseTo(first.orbitEllipse ?? 0, 9)
        expect(planet.angularSpeed).toBeCloseTo(first.angularSpeed, 9)
      }
      const gaps: number[] = []
      for (let index = 0; index < group.length; index += 1) {
        const current = group[index]!
        const next = group[(index + 1) % group.length]!
        const gap = ((next.angle - current.angle + Math.PI * 2) % (Math.PI * 2)) || Math.PI * 2
        gaps.push(gap)
        // Same omega per belt keeps angular intervals frozen over time.
        const movedGap =
          (next.angle + next.angularSpeed * dt - (current.angle + current.angularSpeed * dt) + Math.PI * 2) %
          (Math.PI * 2)
        expect(movedGap).toBeCloseTo(gap, 9)
      }
      if (Math.max(...gaps) - Math.min(...gaps) > 0.02) {
        sawUneven = true
      }
      expect(Math.abs(gaps.reduce((sum, gap) => sum + gap, 0) - Math.PI * 2)).toBeLessThan(1e-6)
    }
    expect(sawUneven).toBe(true)
    expect(sawRadialScatter).toBe(true)
    expect(sawVerticalScatter).toBe(true)
    // Small systems (5 notes) have no outer second belt.
    const smallSystem = layout.systems.find(item => item.slug === 'cluster')!
    expect(smallSystem.rings.some(ring => ring.secondBelt)).toBe(false)
    expect(layout.localDust.filter(dust => dust.systemSlug === 'cluster').length).toBeGreaterThan(50)
  })
})

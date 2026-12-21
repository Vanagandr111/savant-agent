import { describe, expect, it } from 'vitest'

import {
  BIRTH_DURATION_MS,
  BIRTH_STAGGER_MS,
  birthPhase,
  deathPhase,
  isHudRestoreKey,
  planBirthAnimations,
  planDeathAnimations
} from './cosmos-controls'
import {
  buildGalaxy,
  buildGeodesicSphere,
  COSMOS_CAM_DISTANCE_FACTOR,
  cosmosCameraDistance,
  cosmosCameraRig,
  cosmosCompassAxes,
  cosmosDefaultQuat,
  clampSunScreenRadius,
  cosmosOrientationDegrees,
  cosmosVerticalFovDegrees,
  galaxyMacroLod,
  galaxyOverviewFrame,
  nodeZoomScale,
  orbitAngularSpeed,
  planetPositionAt,
  stepOrbitBrake,
  projectCosmosPoint,
  webglVolumePixel,
  quatFromAxisAngle,
  quatFromOrbit,
  quatMultiply,
  quatNormalize
} from './cosmos-model'
import type { GraphEdge, GraphNode } from './graph-model'
import type { AtlasCoreMeta } from '@/api/atlas'

function note(id: string, core: string): GraphNode {
  return {
    id,
    path: `${id}.md`,
    title: id,
    core,
    category: 'concepts',
    reviewed: false,
    auto_generated: true,
    degree: 2,
    is_core_hub: false,
    unresolved: false
  }
}

function sampleLayout() {
  const cores = [
    { slug: '_core', name: 'Main core', notes: 6 },
    { slug: 'skills', name: 'Skills', notes: 70 },
    { slug: 'dwarf', name: 'Dwarf', notes: 4 }
  ].map(item => ({
    ...item,
    root: '',
    project_id: '',
    links: 0,
    color: '#888',
    is_main: item.slug === '_core',
    is_core_hub: item.slug === '_core'
  })) as unknown as AtlasCoreMeta[]
  const nodes: GraphNode[] = []
  for (const core of cores) {
    for (let index = 0; index < core.notes; index += 1) {
      nodes.push(note(`${core.slug}/n${index}`, core.slug))
    }
  }
  return buildGalaxy(nodes, [], cores)
}

describe('node zoom scaling', () => {
  it('grows nodes smoothly on zoom and caps at 1.85x', () => {
    expect(nodeZoomScale(1)).toBe(1)
    expect(nodeZoomScale(4)).toBeGreaterThan(nodeZoomScale(1))
    expect(nodeZoomScale(4)).toBeLessThanOrEqual(1.85)
    expect(nodeZoomScale(4)).toBeCloseTo(Math.pow(4, 0.35), 5)
    expect(nodeZoomScale(80)).toBe(1.85)
    expect(nodeZoomScale(0.5)).toBe(1)
  })
})

describe('sun screen radius caps', () => {
  it('keeps MAIN CORE and sub-core suns compact at deep zoom', () => {
    const main5 = clampSunScreenRadius(999, true, 1)
    const main8 = clampSunScreenRadius(999, true, 1)
    expect(main5).toBeLessThanOrEqual(50)
    expect(main8).toBeLessThanOrEqual(50)
    expect(main5).toBeGreaterThanOrEqual(34)
    expect(main5).toBeGreaterThanOrEqual(34)
    for (const scale of [0.72, 0.86, 1.0, 1.15, 1.3]) {
      const sub = clampSunScreenRadius(999, false, scale)
      expect(sub).toBeLessThanOrEqual(34)
      expect(sub).toBeGreaterThanOrEqual(20)
    }
    expect(clampSunScreenRadius(12, true, 1)).toBe(12)
  })
})

describe('live orbital motion', () => {
  it('moves notes along their orbit with invariant radius and hover braking', () => {
    const layout = sampleLayout()
    const planet = layout.planets.find(item => item.systemSlug === 'skills')!
    const system = layout.systems.find(item => item.slug === 'skills')!
    const omega = orbitAngularSpeed(planet.orbitRadius)
    expect(omega).toBeGreaterThanOrEqual(0.025)
    expect(omega).toBeLessThanOrEqual(0.08)
    // Shared belt omega is keyed by the belt centre radius, even when this note
    // sits slightly inside/outside it due to radial scatter.
    expect(omega).toBeCloseTo(planet.angularSpeed, 2)
    expect(omega).toBeGreaterThan(0)
    const dt = 2
    const deltaAngle = omega * dt
    expect(deltaAngle).toBeGreaterThan(0)
    const p0 = planetPositionAt(planet, system, planet.angle)
    const p1 = planetPositionAt(planet, system, planet.angle + deltaAngle)
    const d0 = Math.hypot(p0.x - system.x, p0.y - system.y, p0.z - system.z)
    const d1 = Math.hypot(p1.x - system.x, p1.y - system.y, p1.z - system.z)
    // The belt orbit is deliberately slightly elliptical: distance from the sun
    // breathes only by the eccentricity term, never drifts away.
    const eccentricityAllowance = (planet.orbitEllipse ?? 0) * planet.orbitRadius * 0.25 + 1e-4
    expect(Math.abs(d1 - d0)).toBeLessThan(eccentricityAllowance)
    expect(Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z)).toBeGreaterThan(1e-3)
    // Hover brake decays angular speed toward the 0.05x floor.
    let brake = 1
    const first = stepOrbitBrake(brake, true, 0.1)
    expect(first).toBeLessThan(brake)
    expect(omega * first).toBeLessThan(omega)
    for (let i = 0; i < 40; i += 1) {
      brake = stepOrbitBrake(brake, true, 0.1)
    }
    expect(brake).toBeCloseTo(0.05, 2)
    expect(stepOrbitBrake(0.05, false, 0.1)).toBeGreaterThan(0.05)
  })
})

describe('macro LOD coefficients', () => {
  it('aligns the raymarch volume center with 2D MAIN CORE under zoom 0.25 and pan', () => {
    const layout = sampleLayout()
    const camera = {
      quat: cosmosDefaultQuat(),
      zoom: 0.25,
      tx: 9,
      ty: -2.5,
      tz: 6,
      cx: 711,
      cy: 412,
      base: 6.72,
      camDist: cosmosCameraDistance(layout.galaxyRadius)
    }
    const hud = projectCosmosPoint(0, 0, 0, camera)
    const raymarch = webglVolumePixel(0, 0, 0, camera)
    expect(Math.hypot(raymarch.x - hud.x, raymarch.y - hud.y)).toBeLessThan(1)
  })

  it('is 0 at 0.75, 1 at 0.22 and ~0.99 at 0.25', () => {
    expect(galaxyMacroLod(1)).toBe(0)
    expect(galaxyMacroLod(0.75)).toBe(0)
    expect(galaxyMacroLod(0.22)).toBe(1)
    expect(galaxyMacroLod(0.25)).toBeGreaterThan(0.95)
    expect(galaxyMacroLod(0.25)).toBeLessThan(1)
    expect(galaxyMacroLod(0.5)).toBeGreaterThan(0)
    expect(galaxyMacroLod(0.5)).toBeLessThan(1)
  })
})

describe('clean view HUD recovery', () => {
  it('returns true for O/o/Esc only while the HUD is hidden', () => {
    const key = (k: string, mods: Partial<KeyboardEvent> = {}) =>
      ({ key: k, ctrlKey: false, metaKey: false, altKey: false, ...mods }) as Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>
    expect(isHudRestoreKey(key('o'), false)).toBe(true)
    expect(isHudRestoreKey(key('O'), false)).toBe(true)
    expect(isHudRestoreKey(key('Escape'), false)).toBe(true)
    expect(isHudRestoreKey(key('o'), true)).toBe(false)
    expect(isHudRestoreKey(key('x'), false)).toBe(false)
    expect(isHudRestoreKey(key('o', { ctrlKey: true }), false)).toBe(false)
    expect(isHudRestoreKey(key('o', { metaKey: true }), false)).toBe(false)
    expect(isHudRestoreKey(key('o', { altKey: true }), false)).toBe(false)
  })
})

describe('astrolabe compass math', () => {
  it('reads the default 67° elevation view and orthonormal axes', () => {
    const quat = cosmosDefaultQuat()
    const orientation = cosmosOrientationDegrees(quat)
    expect(orientation.elevation).toBeCloseTo(67, 1)
    expect(orientation.azimuth).toBeCloseTo((-0.35 * 180) / Math.PI, 1)
    expect(orientation.roll).toBeCloseTo(0, 1)
    const axes = cosmosCompassAxes(quat)
    expect(axes.map(axis => axis.axis)).toEqual(['X', 'Y', 'Z'])
    for (const axis of axes) {
      expect(Math.hypot(axis.x, axis.y, axis.depth)).toBeCloseTo(1, 6)
    }
    const x = axes[0]!
    const y = axes[1]!
    const z = axes[2]!
    expect(x.x * y.x + x.y * y.y + x.depth * y.depth).toBeCloseTo(0, 6)
    expect(x.x * z.x + x.y * z.y + x.depth * z.depth).toBeCloseTo(0, 6)
    expect(y.x * z.x + y.y * z.y + y.depth * z.depth).toBeCloseTo(0, 6)
  })

  it('rotates the axis projection with the camera quaternion', () => {
    const base = cosmosDefaultQuat()
    const turned = quatNormalize(quatMultiply(quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2), base))
    const before = cosmosCompassAxes(base)[0]!
    const after = cosmosCompassAxes(turned)[0]!
    expect(Math.hypot(after.x - before.x, after.y - before.y, after.depth - before.depth)).toBeGreaterThan(0.2)
  })
})

describe('birth and death animations', () => {
  it('cascades births by 160ms and plans deaths', () => {
    const births = planBirthAnimations(['a.md', 'b.md', 'c.md'], 1000)
    expect(births['a.md']).toBe(1000)
    expect(births['b.md']).toBe(1000 + BIRTH_STAGGER_MS)
    expect(births['c.md']).toBe(1000 + 2 * BIRTH_STAGGER_MS)
    const deaths = planDeathAnimations(['gone.md'], 500)
    expect(deaths['gone.md']).toBe(500)
  })

  it('produces flash, ring, sparks then growth, and gentle reduced-motion fade', () => {
    const early = birthPhase(40, false)
    expect(early.active).toBe(true)
    expect(early.flash).toBeGreaterThan(0.5)
    expect(early.ring).toBeGreaterThan(0)
    expect(early.sparks).toBeGreaterThan(0)
    const mid = birthPhase(BIRTH_DURATION_MS * 0.7, false)
    expect(mid.starScale).toBeGreaterThan(0.9)
    expect(mid.flash).toBe(0)
    const late = birthPhase(BIRTH_DURATION_MS, false)
    expect(late.active).toBe(false)
    const reduced = birthPhase(40, true)
    expect(reduced.flash).toBe(0)
    expect(reduced.sparks).toBe(0)
    expect(reduced.starAlpha).toBeLessThan(1)
    const collapse = deathPhase(100, false)
    expect(collapse.collapse).toBeGreaterThan(0)
    const burst = deathPhase(400, false)
    expect(burst.burst).toBeGreaterThan(0)
    expect(burst.shards).toBeGreaterThan(0)
    const reducedDeath = deathPhase(100, true)
    expect(reducedDeath.burst).toBe(0)
    expect(reducedDeath.shards).toBe(0)
  })
})

describe('isotropic 3D sun spheres and rigid camera', () => {
  it('projects edge sun spheres as circles (bbox ratio 0.88..1.14) at all camera angles', () => {
    const layout = sampleLayout()
    const w = 1499
    const h = 827
    const quat0 = cosmosDefaultQuat()
    const frame = galaxyOverviewFrame(layout, w, h, quat0)
    const camDist = cosmosCameraDistance(layout.galaxyRadius)
    const edgeSun = layout.systems
      .filter(system => !system.isMain)
      .sort((a, b) => Math.hypot(b.x, b.z) - Math.hypot(a.x, a.z))[0]!
    const radius = edgeSun.sunRadius
    const sphere = buildGeodesicSphere(1).vertices
    const angles = [0, 30, 60, 90, 140, 210]
    for (const degrees of angles) {
      const rad = (degrees * Math.PI) / 180
      const quat = quatNormalize(quatMultiply(quatFromAxisAngle({ x: 0, y: 1, z: 0 }, rad), quat0))
      const camera = {
        quat,
        zoom: 1,
        tx: 0,
        ty: 0,
        tz: 0,
        cx: frame.cx,
        cy: frame.cy,
        base: frame.base,
        camDist
      }
      const points = sphere.map(vertex =>
        projectCosmosPoint(
          edgeSun.x + vertex.x * radius * 0.72,
          edgeSun.y + vertex.y * radius * 0.72,
          edgeSun.z + vertex.z * radius * 0.72,
          camera
        )
      )
      const xs = points.map(point => point.x)
      const ys = points.map(point => point.y)
      const bboxW = Math.max(...xs) - Math.min(...xs)
      const bboxH = Math.max(...ys) - Math.min(...ys)
      const ratio = bboxW / Math.max(1e-6, bboxH)
      expect(ratio).toBeGreaterThanOrEqual(0.88)
      expect(ratio).toBeLessThanOrEqual(1.14)
    }
  })

  it('keeps camDist fixed, basis orthonormal and far nodes away from the near plane over 360°', () => {
    const layout = sampleLayout()
    const w = 1499
    const h = 827
    const quat0 = cosmosDefaultQuat()
    const frame = galaxyOverviewFrame(layout, w, h, quat0)
    const camDist = cosmosCameraDistance(layout.galaxyRadius)
    expect(camDist).toBeGreaterThanOrEqual(layout.galaxyRadius * COSMOS_CAM_DISTANCE_FACTOR)
    expect(camDist).toBeGreaterThanOrEqual(layout.galaxyRadius * 2.6)
    expect(cosmosVerticalFovDegrees({ base: frame.base, zoom: 1, camDist }, h)).toBeGreaterThanOrEqual(38)
    expect(cosmosVerticalFovDegrees({ base: frame.base, zoom: 1, camDist }, h)).toBeLessThanOrEqual(45)
    const farSun = layout.systems
      .filter(system => !system.isMain)
      .sort((a, b) => Math.hypot(b.x, b.y, b.z) - Math.hypot(a.x, a.y, a.z))[0]!
    for (let degrees = 0; degrees <= 360; degrees += 15) {
      const quat = quatFromOrbit((degrees * Math.PI) / 180, (67 * Math.PI) / 180)
      const camera = { quat, zoom: 1, tx: 0, ty: 0, tz: 0, cx: frame.cx, cy: frame.cy, base: frame.base, camDist }
      const rig = cosmosCameraRig(camera)
      const distance = Math.hypot(
        rig.position.x - camera.tx,
        rig.position.y - camera.ty,
        rig.position.z - camera.tz
      )
      expect(distance).toBeCloseTo(camDist, 6)
      for (const vector of [rig.right, rig.up, rig.forward]) {
        expect(Math.hypot(vector.x, vector.y, vector.z)).toBeCloseTo(1, 6)
      }
      expect(rig.right.x * rig.up.x + rig.right.y * rig.up.y + rig.right.z * rig.up.z).toBeCloseTo(0, 6)
      expect(rig.right.x * rig.forward.x + rig.right.y * rig.forward.y + rig.right.z * rig.forward.z).toBeCloseTo(0, 6)
      const dx = farSun.x - rig.position.x
      const dy = farSun.y - rig.position.y
      const dz = farSun.z - rig.position.z
      const rz = dx * rig.forward.x + dy * rig.forward.y + dz * rig.forward.z
      expect(rz).toBeGreaterThan(0.25 * camDist)
      const projected = projectCosmosPoint(farSun.x, farSun.y, farSun.z, camera)
      expect(Number.isFinite(projected.x)).toBe(true)
    }
  })
})

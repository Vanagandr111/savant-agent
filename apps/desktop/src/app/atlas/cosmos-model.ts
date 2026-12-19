/**
 * Atlas multi-star galaxy model — clean-room layout for the native renderer.
 *
 * Every core is an autonomous star system: `_core` stays at the origin with a
 * wireframe geodesic globe, each sub-core gets its own sun on a wide spiral
 * orbit, and every note becomes a micro-star on a local orbit around its sun.
 * All geometry is deterministic and DOM-free so layout can be unit-tested.
 */

import { type AtlasCoreMeta } from '@/api/atlas'
import { type GraphEdge, type GraphNode, MAIN_CORE } from './graph-model'

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface GalaxyRing {
  id: string
  systemSlug: string
  category: string
  radius: number
  count: number
  incl: number
  phase: number
  ambient?: boolean
}

export interface GalaxyPlanet {
  node: GraphNode
  systemSlug: string
  ringId: string
  x: number
  y: number
  z: number
  size: number
  tint: string
  angle: number
}

export interface GalaxySystem {
  slug: string
  name: string
  isMain: boolean
  tint: string
  cool: boolean
  x: number
  y: number
  z: number
  sunRadius: number
  extent: number
  rings: GalaxyRing[]
  noteIds: string[]
}

export interface GalaxyDust {
  x: number
  y: number
  z: number
  size: number
  alpha: number
  cool: boolean
  systemSlug: string
}

export interface GalaxyBridge {
  from: Vec3
  to: Vec3
  kind: 'spine' | 'edge'
  sourceId?: string
  targetId?: string
  fromSystem: string
  toSystem: string
  lift: number
}

export interface GalaxyLayout {
  systems: GalaxySystem[]
  planets: GalaxyPlanet[]
  dust: GalaxyDust[]
  bridges: GalaxyBridge[]
  edges: GraphEdge[]
  byId: Map<string, GraphNode>
  systemByNodeId: Map<string, string>
  planetByNodeId: Map<string, GalaxyPlanet>
  adjacency: Map<string, Set<string>>
  maxExtent: number
  stats: { notes: number; links: number; systems: number }
}

export interface GalaxyCamera {
  yaw: number
  pitch: number
  zoom: number
  tx: number
  ty: number
  tz: number
  cx: number
  cy: number
  base: number
}

export interface GalaxyCameraTarget {
  tx: number
  ty: number
  tz: number
  zoom: number
  focusCore: string | null
}

export interface ProjectedPoint {
  x: number
  y: number
  scale: number
  depth: number
}

export interface GeodesicMesh {
  vertices: Vec3[]
  edges: Array<[number, number]>
}

export const COSMOS_MIN_ZOOM = 0.45
export const COSMOS_MAX_ZOOM = 5.8
export const COSMOS_DEFAULT_PITCH = 0.28
export const COSMOS_FOCAL = 11.5
export const IDLE_EDGE_ALPHA = 0.0
export const FOCUS_RAY_NEAR_ALPHA = 0.65
export const FOCUS_RAY_FAR_ALPHA = 0.15

const GOLDEN = 2.399963229728653
const TAU = Math.PI * 2
const MAX_POINTS_PER_RING_MAIN = 10
const MAX_POINTS_PER_RING_SUB = 7
const DUST_TOTAL = 2100

/** Calm system tints: warm sand, cold ice, muted mint, pale lavender, soft amber. */
const SUB_TINTS = ['#e6d3ac', '#b8d2e4', '#b6d4c0', '#cfc2e4', '#e4c9a6', '#d7c1ad']
const FALLBACK_CORE_TINTS = ['#e6d3ac', '#b8d2e4', '#b6d4c0', '#cfc2e4', '#e4c9a6']

export function hashString(value: string): number {
  let h = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x7feb352d)
  h ^= h >>> 15
  return (h >>> 0) / 4294967295
}

function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function gaussian(rand: () => number): number {
  const u = Math.max(1e-6, rand())
  const v = Math.max(1e-6, rand())
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function normalize(vector: Vec3): Vec3 {
  const length = Math.hypot(vector.x, vector.y, vector.z) || 1
  return { x: vector.x / length, y: vector.y / length, z: vector.z / length }
}

/** Subdivided icosahedron used for the main core's geodesic wireframe. */
export function buildGeodesicSphere(detail = 1): GeodesicMesh {
  const t = (1 + Math.sqrt(5)) / 2
  let vertices: Vec3[] = [
    [-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0],
    [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t],
    [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]
  ].map(([x, y, z]) => normalize({ x: x!, y: y!, z: z! }))
  let faces: Array<[number, number, number]> = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]
  ]

  for (let level = 0; level < detail; level += 1) {
    const midpointCache = new Map<string, number>()
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`
      const existing = midpointCache.get(key)
      if (existing !== undefined) {
        return existing
      }
      const pa = vertices[a]!
      const pb = vertices[b]!
      const index = vertices.length
      vertices.push(normalize({ x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2, z: (pa.z + pb.z) / 2 }))
      midpointCache.set(key, index)
      return index
    }
    const next: Array<[number, number, number]> = []
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b)
      const bc = midpoint(b, c)
      const ca = midpoint(c, a)
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca])
    }
    faces = next
  }

  const edges = new Map<string, [number, number]>()
  for (const [a, b, c] of faces) {
    for (const [from, to] of [[a, b], [b, c], [c, a]] as const) {
      const key = from < to ? `${from}:${to}` : `${to}:${from}`
      if (!edges.has(key)) {
        edges.set(key, from < to ? [from, to] : [to, from])
      }
    }
  }
  return { vertices, edges: [...edges.values()] }
}

export const GEODESIC_SPHERE = buildGeodesicSphere(1)

/** A point on a tilted local orbit, relative to the system sun. */
export function localOrbitPoint(ring: Pick<GalaxyRing, 'incl' | 'phase'>, angle: number, radius: number, localY = 0): Vec3 {
  const x0 = Math.cos(angle) * radius
  const z0 = Math.sin(angle) * radius
  const ci = Math.cos(ring.incl)
  const si = Math.sin(ring.incl)
  const y1 = localY * ci - z0 * si
  const z1 = localY * si + z0 * ci
  return { x: x0, y: y1, z: z1 }
}

function systemTint(slug: string, subIndex: number, meta: AtlasCoreMeta | undefined): string {
  const raw = meta?.color
  if (raw && /^#[0-9a-f]{3,8}$/i.test(raw) && slug === MAIN_CORE) {
    return raw
  }
  if (subIndex >= 0) {
    return SUB_TINTS[subIndex % SUB_TINTS.length]!
  }
  return FALLBACK_CORE_TINTS[Math.floor(hashString(slug) * FALLBACK_CORE_TINTS.length) % FALLBACK_CORE_TINTS.length]!
}

interface PendingRing extends GalaxyRing {
  nodes: GraphNode[]
}

interface PendingSystem extends Omit<GalaxySystem, 'x' | 'y' | 'z' | 'extent'> {
  rings: PendingRing[]
  extent: number
}

/** Compose the whole multi-star galaxy for the current graph payload. */
export function buildGalaxy(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  cores: readonly AtlasCoreMeta[]
): GalaxyLayout {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const metaBySlug = new Map(cores.map(core => [core.slug, core]))
  const noteNodes = nodes.filter(node => !node.is_core_hub && !node.unresolved)

  const activeSlugs = new Set<string>()
  for (const node of noteNodes) {
    if (node.core) {
      activeSlugs.add(node.core)
    }
  }
  for (const node of nodes) {
    if (node.is_core_hub && !node.unresolved && node.core) {
      activeSlugs.add(node.core)
    }
  }
  if (activeSlugs.size === 0) {
    activeSlugs.add(MAIN_CORE)
  }

  const orderedSlugs: string[] = []
  if (activeSlugs.has(MAIN_CORE)) {
    orderedSlugs.push(MAIN_CORE)
  }
  for (const core of cores) {
    if (core.slug !== MAIN_CORE && activeSlugs.has(core.slug) && !orderedSlugs.includes(core.slug)) {
      orderedSlugs.push(core.slug)
    }
  }
  for (const slug of activeSlugs) {
    if (!orderedSlugs.includes(slug)) {
      orderedSlugs.push(slug)
    }
  }

  const pending: PendingSystem[] = []
  let subIndex = 0
  for (const slug of orderedSlugs) {
    const isMain = slug === MAIN_CORE
    const meta = metaBySlug.get(slug)
    const tint = isMain ? '#edeae2' : systemTint(slug, subIndex++, meta)
    const cool = !isMain && subIndex % 2 === 0
    const sunRadius = isMain ? 0.26 : 0.16
    const sysNotes = noteNodes
      .filter(node => node.core === slug)
      .sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
    const categories = [...new Set(sysNotes.map(node => node.category || 'notes'))].sort()
    const rings: PendingRing[] = []
    const maxPerRing = isMain ? MAX_POINTS_PER_RING_MAIN : MAX_POINTS_PER_RING_SUB
    let ringOrder = 0
    for (const category of categories) {
      const members = sysNotes.filter(node => (node.category || 'notes') === category)
      for (let start = 0; start < members.length; start += maxPerRing) {
        const chunk = members.slice(start, start + maxPerRing)
        const id = `${slug}:${category}:${ringOrder}`
        const radius = (isMain ? 0.98 : 0.72) + ringOrder * (isMain ? 0.42 : 0.3)
        rings.push({
          id,
          systemSlug: slug,
          category,
          radius,
          count: chunk.length,
          incl: (hashString(`incl:${id}`) - 0.5) * 0.07,
          phase: hashString(`phase:${id}`) * TAU,
          nodes: chunk
        })
        ringOrder += 1
      }
    }
    if (rings.length === 0) {
      const id = `${slug}:ambient:0`
      rings.push({
        id,
        systemSlug: slug,
        category: 'ambient',
        radius: isMain ? 1.2 : 0.62,
        count: 0,
        incl: (hashString(`incl:${id}`) - 0.5) * 0.05,
        phase: hashString(`phase:${id}`) * TAU,
        ambient: true,
        nodes: []
      })
    }
    const maxRing = Math.max(...rings.map(ring => ring.radius), sunRadius * 2)
    const extent = maxRing * 1.13 + 0.38
    pending.push({
      slug,
      name: meta?.name || (isMain ? 'Main core' : slug),
      isMain,
      tint,
      cool,
      sunRadius,
      rings,
      noteIds: sysNotes.map(node => node.id),
      extent
    })
  }

  // Place the main system at the origin; put every sub-core sun on a wide
  // golden-angle spiral, rejecting candidates whose orbital envelopes overlap.
  const main = pending.find(system => system.isMain) ?? pending[0]!
  const placed: Array<{ x: number; z: number; extent: number }> = [{ x: 0, z: 0, extent: main.extent }]
  const systems: GalaxySystem[] = []
  const systemPositions = new Map<string, Vec3>()
  for (const system of pending) {
    if (system.isMain) {
      systemPositions.set(system.slug, { x: 0, y: 0, z: 0 })
      continue
    }
    const order = orderedSlugs.indexOf(system.slug)
    const baseAngle = 0.48 + (order - (pending[0]?.isMain ? 1 : 0)) * GOLDEN + (hashString(`arm:${system.slug}`) - 0.5) * 0.55
    let distance = Math.max(1.8, main.extent + system.extent + 1.95)
    let angle = baseAngle
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const candidate = { x: Math.cos(angle) * distance, z: Math.sin(angle) * distance }
      const clear = placed.every(other => Math.hypot(candidate.x - other.x, candidate.z - other.z) > other.extent + system.extent + 0.95)
      if (clear) {
        break
      }
      distance += 0.55
      angle += 0.09
    }
    const position = { x: Math.cos(angle) * distance, y: 0, z: Math.sin(angle) * distance }
    systemPositions.set(system.slug, position)
    placed.push({ x: position.x, z: position.z, extent: system.extent })
  }

  const planets: GalaxyPlanet[] = []
  const dust: GalaxyDust[] = []
  const ringDustWeights: Array<{ system: PendingSystem; ring: PendingRing; weight: number }> = []
  const rand = seeded(0x7a11e57)
  const planetByNodeId = new Map<string, GalaxyPlanet>()
  const systemByNodeId = new Map<string, string>()

  for (const system of pending) {
    const position = systemPositions.get(system.slug) ?? { x: 0, y: 0, z: 0 }
    const rings: GalaxyRing[] = []
    for (const ring of system.rings) {
      rings.push({
        id: ring.id,
        systemSlug: ring.systemSlug,
        category: ring.category,
        radius: ring.radius,
        count: ring.count,
        incl: ring.incl,
        phase: ring.phase,
        ambient: ring.ambient
      })
      ringDustWeights.push({ system, ring, weight: ring.ambient ? 4 : Math.max(2, ring.count) })
      ring.nodes.forEach((node, index) => {
        const angle =
          ring.phase +
          ((index + 0.5) / Math.max(1, ring.nodes.length)) * TAU +
          (hashString(`angle:${node.id}`) - 0.5) * 0.24
        const radial = ring.radius * (1 + (hashString(`radial:${node.id}`) - 0.5) * 0.18)
        const localY = (hashString(`vertical:${node.id}`) - 0.5) * (0.07 + ring.radius * 0.08)
        const local = localOrbitPoint(ring, angle, radial, localY)
        const accessCount = Number((node as GraphNode & { access_count?: number }).access_count || 0)
        const weight = Math.log1p(Math.max(0, node.degree) + accessCount * 1.5)
        const normalized = Math.min(1, weight / Math.log1p(16))
        const size = 1.6 + 2.2 * normalized
        const planet: GalaxyPlanet = {
          node,
          systemSlug: system.slug,
          ringId: ring.id,
          x: position.x + local.x,
          y: position.y + local.y,
          z: position.z + local.z,
          size,
          tint: system.tint,
          angle
        }
        planets.push(planet)
        planetByNodeId.set(node.id, planet)
        systemByNodeId.set(node.id, system.slug)
      })
    }
    for (const noteId of system.noteIds) {
      systemByNodeId.set(noteId, system.slug)
    }
    for (const hub of nodes) {
      if (hub.is_core_hub && hub.core === system.slug) {
        systemByNodeId.set(hub.id, system.slug)
      }
    }
    systems.push({
      slug: system.slug,
      name: system.name,
      isMain: system.isMain,
      tint: system.tint,
      cool: system.cool,
      x: position.x,
      y: position.y,
      z: position.z,
      sunRadius: system.sunRadius,
      extent: system.extent,
      rings,
      noteIds: system.noteIds
    })
  }

  // Dust sparkles: Gaussian scatter around every ring, ~2100 total.
  const totalWeight = ringDustWeights.reduce((sum, item) => sum + item.weight, 0) || 1
  for (const item of ringDustWeights) {
    const count = Math.max(12, Math.round((DUST_TOTAL * item.weight) / totalWeight))
    const sun = systemPositions.get(item.system.slug) ?? { x: 0, y: 0, z: 0 }
    const sigma = 0.025 + item.ring.radius * 0.032
    for (let index = 0; index < count; index += 1) {
      const radius = Math.max(item.system.sunRadius * 1.4, item.ring.radius + gaussian(rand) * sigma)
      const angle = rand() * TAU
      const localY = gaussian(rand) * (0.032 + item.ring.radius * 0.04)
      const local = localOrbitPoint(item.ring, angle, radius, localY)
      dust.push({
        x: sun.x + local.x,
        y: sun.y + local.y,
        z: sun.z + local.z,
        size: 0.62 + rand() * 0.88,
        alpha: 0.08 + rand() * 0.37,
        cool: item.system.cool ? rand() > 0.4 : rand() > 0.86,
        systemSlug: item.system.slug
      })
    }
  }

  // Structural spines from the main sun to each sub-core sun, plus every
  // cross-core wikilink as a soft curved bridge.
  const bridges: GalaxyBridge[] = []
  const mainSystem = systems.find(system => system.isMain)
  if (mainSystem) {
    for (const system of systems) {
      if (system.isMain) {
        continue
      }
      bridges.push({
        from: { x: mainSystem.x, y: mainSystem.y, z: mainSystem.z },
        to: { x: system.x, y: system.y, z: system.z },
        kind: 'spine',
        fromSystem: mainSystem.slug,
        toSystem: system.slug,
        lift: 0.35 + hashString(`spine:${system.slug}`) * 0.4
      })
    }
  }
  for (const edge of edges) {
    if (edge.unresolved) {
      continue
    }
    const from = planetByNodeId.get(edge.source)
    const to = planetByNodeId.get(edge.target)
    const sourceSystem = systemByNodeId.get(edge.source)
    const targetSystem = systemByNodeId.get(edge.target)
    if (!sourceSystem || !targetSystem || sourceSystem === targetSystem) {
      continue
    }
    if (!from && !to) {
      continue
    }
    const fromPos = from ? { x: from.x, y: from.y, z: from.z } : systemPositions.get(sourceSystem) ?? { x: 0, y: 0, z: 0 }
    const toPos = to ? { x: to.x, y: to.y, z: to.z } : systemPositions.get(targetSystem) ?? { x: 0, y: 0, z: 0 }
    bridges.push({
      from: fromPos,
      to: toPos,
      kind: 'edge',
      sourceId: edge.source,
      targetId: edge.target,
      fromSystem: sourceSystem,
      toSystem: targetSystem,
      lift: 0.2 + hashString(`bridge:${edge.source}:${edge.target}`) * 0.3
    })
  }

  const adjacency = new Map<string, Set<string>>()
  for (const edge of edges) {
    if (edge.unresolved) {
      continue
    }
    if (!adjacency.has(edge.source)) {
      adjacency.set(edge.source, new Set())
    }
    if (!adjacency.has(edge.target)) {
      adjacency.set(edge.target, new Set())
    }
    adjacency.get(edge.source)!.add(edge.target)
    adjacency.get(edge.target)!.add(edge.source)
  }

  let maxExtent = main.extent
  for (const system of systems) {
    maxExtent = Math.max(maxExtent, Math.hypot(system.x, system.y, system.z) + system.extent)
  }
  const validEdges = edges.filter(edge => !edge.unresolved)
  return {
    systems,
    planets,
    dust,
    bridges,
    edges: [...edges],
    byId,
    systemByNodeId,
    planetByNodeId,
    adjacency,
    maxExtent,
    stats: { notes: noteNodes.length, links: validEdges.length, systems: systems.length }
  }
}

/** Fit the whole galaxy inside the canvas; camera target zoom is relative to this. */
export function galaxyBaseScale(layout: Pick<GalaxyLayout, 'maxExtent'>, width: number, height: number): number {
  const extent = Math.max(2.8, layout.maxExtent)
  return Math.min(width / (extent * 2.35), height / (extent * 1.3)) * 1.25
}

export function cameraTargetForOverview(): GalaxyCameraTarget {
  return { tx: 0, ty: 0, tz: 0, zoom: 1, focusCore: null }
}

export function cameraTargetForSystem(
  layout: Pick<GalaxyLayout, 'systems' | 'maxExtent'>,
  slug: string | null | undefined,
  width: number,
  height: number
): GalaxyCameraTarget {
  if (!slug) {
    return cameraTargetForOverview()
  }
  const system = layout.systems.find(item => item.slug === slug)
  if (!system) {
    return cameraTargetForOverview()
  }
  const base = Math.max(1, galaxyBaseScale(layout, width, height))
  const focusRadiusPx = Math.min(width, height) * 0.32
  const zoom = clamp(focusRadiusPx / (base * Math.max(0.72, system.extent) * 1.05), 1.05, 4.8)
  return { tx: system.x, ty: system.y, tz: system.z, zoom, focusCore: system.slug }
}

export function cameraTargetForNode(
  layout: Pick<GalaxyLayout, 'systems' | 'maxExtent' | 'planetByNodeId' | 'systemByNodeId'>,
  nodeId: string,
  width: number,
  height: number
): GalaxyCameraTarget {
  const planet = layout.planetByNodeId.get(nodeId)
  if (!planet) {
    return cameraTargetForSystem(layout, layout.systemByNodeId.get(nodeId), width, height)
  }
  const systemTarget = cameraTargetForSystem(layout, planet.systemSlug, width, height)
  const zoom = clamp(systemTarget.zoom * 1.45, 1.3, COSMOS_MAX_ZOOM)
  return { tx: planet.x, ty: planet.y, tz: planet.z, zoom, focusCore: planet.systemSlug }
}

/** Exponential approach used by the smooth galaxy/system camera flight. */
export function stepCameraValue(current: number, target: number, dt: number, stiffness = 5.2): number {
  const factor = 1 - Math.exp(-Math.max(0, dt) * stiffness)
  return current + (target - current) * factor
}

/** Crisp focus rays: only edges touching the focused node light up. */
export function incidentEdges(edges: readonly GraphEdge[], nodeId: string | null | undefined): GraphEdge[] {
  if (!nodeId) {
    return []
  }
  return edges.filter(edge => !edge.unresolved && (edge.source === nodeId || edge.target === nodeId))
}

/** Focused node plus its one-hop neighbours — everything else dims. */
export function focusNeighborIds(layout: Pick<GalaxyLayout, 'adjacency'>, nodeId: string | null | undefined): Set<string> {
  const result = new Set<string>()
  if (!nodeId) {
    return result
  }
  result.add(nodeId)
  for (const neighbor of layout.adjacency.get(nodeId) ?? []) {
    result.add(neighbor)
  }
  return result
}

/** Project one world point through the tilted galaxy camera. */
export function projectCosmosPoint(x: number, y: number, z: number, camera: GalaxyCamera): ProjectedPoint {
  const lx = x - camera.tx
  const ly = y - camera.ty
  const lz = z - camera.tz
  const cosY = Math.cos(camera.yaw)
  const sinY = Math.sin(camera.yaw)
  const cosP = Math.cos(camera.pitch)
  const sinP = Math.sin(camera.pitch)
  const xr = lx * cosY - lz * sinY
  const zr = lx * sinY + lz * cosY
  const yr = ly * cosP - zr * sinP
  const depth = ly * sinP + zr * cosP
  const persp = COSMOS_FOCAL / Math.max(2.5, COSMOS_FOCAL - depth)
  const scale = camera.base * camera.zoom * persp
  return {
    x: camera.cx + xr * scale,
    y: camera.cy + yr * scale,
    scale: camera.zoom * persp,
    depth
  }
}

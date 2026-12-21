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
import { starSizeMultiplier } from './star-size'

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface Quat {
  x: number
  y: number
  z: number
  w: number
}

export function quatNormalize(q: Quat): Quat {
  const len = Math.hypot(q.x, q.y, q.z, q.w) || 1
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len }
}

export function quatIdentity(): Quat {
  return { x: 0, y: 0, z: 0, w: 1 }
}

export function quatMultiply(a: Quat, b: Quat): Quat {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  }
}

export function quatFromAxisAngle(axis: Vec3, angle: number): Quat {
  const unit = normalize(axis)
  const half = angle / 2
  const s = Math.sin(half)
  return quatNormalize({ x: unit.x * s, y: unit.y * s, z: unit.z * s, w: Math.cos(half) })
}

export function quatRotate(q: Quat, v: Vec3): Vec3 {
  const tx = 2 * (q.y * v.z - q.z * v.y)
  const ty = 2 * (q.z * v.x - q.x * v.z)
  const tz = 2 * (q.x * v.y - q.y * v.x)
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx)
  }
}

/** Build a unit quaternion from camera basis columns: right, up, backward. */
export function quatFromBasis(right: Vec3, up: Vec3, backward: Vec3): Quat {
  const m00 = right.x
  const m10 = right.y
  const m20 = right.z
  const m01 = up.x
  const m11 = up.y
  const m21 = up.z
  const m02 = backward.x
  const m12 = backward.y
  const m22 = backward.z
  const trace = m00 + m11 + m22
  let q: Quat
  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2
    q = { w: 0.25 * s, x: (m21 - m12) / s, y: (m02 - m20) / s, z: (m10 - m01) / s }
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2
    q = { w: (m21 - m12) / s, x: 0.25 * s, y: (m01 + m10) / s, z: (m02 + m20) / s }
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2
    q = { w: (m02 - m20) / s, x: (m01 + m10) / s, y: 0.25 * s, z: (m12 + m21) / s }
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2
    q = { w: (m10 - m01) / s, x: (m02 + m20) / s, y: (m12 + m21) / s, z: 0.25 * s }
  }
  return quatNormalize(q)
}

export function quatBasis(q: Quat): { right: Vec3; up: Vec3; forward: Vec3; backward: Vec3 } {
  const unit = quatNormalize(q)
  const right = quatRotate(unit, { x: 1, y: 0, z: 0 })
  const up = quatRotate(unit, { x: 0, y: 1, z: 0 })
  const backward = quatRotate(unit, { x: 0, y: 0, z: 1 })
  return { right, up, backward, forward: { x: -backward.x, y: -backward.y, z: -backward.z } }
}

export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
  let from = quatNormalize(a)
  let to = quatNormalize(b)
  let dot = from.x * to.x + from.y * to.y + from.z * to.z + from.w * to.w
  if (dot < 0) {
    to = { x: -to.x, y: -to.y, z: -to.z, w: -to.w }
    dot = -dot
  }
  if (dot > 0.9995) {
    return quatNormalize({
      x: from.x + (to.x - from.x) * t,
      y: from.y + (to.y - from.y) * t,
      z: from.z + (to.z - from.z) * t,
      w: from.w + (to.w - from.w) * t
    })
  }
  const clamped = Math.min(1, Math.max(-1, dot))
  const theta = Math.acos(clamped)
  const sinTheta = Math.sin(theta)
  const wa = Math.sin((1 - t) * theta) / sinTheta
  const wb = Math.sin(t * theta) / sinTheta
  return quatNormalize({
    x: from.x * wa + to.x * wb,
    y: from.y * wa + to.y * wb,
    z: from.z * wa + to.z * wb,
    w: from.w * wa + to.w * wb
  })
}

export function quatAngleBetween(a: Quat, b: Quat): number {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w)
  return 2 * Math.acos(Math.min(1, dot))
}

/** Orbit orientation from azimuth and elevation (radians), looking at the target. */
export function quatFromOrbit(azimuth: number, elevation: number): Quat {
  const cosA = Math.cos(azimuth)
  const sinA = Math.sin(azimuth)
  const cosE = Math.cos(elevation)
  const sinE = Math.sin(elevation)
  const backward = { x: cosE * sinA, y: sinE, z: cosE * cosA }
  const right = { x: cosA, y: 0, z: -sinA }
  const up = {
    x: backward.y * right.z - backward.z * right.y,
    y: backward.z * right.x - backward.x * right.z,
    z: backward.x * right.y - backward.y * right.x
  }
  return quatFromBasis(right, up, backward)
}

/** Free local-axis trackball rotation (no pole limits): right-drag orbits, up/down tilts. */
export function dragCameraQuat(quat: Quat, dx: number, dy: number, sensitivity = 0.0055): Quat {
  const yaw = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, -dx * sensitivity)
  const pitch = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, dy * sensitivity)
  return quatNormalize(quatMultiply(quat, quatMultiply(pitch, yaw)))
}

export interface GalaxyRing {
  id: string
  systemSlug: string
  category: string
  radius: number
  count: number
  incl: number
  tiltX: number
  tiltZ: number
  phase: number
  /** Light orbital eccentricity: x radius is squeezed by (1 - ellipse). */
  ellipse?: number
  /** Radial gaussian spread of notes around the belt centre. */
  scatter?: number
  /** Vertical gaussian thickness of the belt. */
  vertical?: number
  /** Sparse outer belt beyond a dark gap (systems with 20+ notes). */
  secondBelt?: boolean
  angles?: number[]
  nodes?: GraphNode[]
  ambient?: boolean
}

export interface LocalBeltDust {
  systemSlug: string
  ringId: string
  angle: number
  radius: number
  orbitY: number
  tiltX: number
  tiltZ: number
  ellipse: number
  size: number
  alpha: number
  cool: boolean
}

export interface GalaxyPlanet {
  node: GraphNode
  systemSlug: string
  ringId: string
  x: number
  y: number
  z: number
  size: number
  brightness: number
  tint: string
  angle: number
  orbitRadius: number
  orbitY: number
  orbitTiltX: number
  orbitTiltZ: number
  orbitEllipse?: number
  baseAngle?: number
  angularSpeed: number
  meteor?: boolean
}

export const ORBIT_MIN_SPEED = 0.025
export const ORBIT_MAX_SPEED = 0.08
export const ORBIT_HOVER_BRAKE_FACTOR = 0.05

/** Differential meditative angular speed: inner orbits faster, outer slower. */
export function orbitAngularSpeed(radius: number): number {
  const r = Math.max(0.2, radius)
  return clamp(0.08 / Math.sqrt(Math.max(1, r / 0.72)), ORBIT_MIN_SPEED, ORBIT_MAX_SPEED)
}

/** Smooth hover/selection braking multiplier: approaches 0.05 when active, 1 otherwise. */
export function stepOrbitBrake(current: number, hovered: boolean, dt: number): number {
  const target = hovered ? ORBIT_HOVER_BRAKE_FACTOR : 1
  const factor = 1 - Math.exp(-Math.max(0, dt) * 6)
  return clamp(current + (target - current) * factor, ORBIT_HOVER_BRAKE_FACTOR, 1)
}

/** Current world position of a note on its tilted 3D orbit around its sun. */
export function planetPositionAt(
  planet: Pick<GalaxyPlanet, 'orbitRadius' | 'orbitY' | 'orbitTiltX' | 'orbitTiltZ'> & { orbitEllipse?: number },
  system: { x: number; y: number; z: number },
  angle: number
): Vec3 {
  const local = localOrbitPoint(
    { incl: 0, tiltX: planet.orbitTiltX, tiltZ: planet.orbitTiltZ, ellipse: planet.orbitEllipse ?? 0 },
    angle,
    planet.orbitRadius,
    planet.orbitY
  )
  return { x: system.x + local.x, y: system.y + local.y, z: system.z + local.z }
}

export interface SolarSpectral {
  code: 'M' | 'K' | 'G' | 'F/A' | 'B'
  className: string
  color: string
  radiusScale: number
  mass: number
  gravity: number
}

/** Spectral class is a pure function of the node count in one core. */
export function spectralClassForNotes(nodeCount: number): SolarSpectral {
  const count = Math.max(0, Math.floor(Number(nodeCount) || 0))
  if (count <= 5) {
    return { code: 'M', className: 'Красный карлик', color: '#d97862', radiusScale: 0.72, mass: 0.6, gravity: 0.55 }
  }
  if (count <= 20) {
    return { code: 'K', className: 'Оранжевый карлик', color: '#e8a368', radiusScale: 0.86, mass: 1.1, gravity: 0.72 }
  }
  if (count <= 55) {
    return { code: 'G', className: 'Жёлтый карлик', color: '#edd28a', radiusScale: 1.0, mass: 2.0, gravity: 1.0 }
  }
  if (count <= 115) {
    return { code: 'F/A', className: 'Белый гигант', color: '#eef0f6', radiusScale: 1.15, mass: 3.5, gravity: 1.45 }
  }
  return { code: 'B', className: 'Голубой гигант', color: '#9cc8ff', radiusScale: 1.3, mass: 6.0, gravity: 2.0 }
}

export function formatNoteCount(count: number): string {
  const n = Math.abs(Math.floor(count))
  const mod100 = n % 100
  const mod10 = n % 10
  let word = 'заметок'
  if (mod100 < 11 || mod100 > 14) {
    if (mod10 === 1) {
      word = 'заметка'
    } else if (mod10 >= 2 && mod10 <= 4) {
      word = 'заметки'
    }
  }
  return `${n} ${word}`
}

export function solarTooltip(
  system: Pick<GalaxySystem, 'name' | 'isMain' | 'spectral' | 'nodeCount'>
): string {
  const title = system.isMain ? 'MAIN CORE' : system.name.toUpperCase()
  const detail = system.isMain
    ? `Ядро галактики · ${formatNoteCount(system.nodeCount)}`
    : `${system.spectral.className} (${system.spectral.code}) · ${formatNoteCount(system.nodeCount)}`
  return `${title}\n${detail}`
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
  spectral: SolarSpectral
  nodeCount: number
  mass: number
  gravity: number
  spiralArms?: number
  spiralShape?: { arms: number; maxRadius: number; phase: number; twist: number; tiltX: number; tiltZ: number }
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
  localDust: LocalBeltDust[]
  bridges: GalaxyBridge[]
  edges: GraphEdge[]
  byId: Map<string, GraphNode>
  systemByNodeId: Map<string, string>
  planetByNodeId: Map<string, GalaxyPlanet>
  adjacency: Map<string, Set<string>>
  maxExtent: number
  galaxyRadius: number
  stats: { notes: number; links: number; systems: number }
}

export interface GalaxyCamera {
  quat: Quat
  zoom: number
  tx: number
  ty: number
  tz: number
  cx: number
  cy: number
  base: number
  /** Camera distance from target; Q(galaxyRadius*2.6) on the galaxy view. */
  camDist?: number
}

export interface GalaxyCameraTarget {
  tx: number
  ty: number
  tz: number
  zoom: number
  focusCore: string | null
  /** When set, the camera slerps to this orientation; null/undefined keeps free look. */
  quat?: Quat | null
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

export const COSMOS_MIN_ZOOM = 0.22
export const COSMOS_MAX_ZOOM = 80
export const COSMOS_SYSTEM_MAX_ZOOM = 32
export const COSMOS_FOCAL = 11.5
/** Camera distance is proportional to galaxyRadius: rigid orbit, no near-plane blowups. */
export const COSMOS_CAM_DISTANCE_FACTOR = 2.6
/** Comfortable tele/standard vertical field of view for the galaxy overview. */
export const COSMOS_VERTICAL_FOV = (40 * Math.PI) / 180
export function cosmosCameraDistance(galaxyRadius: number): number {
  return Math.max(COSMOS_FOCAL, Math.max(0.001, galaxyRadius) * COSMOS_CAM_DISTANCE_FACTOR)
}

/** Soft sub-linear growth of note-node radii when zooming in (1.0 on overview, cap 1.85×). */
export function nodeZoomScale(zoom: number): number {
  return Math.min(1.85, Math.max(1, Math.pow(Math.max(1, zoom), 0.35)))
}

/** Hard cap on a sun's on-screen radius: MAIN CORE 34-46px, sub-cores 20-30px by spectral class. */
export function clampSunScreenRadius(rawRadius: number, isMain: boolean, radiusScale = 1): number {
  const maxSub = 20 + ((clamp(radiusScale, 0.72, 1.3) - 0.72) / (1.3 - 0.72)) * 10
  const maxRadius = isMain ? 40 : maxSub
  return clamp(rawRadius, 4.5, maxRadius)
}
/** Disk spacing factor relative to local system extents; effective galaxyRadius is ~1.56× previous. */
export const GALAXY_SPREAD = 3.2
/** Local solar-system scale: 2.01× more compact than the previous 1.85. */
export const LOCAL_ORBIT_SPREAD = 0.92
/** Sub-core suns stay legible after the disk expansion. */
const SUN_SPREAD = 1.55
/** Distance of a sub-core sun from the galactic core, in local extents (was 2.15). */
const SYSTEM_SPACING = (2.15 * GALAXY_SPREAD) / LOCAL_ORBIT_SPREAD
/** galaxyRadius = maxOuter × this factor (was 1.35). */
const DISK_RADIUS_FACTOR = 1.55
export const COSMOS_DEFAULT_AZIMUTH = -0.35
export const COSMOS_DEFAULT_ELEVATION = (67 * Math.PI) / 180

/** Default opening/recenter view: high above the galaxy plane, looking down. */
export function cosmosDefaultQuat(): Quat {
  return quatFromOrbit(COSMOS_DEFAULT_AZIMUTH, COSMOS_DEFAULT_ELEVATION)
}
export const IDLE_EDGE_ALPHA = 0.0
export const FOCUS_RAY_NEAR_ALPHA = 0.65
export const FOCUS_RAY_FAR_ALPHA = 0.15

const GOLDEN = 2.399963229728653
const TAU = Math.PI * 2
const MAX_POINTS_PER_RING_MAIN = 12
const MAX_POINTS_PER_RING_SUB = 26
const DUST_TOTAL = 2100
export const GALAXY_ARM_COUNT = 5
/** Phase coefficient shared with GALAXY_VOLUME_FRAGMENT: arm angle = (TWIST/COUNT) * ln(r/R + 0.085). */
export const GALAXY_ARM_TWIST = 9.0
export const GALAXY_SPUR_COUNT = 6
export const GALAXY_SPUR_TWIST = 6.8

/** Shared concentric shells per system: small 2-3, medium 4-6, large 6-9. */
export function sharedOrbitCount(noteCount: number): number {
  if (noteCount <= 3) {
    return 1
  }
  if (noteCount <= 6) {
    return 2
  }
  if (noteCount <= 15) {
    return 3
  }
  if (noteCount <= 28) {
    return 4
  }
  if (noteCount <= 48) {
    return 5
  }
  if (noteCount <= 70) {
    return 6
  }
  if (noteCount <= 95) {
    return 6
  }
  if (noteCount <= 135) {
    return 7
  }
  if (noteCount <= 210) {
    return 8
  }
  return 9
}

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

/** Smooth lat-long wireframe globe: meridians and parallels (no D20 faces). */
export function buildLatLongSphere(latBands = 8, lonCount = 14): GeodesicMesh {
  const vertices: Vec3[] = []
  const edges: Array<[number, number]> = []
  const rings: number[][] = []
  const top = vertices.push({ x: 0, y: 1, z: 0 }) - 1
  for (let lat = 1; lat < latBands; lat += 1) {
    const phi = -Math.PI / 2 + (Math.PI * lat) / latBands
    const ring: number[] = []
    for (let lon = 0; lon < lonCount; lon += 1) {
      const theta = (Math.PI * 2 * lon) / lonCount
      ring.push(vertices.push({ x: Math.cos(phi) * Math.cos(theta), y: Math.sin(phi), z: Math.cos(phi) * Math.sin(theta) }) - 1)
    }
    rings.push(ring)
  }
  const bottom = vertices.push({ x: 0, y: -1, z: 0 }) - 1
  for (const ring of rings) {
    for (let lon = 0; lon < lonCount; lon += 1) {
      const next = (lon + 1) % lonCount
      edges.push([ring[lon]!, ring[next]!])
    }
  }
  for (let r = 0; r < rings.length - 1; r += 1) {
    for (let lon = 0; lon < lonCount; lon += 1) {
      edges.push([rings[r]![lon]!, rings[r + 1]![lon]!])
    }
  }
  for (let lon = 0; lon < lonCount; lon += 1) {
    edges.push([top, rings[0]![lon]!])
    edges.push([rings[rings.length - 1]![lon]!, bottom])
  }
  return { vertices, edges }
}

export const GRID_SPHERE = buildLatLongSphere(8, 14)

/** A point on a 3D-tilted local orbit, relative to the system sun. */
export function localOrbitPoint(
  ring: Pick<GalaxyRing, 'incl'> & { tiltX?: number; tiltZ?: number; ellipse?: number },
  angle: number,
  radius: number,
  localY = 0
): Vec3 {
  const ellipse = ring.ellipse ?? 0
  const x0 = Math.cos(angle) * radius * (1 - ellipse)
  const z0 = Math.sin(angle) * radius
  const tx = ring.tiltX ?? ring.incl
  const tz = ring.tiltZ ?? 0
  const cx = Math.cos(tx)
  const sx = Math.sin(tx)
  const y1 = localY * cx - z0 * sx
  const z1 = localY * sx + z0 * cx
  const cz = Math.cos(tz)
  const sz = Math.sin(tz)
  return { x: x0 * cz - y1 * sz, y: x0 * sz + y1 * cz, z: z1 }
}

interface PendingRing extends GalaxyRing {
  nodes: GraphNode[]
}

interface PendingSystem extends Omit<GalaxySystem, 'x' | 'y' | 'z' | 'extent'> {
  rings: PendingRing[]
  extent: number
  spiral?: { arms: number; maxRadius: number; phase: number; twist: number; tiltX: number; tiltZ: number }
}

const SPIRAL_THRESHOLD = 40

/** Compose the whole multi-star galaxy for the current graph payload. */
export function buildGalaxy(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  cores: readonly AtlasCoreMeta[],
  options: { ringTilt?: number } = {}
): GalaxyLayout {
  const tiltFactor = options.ringTilt ?? 1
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
  for (const slug of orderedSlugs) {
    const isMain = slug === MAIN_CORE
    const meta = metaBySlug.get(slug)
    const sysNotes = noteNodes
      .filter(node => node.core === slug && Number(node.degree || 0) > 0)
      .sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
    const spectral = spectralClassForNotes(sysNotes.length)
    const tint = isMain ? '#edeae2' : spectral.color
    const cool = !isMain && (spectral.code === 'F/A' || spectral.code === 'B')
    const sunRadius = (isMain ? 0.26 : 0.18) * SUN_SPREAD * (isMain ? 1 : spectral.radiusScale)
    const localRingSpread = LOCAL_ORBIT_SPREAD * (isMain ? 1 : spectral.radiusScale)
    const rings: PendingRing[] = []
    const useSpiral = false
    // Each sub-core owns its own 3D orbital plane: ±12°..24° in X and Z.
    const systemTiltX = isMain
      ? 0
      : (hashString(`systemtiltx:${slug}`) > 0.5 ? 1 : -1) *
        ((14 + hashString(`systemtiltxmag:${slug}`) * 8) * tiltFactor * Math.PI) / 180
    const systemTiltZ = isMain
      ? 0
      : (hashString(`systemtiltz:${slug}`) > 0.5 ? 1 : -1) *
        ((14 + hashString(`systemtiltzmag:${slug}`) * 8) * tiltFactor * Math.PI) / 180
    if (!useSpiral) {
      if (sysNotes.length === 0) {
        const id = `${slug}:ambient:0`
        const tiltMagX = (8 + hashString(`tiltx:${id}`) * 12) * tiltFactor
        rings.push({
          id,
          systemSlug: slug,
          category: 'ambient',
          radius: (isMain ? 1.2 : 0.62) * localRingSpread,
          count: 0,
          incl: 0,
          tiltX: isMain
            ? (tiltMagX * (hashString(`signx:${id}`) > 0.5 ? 1 : -1) * Math.PI) / 180
            : systemTiltX + ((hashString(`signx:${id}`) > 0.5 ? 1 : -1) * (1 + hashString(`ringtx:${id}`)) * Math.PI) / 180,
          tiltZ: isMain
            ? ((8 + hashString(`tiltz:${id}`) * 12) * tiltFactor * (hashString(`signz:${id}`) > 0.5 ? 1 : -1) * Math.PI) / 180
            : systemTiltZ + ((hashString(`signz:${id}`) > 0.5 ? 1 : -1) * (1 + hashString(`ringtz:${id}`)) * Math.PI) / 180,
          phase: hashString(`phase:${id}`) * TAU,
          ambient: true,
          nodes: []
        })
      } else {
        // rho-network-inspired local system: wide tilted belts with gaussian
        // radial/vertical scatter, uneven clustered arcs and dark gaps, plus a
        // sparse outer SECOND BELT beyond a dark clearance for 20+ notes.
        const noteTotal = sysNotes.length
        const hasSecond = noteTotal >= 20
        const secondCount = hasSecond ? Math.max(3, Math.min(14, Math.round(noteTotal * 0.14))) : 0
        const mainNotes = hasSecond ? sysNotes.slice(0, noteTotal - secondCount) : sysNotes
        const outerNotes = hasSecond ? sysNotes.slice(noteTotal - secondCount) : []
        const totalShells = Math.min(sharedOrbitCount(noteTotal), noteTotal)
        const mainShells = hasSecond ? Math.max(2, totalShells - 1) : totalShells
        const baseRadius = (isMain ? 0.98 : 0.72) * localRingSpread
        const stepRadius = (isMain ? 0.42 : 0.3) * localRingSpread
        const radii = Array.from({ length: mainShells }, (_, order) => baseRadius + order * stepRadius)
        const totalRadius = radii.reduce((sum, radius) => sum + radius, 0)
        const rawCounts = radii.map(radius => (mainNotes.length * radius) / totalRadius)
        const counts = rawCounts.map(value => Math.floor(value))
        let remaining = mainNotes.length - counts.reduce((sum, value) => sum + value, 0)
        const fractions = rawCounts
          .map((value, order) => ({ order, fraction: value - Math.floor(value) }))
          .sort((a, b) => b.fraction - a.fraction || a.order - b.order)
        let extra = 0
        while (remaining > 0) {
          counts[fractions[extra % fractions.length]!.order] += 1
          remaining -= 1
          extra += 1
        }
        const arrangeAngles = (nodes: GraphNode[], id: string, phase: number): number[] => {
          // Cluster notes by category/folder into arcs separated by dark gaps;
          // inside an arc spacing is uneven (jitter), never uniform 2π/N.
          const clusterCount = nodes.length >= 12 ? 4 : nodes.length >= 6 ? 3 : nodes.length >= 3 ? 2 : 1
          const groups = new Map<string, GraphNode[]>()
          for (const node of nodes) {
            const folder = node.path.split('/').slice(0, -1).join('/')
            // Even when all notes share one folder, break the belt into a few
            // pseudo-clusters so real dark gaps appear between arcs.
            const cluster = Math.floor(hashString(`cluster:${id}:${node.id}`) * clusterCount)
            const key = `${node.category || 'notes'}|${folder}|c${cluster}`
            const list = groups.get(key)
            if (list) {
              // deterministic two-item swap to avoid boxed equal groups
              list.push(node)
            } else {
              groups.set(key, [node])
            }
          }
          const ordered = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
          const totalGap = Math.min(2.5, 0.55 * ordered.length)
          const available = TAU - totalGap
          const weightTotal = ordered.reduce((sum, [, list]) => sum + list.length + 0.9, 0)
          let cursor = phase + (hashString(`arc:${id}`) - 0.5) * 0.7
          const jitterRand = seeded(Math.floor(hashString(`jitter:${id}`) * 0xffffffff))
          const byNode = new Map<string, number>()
          ordered.forEach(([, list], groupIndex) => {
            const arc = available * ((list.length + 0.9) / weightTotal)
            const step = arc / Math.max(1, list.length)
            const jitterLimit = Math.min(0.085, step * 0.3)
            list.forEach((node, index) => {
              const jitter = clamp(gaussian(jitterRand) * jitterLimit * 0.7, -jitterLimit, jitterLimit)
              const theta = cursor + (index + 0.5) * step + jitter
              byNode.set(node.id, ((theta % TAU) + TAU) % TAU)
            })
            cursor += arc + (totalGap / Math.max(1, ordered.length)) * (0.55 + hashString(`gap:${id}:${groupIndex}`) * 0.9)
          })
          return nodes.map(node => byNode.get(node.id) ?? phase)
        }
        const basePhase = hashString(`phase:${slug}`) * TAU
        let cursor = 0
        radii.forEach((radius, order) => {
          const count = counts[order] ?? 0
          if (count <= 0) {
            return
          }
          const chunk = mainNotes.slice(cursor, cursor + count)
          cursor += count
          const id = `${slug}:belt:${order}`
          const tiltMagX = (24 + hashString(`tiltx:${id}`) * 18 + order * 3) * tiltFactor
          const tiltMagZ = (24 + hashString(`tiltz:${id}`) * 18 + order * 3) * tiltFactor
          const signX = hashString(`signx:${id}`) > 0.5 ? 1 : -1
          const signZ = hashString(`signz:${id}`) > 0.5 ? 1 : -1
          const phase = basePhase + order * 0.61
          rings.push({
            id,
            systemSlug: slug,
            category: 'orbits',
            radius,
            count,
            incl: 0,
            tiltX: isMain
              ? (signX * tiltMagX * Math.PI) / 180
              : systemTiltX + (signX * (5 + order * 1.8 + hashString(`ringtx:${id}`) * 2.5) * Math.PI) / 180,
            tiltZ: isMain
              ? (signZ * tiltMagZ * Math.PI) / 180
              : systemTiltZ + (signZ * (5 + order * 1.8 + hashString(`ringtz:${id}`) * 2.5) * Math.PI) / 180,
            phase,
            ellipse: 0.08 + hashString(`ellipse:${id}`) * 0.12,
            scatter: stepRadius * 0.36 * (0.85 + hashString(`scatter:${id}`) * 0.3),
            vertical: (0.18 + radius * 0.06) * localRingSpread,
            angles: arrangeAngles(chunk, id, phase),
            nodes: chunk
          })
        })
        if (hasSecond && outerNotes.length > 0) {
          const outerMain = radii[radii.length - 1] ?? baseRadius
          const gap = stepRadius * 0.85
          const beltWidth = stepRadius * 0.62
          const secondRadius = outerMain + gap + beltWidth * 0.5
          const id = `${slug}:second-belt`
          const phase = basePhase + mainShells * 0.61 + 0.37
          const tiltMagX = (26 + hashString(`tiltx:${id}`) * 18 + mainShells * 3) * tiltFactor
          const tiltMagZ = (26 + hashString(`tiltz:${id}`) * 18 + mainShells * 3) * tiltFactor
          const signX = hashString(`signx:${id}`) > 0.5 ? 1 : -1
          const signZ = hashString(`signz:${id}`) > 0.5 ? 1 : -1
          rings.push({
            id,
            systemSlug: slug,
            category: 'second-belt',
            secondBelt: true,
            radius: secondRadius,
            count: outerNotes.length,
            incl: 0,
            tiltX: isMain
              ? (signX * tiltMagX * Math.PI) / 180
              : systemTiltX + (signX * (2.4 + hashString(`ringtx:${id}`)) * Math.PI) / 180,
            tiltZ: isMain
              ? (signZ * tiltMagZ * Math.PI) / 180
              : systemTiltZ + (signZ * (2.4 + hashString(`ringtz:${id}`)) * Math.PI) / 180,
            phase,
            ellipse: 0.1 + hashString(`ellipse:${id}`) * 0.08,
            scatter: beltWidth * 0.5,
            vertical: (0.2 + secondRadius * 0.065) * localRingSpread,
            angles: arrangeAngles(outerNotes, id, phase),
            nodes: outerNotes
          })
        }
      }
    }
    const spiralMaxRadius = useSpiral ? (0.8 + Math.sqrt(sysNotes.length) * 0.14) * localRingSpread : 0
    const spiral = useSpiral
      ? {
          arms: sysNotes.length >= 100 ? 3 : 2,
          maxRadius: spiralMaxRadius,
          phase: hashString(`spiral:${slug}`) * TAU,
          twist: 1.15 + hashString(`twist:${slug}`) * 0.35,
          tiltX: isMain
            ? ((10 + hashString(`spiraltx:${slug}`) * 10) * tiltFactor * Math.PI) / 180
            : systemTiltX,
          tiltZ: isMain
            ? ((hashString(`spiraltz:${slug}`) - 0.5) * 12 * tiltFactor * Math.PI) / 180
            : systemTiltZ
        }
      : undefined
    const maxRing = useSpiral
      ? spiralMaxRadius
      : Math.max(...rings.map(ring => ring.radius), sunRadius * 2)
    const extent = maxRing * 1.13 + 0.38 * LOCAL_ORBIT_SPREAD
    pending.push({
      slug,
      name: meta?.name || (isMain ? 'Main core' : slug),
      isMain,
      tint,
      cool,
      sunRadius,
      rings,
      noteIds: sysNotes.map(node => node.id),
      spectral,
      nodeCount: sysNotes.length,
      mass: spectral.mass,
      gravity: spectral.gravity,
      extent,
      spiral
    })
  }

  // Compact local systems sit inside a wide disk: the sun spacing is decoupled
  // from the shrunk local extents, and galaxyRadius uses a 1.55× disk factor.
  const main = pending.find(system => system.isMain) ?? pending[0]!
  const subSystems = pending.filter(system => !system.isMain)
  const maxSubExtent = Math.max(main.extent, ...subSystems.map(system => system.extent))
  const baseArmRadius = maxSubExtent * SYSTEM_SPACING
  const systems: GalaxySystem[] = []
  const systemPositions = new Map<string, Vec3>()
  const horizontal = subSystems.map((system, index) => {
    const angle = (index / Math.max(1, subSystems.length)) * TAU + 0.45 + (hashString(`sector:${system.slug}`) - 0.5) * 0.14
    const distance = baseArmRadius * (0.88 + hashString(`radius:${system.slug}`) * 0.22)
    return { angle, distance }
  })
  let horizontalOuter = main.extent
  subSystems.forEach((system, index) => {
    const placement = horizontal[index]!
    horizontalOuter = Math.max(horizontalOuter, placement.distance + system.extent)
  })
  const radiusBase = Math.max(main.extent, horizontalOuter) * DISK_RADIUS_FACTOR
  let maxOuter = main.extent
  subSystems.forEach((system, index) => {
    const placement = horizontal[index]!
    // Alternating + / - vertical floors: adjacent sectors sit above and below the equator.
    const sign = index % 2 === 0 ? 1 : -1
    const elevator = radiusBase * (0.085 + hashString(`elevation:${system.slug}`) * 0.06)
    const position = {
      x: Math.cos(placement.angle) * placement.distance,
      y: sign * elevator,
      z: Math.sin(placement.angle) * placement.distance
    }
    systemPositions.set(system.slug, position)
    maxOuter = Math.max(maxOuter, Math.hypot(position.x, position.y, position.z) + system.extent)
  })
  systemPositions.set(main.slug, { x: 0, y: 0, z: 0 })
  const galaxyRadius = Math.max(main.extent, maxOuter) * DISK_RADIUS_FACTOR

  const planets: GalaxyPlanet[] = []
  const dust: GalaxyDust[] = []
  const localDust: LocalBeltDust[] = []
  const ringDustWeights: Array<{ system: PendingSystem; ring: PendingRing; weight: number }> = []
  const spiralDustWeights: Array<{
    system: PendingSystem
    spiral: NonNullable<PendingSystem['spiral']>
    weight: number
  }> = []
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
        tiltX: ring.tiltX,
        tiltZ: ring.tiltZ,
        phase: ring.phase,
        ellipse: ring.ellipse,
        scatter: ring.scatter,
        vertical: ring.vertical,
        secondBelt: ring.secondBelt,
        angles: ring.angles,
        nodes: ring.nodes,
        ambient: ring.ambient
      })
      ringDustWeights.push({ system, ring, weight: ring.ambient ? 4 : Math.max(2, ring.count) })
      ring.nodes.forEach((node, index) => {
        // Wide volumetric belt: uneven clustered phase, gaussian radial and
        // vertical scatter around the shell, same tilt/ellipse/omega per belt.
        const angle = ring.angles?.[index] ?? ring.phase + ((index + 0.5) / Math.max(1, ring.nodes.length)) * TAU
        const accessCount = Number((node as GraphNode & { access_count?: number }).access_count || 0)
        const weight = Math.log1p(Math.max(0, node.degree) + accessCount * 1.5)
        const normalized = Math.min(1, weight / Math.log1p(16))
        const scatterSigma = ring.scatter ?? 0
        const radial = Math.max(
          0.2,
          clamp(
            ring.radius + gaussian(rand) * scatterSigma,
            ring.radius - scatterSigma * 1.9,
            ring.radius + scatterSigma * 1.9
          )
        )
        const localY = gaussian(rand) * (ring.vertical ?? 0)
        const local = localOrbitPoint(ring, angle, radial, localY)
        const size = (0.9 + 1.0 * normalized) * starSizeMultiplier(node.size_bytes)
        const planet: GalaxyPlanet = {
          node,
          systemSlug: system.slug,
          ringId: ring.id,
          x: position.x + local.x,
          y: position.y + local.y,
          z: position.z + local.z,
          size,
          brightness: 0.22,
          tint: system.tint,
          angle,
          orbitRadius: radial,
          orbitY: localY,
          orbitTiltX: ring.tiltX ?? ring.incl,
          orbitTiltZ: ring.tiltZ ?? 0,
          orbitEllipse: ring.ellipse ?? 0,
          baseAngle: angle,
          angularSpeed: orbitAngularSpeed(ring.radius)
        }
        planets.push(planet)
        planetByNodeId.set(node.id, planet)
        systemByNodeId.set(node.id, system.slug)
      })
    }
    if (system.spiral) {
      const spiral = system.spiral
      const plane = { incl: 0, tiltX: spiral.tiltX, tiltZ: spiral.tiltZ }
      const members = system.noteIds.map(id => byId.get(id)).filter((node): node is GraphNode => Boolean(node))
      members.forEach((node, index) => {
        const t = (index + 0.5) / Math.max(1, members.length)
        const radial = spiral.maxRadius * (0.1 + 0.9 * Math.pow(t, 0.72))
        const arm = index % spiral.arms
        const scatter = gaussian(rand) * (0.09 + 0.08 * t)
        const angle = spiral.phase + arm * (TAU / spiral.arms) + radial * spiral.twist + scatter
        const localRadial = radial * (1 + gaussian(rand) * 0.06)
        const localY = gaussian(rand) * (0.035 + radial * 0.055)
        const local = localOrbitPoint(plane, angle, localRadial, localY)
        const accessCount = Number((node as GraphNode & { access_count?: number }).access_count || 0)
        const weight = Math.log1p(Math.max(0, node.degree) + accessCount * 1.5)
        const normalized = Math.min(1, weight / Math.log1p(16))
        const size = (0.9 + 1.0 * normalized) * starSizeMultiplier(node.size_bytes)
        const planet: GalaxyPlanet = {
          node,
          systemSlug: system.slug,
          ringId: `${system.slug}:spiral:${arm}`,
          x: position.x + local.x,
          y: position.y + local.y,
          z: position.z + local.z,
          size,
          brightness: 0.22,
          tint: system.tint,
          angle,
          orbitRadius: localRadial,
          orbitY: localY,
          orbitTiltX: spiral.tiltX,
          orbitTiltZ: spiral.tiltZ,
          angularSpeed: orbitAngularSpeed(localRadial)
        }
        planets.push(planet)
        planetByNodeId.set(node.id, planet)
        systemByNodeId.set(node.id, system.slug)
      })
      spiralDustWeights.push({ system, spiral, weight: Math.max(8, members.length * 1.35) })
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
      noteIds: system.noteIds,
      spectral: system.spectral,
      nodeCount: system.nodeCount,
      mass: system.mass,
      gravity: system.gravity,
      spiralArms: system.spiral?.arms,
      spiralShape: system.spiral
    })
  }

  // Place orphan notes (degree === 0) into a wide outer meteor belt instead of
  // local rings; they keep hover/search/click through the same planet map.
  const orphanNodes = noteNodes.filter(node => Number(node.degree || 0) <= 0)
  orphanNodes.forEach((node, index) => {
    const orbitAngle = (index / Math.max(1, orphanNodes.length)) * TAU + hashString(`meteor:${node.id}`) * 0.7
    const radius = galaxyRadius * (1.03 + hashString(`meteorr:${node.id}`) * 0.09)
    const x = Math.cos(orbitAngle) * radius
    const z = Math.sin(orbitAngle) * radius
    const y = (hashString(`meteory:${node.id}`) - 0.5) * 1.5
    const planet: GalaxyPlanet = {
      node,
      systemSlug: '__meteor__',
      ringId: 'meteor-belt',
      x,
      y,
      z,
      size: 1.1,
      brightness: 0.48,
      tint: '#8b8a86',
      angle: orbitAngle,
      orbitRadius: radius,
      orbitY: y,
      orbitTiltX: 0,
      orbitTiltZ: 0,
      angularSpeed: orbitAngularSpeed(radius),
      meteor: true
    }
    planets.push(planet)
    planetByNodeId.set(node.id, planet)
  })

  // Brightness hierarchy: 5% hubs, 20% mid, 75% quiet dust-like stars.
  const rankedPlanets = [...planets].sort(
    (a, b) => b.node.degree - a.node.degree || a.node.path.localeCompare(b.node.path)
  )
  const brightCount = Math.max(1, Math.ceil(rankedPlanets.length * 0.05))
  const midCount = Math.max(brightCount, Math.ceil(rankedPlanets.length * 0.25))
  rankedPlanets.forEach((planet, index) => {
    planet.brightness = index < brightCount ? 0.92 : index < midCount ? 0.6 : 0.34
  })

  // Local belt star dust: crisp 1-2 px grains inside each system's tilted belts
  // (and its sparse SECOND BELT), coloured ivory plus the system's spectral cool.
  for (const system of systems) {
    let systemBudget = 0
    for (const ring of system.rings) {
      if (ring.count <= 0 || ring.ambient) {
        continue
      }
      const perRing = ring.secondBelt
        ? clamp(Math.round(ring.count * 55 + 180), 220, 600)
        : clamp(Math.round(ring.count * 36 + 160), 170, 600)
      const budget = Math.min(perRing, 3000 - systemBudget)
      systemBudget += budget
      if (budget <= 0) {
        continue
      }
      const scatter = ring.scatter ?? 0.08
      const vertical = ring.vertical ?? 0.08
      const ringNodes = ring.nodes ?? []
      for (let index = 0; index < budget; index += 1) {
        const nearNode = ringNodes.length > 0 && rand() < 0.7
        let baseAngle: number
        let radius: number
        let orbitY: number
        if (nearNode) {
          const nodeIndex = Math.floor(rand() * ringNodes.length)
          const reference = planetByNodeId.get(ringNodes[nodeIndex]!.id)
          baseAngle = (reference?.angle ?? ring.phase) + gaussian(rand) * 0.16
          radius = (reference?.orbitRadius ?? ring.radius) + gaussian(rand) * scatter * 1.05
          orbitY = (reference?.orbitY ?? 0) + gaussian(rand) * vertical * 0.95
        } else {
          baseAngle = ring.phase + rand() * TAU + 0.26 * Math.sin(rand() * TAU * 3)
          radius = ring.radius + gaussian(rand) * scatter * 1.4
          orbitY = gaussian(rand) * vertical * 1.15
        }
        localDust.push({
          systemSlug: system.slug,
          ringId: ring.id,
          angle: ((baseAngle % TAU) + TAU) % TAU,
          radius: Math.max(system.sunRadius * 1.5, radius),
          orbitY,
          tiltX: ring.tiltX,
          tiltZ: ring.tiltZ,
          ellipse: ring.ellipse ?? 0,
          size: 1 + rand() * 1.2,
          alpha: (ring.secondBelt ? 0.38 : 0.48) + rand() * (ring.secondBelt ? 0.3 : 0.32),
          cool: rand() < 0.42
        })
      }
    }
  }

  // Global galaxy dust: wide loose spiral arms (3 arms) plus a dim inter-arm
  // field and darker gaps. No per-system spiral worms, no additive buildup.
  const diskRadius = galaxyRadius
  const minRadius = 0.55
  const dustBudget = Math.min(9000, Math.max(6000, noteNodes.length * 18))
  const nearestSystem = (x: number, z: number): string => {
    let best = main.slug
    let bestDistance = Number.POSITIVE_INFINITY
    for (const system of systems) {
      const distance = Math.hypot(system.x - x, system.z - z)
      if (distance < bestDistance) {
        bestDistance = distance
        best = system.slug
      }
    }
    return best
  }
  for (let index = 0; index < dustBudget; index += 1) {
    const inArm = rand() < 0.85
    let radius: number
    let angle: number
    let armFactor = 1
    const logRadius = (value: number) =>
      Math.log(value / Math.max(1, diskRadius) + 0.085)
    if (inArm) {
      radius = minRadius + (diskRadius - minRadius) * Math.pow(rand(), 0.8)
      const arm = Math.floor(rand() * GALAXY_ARM_COUNT)
      const width = 0.27 + 0.11 * (radius / Math.max(1, diskRadius))
      const asymmetry = 0.68 + 0.32 * (0.5 + 0.5 * Math.cos(arm * 2.4 + 0.6))
      // Match the volume shader's five log-spiral arms so dust stars sit on filaments.
      angle =
        (arm / GALAXY_ARM_COUNT) * TAU +
        (GALAXY_ARM_TWIST / GALAXY_ARM_COUNT) * logRadius(radius) +
        gaussian(rand) * width
      armFactor = 0.72 + 0.28 * asymmetry
    } else if (rand() < 0.4) {
      radius = minRadius + (diskRadius - minRadius) * Math.pow(rand(), 0.8)
      const spur = Math.floor(rand() * GALAXY_SPUR_COUNT)
      angle =
        (spur / GALAXY_SPUR_COUNT) * TAU +
        (GALAXY_SPUR_TWIST / GALAXY_SPUR_COUNT) * logRadius(radius) +
        gaussian(rand) * 0.14
      armFactor = 0.55
    } else {
      radius = minRadius + (diskRadius - minRadius) * Math.sqrt(rand())
      angle = rand() * TAU + gaussian(rand) * 0.25
      armFactor = 0.7
    }
    radius *= 1 + gaussian(rand) * 0.16
    const x = Math.cos(angle) * radius
    const z = Math.sin(angle) * radius
    // Thick dust disk: vertical scatter tracks the 3D sub-core layer (about ±0.2R).
    const y = gaussian(rand) * (0.18 + radius * 0.12)
    const tone = rand()
    const baseAlpha = tone < 0.75 ? 0.28 + rand() * 0.2 : tone < 0.95 ? 0.52 + rand() * 0.14 : 0.75 + rand() * 0.1
    const alpha = baseAlpha * armFactor
    const size = tone < 0.75 ? 0.6 + rand() * 0.5 : tone < 0.95 ? 0.8 + rand() * 0.45 : 0.95 + rand() * 0.45
    dust.push({
      x,
      y,
      z,
      size,
      alpha,
      cool: rand() > 0.18,
      systemSlug: nearestSystem(x, z)
    })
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
    localDust,
    bridges,
    edges: [...edges],
    byId,
    systemByNodeId,
    planetByNodeId,
    adjacency,
    maxExtent,
    galaxyRadius,
    stats: { notes: noteNodes.length, links: validEdges.length, systems: systems.length }
  }
}

/** Fit the whole galaxy inside the canvas; camera target zoom is relative to this. */
export function galaxyOverviewFrame(
  layout: Pick<GalaxyLayout, 'systems' | 'planets' | 'maxExtent' | 'galaxyRadius'>,
  width: number,
  height: number,
  quat: Quat
): { base: number; cx: number; cy: number } {
  const camDist = cosmosCameraDistance(layout.galaxyRadius || layout.maxExtent * 1.55)
  const probe: GalaxyCamera = {
    quat,
    zoom: 1,
    tx: 0,
    ty: 0,
    tz: 0,
    cx: 0,
    cy: 0,
    base: 1,
    camDist
  }
  let minX = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  const consider = (x: number, y: number, z: number) => {
    const point = projectCosmosPoint(x, y, z, probe)
    if (point.x < minX) minX = point.x
    if (point.x > maxX) maxX = point.x
    if (point.y < minY) minY = point.y
    if (point.y > maxY) maxY = point.y
  }
  for (const system of layout.systems) {
    consider(system.x, system.y, system.z)
  }
  for (const planet of layout.planets) {
    if (!planet.meteor) {
      consider(planet.x, planet.y, planet.z)
    }
  }
  if (!Number.isFinite(minX)) {
    return { base: galaxyBaseScale(layout, width, height), cx: width * 0.5, cy: height * 0.54 }
  }
  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)
  const fitBase = Math.min((width * 0.82) / spanX, (height * 0.82) / spanY)
  // Cap the scale so the effective vertical FOV stays ~40° instead of a telephoto crop.
  const fovBase = height / (2 * Math.tan(COSMOS_VERTICAL_FOV / 2) * camDist)
  const base = Math.min(fitBase, fovBase)
  const midX = (minX + maxX) / 2
  const midY = (minY + maxY) / 2
  return { base, cx: width * 0.5 - midX * base, cy: height * 0.5 - midY * base }
}

/** Effective vertical field of view in degrees for the current camera framing. */
export function cosmosVerticalFovDegrees(camera: Pick<GalaxyCamera, 'base' | 'zoom' | 'camDist'>, height: number): number {
  const camDist = camera.camDist && camera.camDist > 0 ? camera.camDist : COSMOS_FOCAL
  const focalPx = Math.max(1, camera.base * camera.zoom * camDist)
  return (2 * Math.atan(Math.max(1, height) / (2 * focalPx)) * 180) / Math.PI
}

/** Mono/LOD factor: 0 at zoom ≥0.75, 1 at zoom ≤0.22. */
export function galaxyMacroLod(zoom: number): number {
  if (zoom >= 0.75) {
    return 0
  }
  if (zoom <= 0.22) {
    return 1
  }
  const t = (0.75 - zoom) / (0.75 - 0.22)
  return t * t * (3 - 2 * t)
}

/** Camera orientation angles for the astrolabe compass readout. */
export function cosmosOrientationDegrees(quat: Quat): { elevation: number; azimuth: number; roll: number } {
  const basis = quatBasis(quat)
  const backward = basis.backward
  const elevation = (Math.asin(clamp(backward.y, -1, 1)) * 180) / Math.PI
  const azimuth = (Math.atan2(backward.x, backward.z) * 180) / Math.PI
  const roll = (Math.atan2(basis.right.y, basis.up.y) * 180) / Math.PI
  return { elevation, azimuth, roll }
}

/** Screen-space projection of world axes for the 3D astrolabe. */
export function cosmosCompassAxes(quat: Quat): Array<{ axis: 'X' | 'Y' | 'Z'; x: number; y: number; depth: number }> {
  const basis = quatBasis(quat)
  const axes: Array<{ axis: 'X' | 'Y' | 'Z'; vector: Vec3 }> = [
    { axis: 'X', vector: { x: 1, y: 0, z: 0 } },
    { axis: 'Y', vector: { x: 0, y: 1, z: 0 } },
    { axis: 'Z', vector: { x: 0, y: 0, z: 1 } }
  ]
  return axes.map(({ axis, vector }) => ({
    axis,
    x: vector.x * basis.right.x + vector.y * basis.right.y + vector.z * basis.right.z,
    y: -(vector.x * basis.up.x + vector.y * basis.up.y + vector.z * basis.up.z),
    depth: vector.x * basis.backward.x + vector.y * basis.backward.y + vector.z * basis.backward.z
  }))
}

/** Spiral plane haze fades out between 1.15× and 2.4× overview zoom. */
export function galaxyZoomFade(zoom: number): number {
  const t = Math.min(1, Math.max(0, (zoom - 1.15) / (2.4 - 1.15)))
  const smooth = t * t * (3 - 2 * t)
  return 1 - smooth
}

/** Slow living rotation; pauses while interacting, hovering, zoomed in or reduced-motion. */
export function galaxyRotationSpeed(zoom: number, interacting: boolean, reducedMotion: boolean): number {
  if (interacting || reducedMotion) {
    return 0
  }
  const zoomFactor = 1 - Math.min(1, Math.max(0, (zoom - 1) / 1.1))
  return 0.014 * zoomFactor
}

export function doubleClickCameraTarget(
  layout: Pick<GalaxyLayout, 'systems' | 'maxExtent' | 'planetByNodeId' | 'systemByNodeId'>,
  hit: { kind: 'node'; nodeId: string } | { kind: 'sun'; slug: string },
  width: number,
  height: number
): GalaxyCameraTarget {
  if (hit.kind === 'node') {
    return cameraTargetForNode(layout, hit.nodeId, width, height)
  }
  return cameraTargetForSystem(layout, hit.slug, width, height)
}

export function galaxyBaseScale(
  layout: Pick<GalaxyLayout, 'maxExtent'> & { galaxyRadius?: number },
  width: number,
  height: number
): number {
  const radius = layout.galaxyRadius || Math.max(2.8, layout.maxExtent) * 1.55
  const camDist = cosmosCameraDistance(radius)
  const fovBase = height / (2 * Math.tan(COSMOS_VERTICAL_FOV / 2) * camDist)
  const fitBase = Math.min((width * 0.82) / (Math.max(2.8, layout.maxExtent) * 2.2), height * 0.82)
  return Math.min(fitBase, fovBase)
}

export function cameraTargetForOverview(): GalaxyCameraTarget {
  return { tx: 0, ty: 0, tz: 0, zoom: 1, focusCore: null, quat: cosmosDefaultQuat() }
}

export function cameraTargetForSystem(
  layout: Pick<GalaxyLayout, 'systems' | 'maxExtent'> & { galaxyRadius?: number },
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
  const focusRadiusPx = Math.min(width, height) * 0.68
  const zoom = clamp(focusRadiusPx / (base * Math.max(0.72, system.extent) * 1.05), 1.05, COSMOS_SYSTEM_MAX_ZOOM)
  return { tx: system.x, ty: system.y, tz: system.z, zoom, focusCore: system.slug }
}

export function cameraTargetForNode(
  layout: Pick<GalaxyLayout, 'systems' | 'maxExtent' | 'planetByNodeId' | 'systemByNodeId'> & { galaxyRadius?: number },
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
export function panCameraTarget(
  target: { tx: number; ty: number; tz: number },
  dx: number,
  dy: number,
  camera: Pick<GalaxyCamera, 'quat' | 'base' | 'zoom'>
): { tx: number; ty: number; tz: number } {
  const scale = Math.max(0.12, camera.base * camera.zoom)
  const { right, up } = quatBasis(camera.quat)
  const wx = dx / scale
  const wy = dy / scale
  // Screen y is up-positive, so dragging down moves the camera target along +up.
  return {
    tx: target.tx - right.x * wx + up.x * wy,
    ty: target.ty + up.y * wy,
    tz: target.tz - right.z * wx + up.z * wy
  }
}

export interface CosmosCameraRig {
  position: Vec3
  right: Vec3
  up: Vec3
  forward: Vec3
  focal: number
}

/**
 * Real 3D camera rig built directly from the unit quaternion: right/up/forward
 * and camPos = target - forward * focal. Canvas 2D, WebGL dust and the volume
 * raymarch all consume this same basis.
 */
export function cosmosCameraRig(camera: GalaxyCamera): CosmosCameraRig {
  const basis = quatBasis(camera.quat)
  const focal = camera.camDist && camera.camDist > 0 ? camera.camDist : COSMOS_FOCAL
  return {
    position: {
      x: camera.tx - basis.forward.x * focal,
      y: camera.ty - basis.forward.y * focal,
      z: camera.tz - basis.forward.z * focal
    },
    right: basis.right,
    up: basis.up,
    forward: basis.forward,
    focal
  }
}

export function cosmosCameraRayDirection(camera: GalaxyCamera, px: number, py: number): Vec3 {
  const rig = cosmosCameraRig(camera)
  const inv = 1 / Math.max(0.0001, camera.base * camera.zoom)
  const sx = ((px - camera.cx) * inv) / rig.focal
  const sy = (-(py - camera.cy) * inv) / rig.focal
  const dx = rig.right.x * sx + rig.up.x * sy + rig.forward.x
  const dy = rig.right.y * sx + rig.up.y * sy + rig.forward.y
  const dz = rig.right.z * sx + rig.up.z * sy + rig.forward.z
  const len = Math.hypot(dx, dy, dz) || 1
  return { x: dx / len, y: dy / len, z: dz / len }
}

export function webglVolumePixel(
  x: number,
  y: number,
  z: number,
  camera: GalaxyCamera
): { x: number; y: number } {
  // Mirrors GALAXY_VOLUME_FRAGMENT ray construction: screen = (px - center)/(base*zoom),
  // rd = right*(screen.x/focal) + up*(screen.y/focal) + forward, with focal = camDist.
  const rig = cosmosCameraRig(camera)
  const dx = x - rig.position.x
  const dy = y - rig.position.y
  const dz = z - rig.position.z
  const forwardDist = dx * rig.forward.x + dy * rig.forward.y + dz * rig.forward.z
  if (forwardDist <= 0.0001) {
    return { x: Number.NaN, y: Number.NaN }
  }
  const xr = dx * rig.right.x + dy * rig.right.y + dz * rig.right.z
  const yr = dx * rig.up.x + dy * rig.up.y + dz * rig.up.z
  const scale = (rig.focal * camera.base * camera.zoom) / forwardDist
  return { x: camera.cx + xr * scale, y: camera.cy - yr * scale }
}

export function projectCosmosPoint(x: number, y: number, z: number, camera: GalaxyCamera): ProjectedPoint {
  const rig = cosmosCameraRig(camera)
  const rx = x - camera.tx
  const ry = y - camera.ty
  const rz = z - camera.tz
  const xr = rx * rig.right.x + ry * rig.right.y + rz * rig.right.z
  const yr = rx * rig.up.x + ry * rig.up.y + rz * rig.up.z
  const depth = -(rx * rig.forward.x + ry * rig.forward.y + rz * rig.forward.z)
  // rig.focal is the real camera distance (camDist), shared with WebGL.
  const persp = rig.focal / Math.max(2.5, rig.focal - depth)
  const scale = camera.base * camera.zoom * persp
  return {
    x: camera.cx + xr * scale,
    y: camera.cy - yr * scale,
    scale: camera.zoom * persp,
    depth
  }
}

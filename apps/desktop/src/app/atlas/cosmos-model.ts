/**
 * Native Atlas cosmos — deterministic 3D orbital layout and perspective math.
 *
 * Pure model (no DOM, no React): each Atlas core becomes an orbit, each note a
 * planet on that orbit, and the main core a central globe. The renderer only
 * projects and draws what this module decides, so a future WebGL/Rust backend
 * can reuse the same layout.
 */

import { type AtlasCoreMeta } from '@/api/atlas'
import { type GraphEdge, type GraphNode, MAIN_CORE } from './graph-model'

export interface CosmosOrbit {
  core: string
  name: string
  color: string
  radius: number
  notes: number
  index: number
  ambient?: boolean
}

export interface CosmosPlanet {
  node: GraphNode
  core: string
  color: string
  x: number
  y: number
  z: number
  size: number
  orbitIndex: number
  angle: number
}

export interface CosmosDust {
  x: number
  y: number
  z: number
  size: number
  alpha: number
  warm: boolean
}

export interface CosmosLayout {
  orbits: CosmosOrbit[]
  planets: CosmosPlanet[]
  dust: CosmosDust[]
  centerNode: GraphNode | null
  edges: GraphEdge[]
  coreColor: Record<string, string>
}

export interface CosmosCamera {
  yaw: number
  pitch: number
  zoom: number
  panX: number
  panY: number
  cx: number
  cy: number
  base: number
}

export interface ProjectedPoint {
  x: number
  y: number
  scale: number
  depth: number
}

export const COSMOS_MIN_ZOOM = 0.45
export const COSMOS_MAX_ZOOM = 3.2
export const COSMOS_DEFAULT_PITCH = 0.44
export const COSMOS_FOCAL = 10.5

const FALLBACK_COLORS = ['#e0b985', '#9fb6d8', '#d4a6c8', '#9fc7b4', '#d6c48f', '#b8a9df']
const GOLDEN = 2.399963229728653

/** Stable 0..1 hash for a string (deterministic planet/dust placement). */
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

function colorFor(core: string, meta: Map<string, AtlasCoreMeta>, order: string[]): string {
  const found = meta.get(core)?.color
  if (found && /^#[0-9a-f]{3,8}$/i.test(found)) {
    return found
  }
  const index = Math.max(0, order.indexOf(core))
  return FALLBACK_COLORS[index % FALLBACK_COLORS.length]!
}

/** Compose the orbital layout for the current filtered graph slice. */
export function buildCosmos(nodes: readonly GraphNode[], edges: readonly GraphEdge[], cores: readonly AtlasCoreMeta[]): CosmosLayout {
  const meta = new Map(cores.map(core => [core.slug, core]))
  const noteNodes = nodes.filter(node => !node.is_core_hub || node.unresolved)
  const hubs = nodes.filter(node => node.is_core_hub && !node.unresolved)
  const centerNode =
    hubs.find(node => node.core === MAIN_CORE) ??
    hubs.find(node => node.path === '_core/INDEX.md') ??
    hubs[0] ??
    null

  const noteCores = new Set(noteNodes.map(node => node.core))
  const orderedSlugs: string[] = []
  if (noteCores.has(MAIN_CORE)) {
    orderedSlugs.push(MAIN_CORE)
  }
  for (const core of cores) {
    if (core.slug !== MAIN_CORE && noteCores.has(core.slug) && !orderedSlugs.includes(core.slug)) {
      orderedSlugs.push(core.slug)
    }
  }
  for (const slug of noteCores) {
    if (!orderedSlugs.includes(slug)) {
      orderedSlugs.push(slug)
    }
  }

  const subCores = orderedSlugs.filter(slug => slug !== MAIN_CORE)
  const subCount = Math.max(1, subCores.length)
  const subSpacing = subCount > 4 ? Math.max(0.58, 3.3 / subCount) : 0.95
  let nextRadius = orderedSlugs.includes(MAIN_CORE) ? 2.25 : 1.85

  const orbits: CosmosOrbit[] = orderedSlugs.map((slug, index) => {
    const radius = slug === MAIN_CORE ? 1.55 : nextRadius
    if (slug !== MAIN_CORE) {
      nextRadius += subSpacing
    }
    const count = noteNodes.filter(node => node.core === slug).length
    const name = meta.get(slug)?.name || (slug === MAIN_CORE ? 'Main core' : slug)
    return {
      core: slug,
      name,
      color: colorFor(slug, meta, orderedSlugs),
      radius,
      notes: count,
      index
    }
  })

  // Even an empty vault is a living system: real core rings stay, and quiet
  // ambient belts fill the outer system so the cosmos never looks like a bare
  // dashboard. Ambient belts carry no nodes and no labels.
  if (orbits.length === 0) {
    const baseSlug = cores[0]?.slug ?? MAIN_CORE
    const baseName = cores[0]?.name ?? 'Atlas'
    orbits.push({
      core: baseSlug,
      name: baseName,
      color: colorFor(baseSlug, meta, [baseSlug]),
      radius: 1.55,
      notes: 0,
      index: 0
    })
    nextRadius = 2.35
  }
  while (orbits.length < 4) {
    orbits.push({
      core: `__ambient_${orbits.length}`,
      name: '',
      color: '#b9a98a',
      radius: nextRadius,
      notes: 0,
      index: orbits.length,
      ambient: true
    })
    nextRadius += 0.9
  }

  const planets: CosmosPlanet[] = []
  for (const orbit of orbits) {
    if (orbit.ambient) {
      continue
    }
    const members = noteNodes
      .filter(node => node.core === orbit.core)
      .sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title))
    members.forEach((node, index) => {
      const angle =
        ((index + 0.5) / Math.max(1, members.length)) * Math.PI * 2 +
        orbit.index * 0.52 +
        (hashString(`angle:${node.id}`) - 0.5) * 0.16
      const radial = orbit.radius + (hashString(`r:${node.id}`) - 0.5) * 0.08
      const y = (hashString(`y:${node.id}`) - 0.5) * (0.16 + orbit.index * 0.015)
      const size = node.unresolved
        ? 2.3
        : 3.1 + Math.min(5.6, Math.sqrt(Math.max(0, node.degree)) * 1.65) + (node.reviewed ? 0.5 : 0)
      planets.push({
        node,
        core: orbit.core,
        color: orbit.color,
        x: Math.cos(angle) * radial,
        y,
        z: Math.sin(angle) * radial,
        size,
        orbitIndex: orbit.index,
        angle
      })
    })
  }

  // Ambient dust belts: richer around real cores, plus quiet outer belts so an
  // empty vault still reads as a living system.
  const dust: CosmosDust[] = []
  const rand = seeded(0x51a7c0de)
  const belts = orbits.map(orbit => orbit.radius)
  const totalDust = 2200
  for (let index = 0; index < totalDust; index += 1) {
    const belt = belts[Math.floor(rand() * belts.length)]!
    const spread = 0.035 + belt * 0.012
    const radius = belt + (rand() - 0.5) * spread * 2
    const angle = rand() * Math.PI * 2 + (index % 7) * GOLDEN
    const thickness = 0.018 + radius * 0.018
    dust.push({
      x: Math.cos(angle) * radius,
      y: (rand() - 0.5) * thickness * 2,
      z: Math.sin(angle) * radius,
      size: 0.6 + rand() * 1.25,
      alpha: 0.22 + rand() * 0.52,
      warm: rand() > 0.12
    })
  }
  // A sparse cloud of stray particles between the belts keeps the sky organic.
  for (let index = 0; index < 90; index += 1) {
    const radius = 1.1 + rand() * 5.0
    const angle = rand() * Math.PI * 2
    dust.push({
      x: Math.cos(angle) * radius,
      y: (rand() - 0.5) * 1.5 * (radius / 5),
      z: Math.sin(angle) * radius,
      size: 0.4 + rand() * 0.85,
      alpha: 0.08 + rand() * 0.2,
      warm: true
    })
  }

  const coreColor: Record<string, string> = {}
  for (const orbit of orbits) {
    coreColor[orbit.core] = orbit.color
  }
  if (centerNode) {
    coreColor[MAIN_CORE] = colorFor(MAIN_CORE, meta, orderedSlugs)
  }

  return { orbits, planets, dust, centerNode, edges: [...edges], coreColor }
}

/** Project one 3D point through the tilted orbital camera. */
export function projectCosmosPoint(x: number, y: number, z: number, camera: CosmosCamera): ProjectedPoint {
  const cosY = Math.cos(camera.yaw)
  const sinY = Math.sin(camera.yaw)
  const cosP = Math.cos(camera.pitch)
  const sinP = Math.sin(camera.pitch)
  const xr = x * cosY - z * sinY
  const zr = x * sinY + z * cosY
  const yr = y * cosP - zr * sinP
  const depth = y * sinP + zr * cosP
  const persp = COSMOS_FOCAL / Math.max(2.5, COSMOS_FOCAL - depth)
  const scale = camera.base * camera.zoom * persp
  return {
    x: camera.cx + camera.panX + xr * scale,
    y: camera.cy + camera.panY + yr * scale,
    scale: camera.zoom * persp,
    depth
  }
}

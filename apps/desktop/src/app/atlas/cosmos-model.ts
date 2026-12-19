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
  incl: number
  asc: number
}

export interface CosmosNova {
  x: number
  y: number
  z: number
  size: number
  phase: number
  cool: boolean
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
  novas: CosmosNova[]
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
export const COSMOS_DEFAULT_PITCH = 0.36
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

/** Blend two hex colours; used to unify core hues into the warm star palette. */
export function mixHex(from: string, to: string, amount: number): string {
  const parse = (hex: string): [number, number, number] | null => {
    const clean = hex.trim()
    if (!clean.startsWith('#')) {
      return null
    }
    const raw = clean.slice(1)
    const full = raw.length === 3 ? raw.split('').map(char => char + char).join('') : raw.slice(0, 6)
    const value = Number.parseInt(full, 16)
    if (!Number.isFinite(value)) {
      return null
    }
    return [(value >> 16) & 255, (value >> 8) & 255, value & 255]
  }
  const a = parse(from)
  const b = parse(to)
  if (!a || !b) {
    return from
  }
  const k = Math.max(0, Math.min(1, amount))
  const channel = (index: number) => Math.round(a[index]! + (b[index]! - a[index]!) * k)
  return `#${[channel(0), channel(1), channel(2)].map(value => value.toString(16).padStart(2, '0')).join('')}`
}

/** A point on a tilted orbit in world space. */
export function orbitPoint(orbit: Pick<CosmosOrbit, 'incl' | 'asc'>, angle: number, radius: number, y = 0): { x: number; y: number; z: number } {
  const x0 = Math.cos(angle) * radius
  const z0 = Math.sin(angle) * radius
  const ci = Math.cos(orbit.incl)
  const si = Math.sin(orbit.incl)
  const ca = Math.cos(orbit.asc)
  const sa = Math.sin(orbit.asc)
  const y1 = y * ci - z0 * si
  const z1 = y * si + z0 * ci
  return { x: x0 * ca + z1 * sa, y: y1, z: -x0 * sa + z1 * ca }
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
    const count = noteNodes.filter(node => node.core === slug).length
    const baseRadius = slug === MAIN_CORE ? 1.55 : nextRadius
    const extra = Math.min(1.15, Math.max(0, count - 8) * 0.045)
    const radius = baseRadius + extra
    if (slug === MAIN_CORE) {
      nextRadius = Math.max(nextRadius, radius + subSpacing)
    } else {
      nextRadius = Math.max(nextRadius + subSpacing, radius + subSpacing)
    }
    const name = meta.get(slug)?.name || (slug === MAIN_CORE ? 'Main core' : slug)
    const incl =
      index === 0
        ? 0.026
        : (hashString(`incl:${slug}`) - 0.5) * 0.13 + (index % 2 === 0 ? 0.03 : -0.03)
    return {
      core: slug,
      name,
      color: colorFor(slug, meta, orderedSlugs),
      radius,
      notes: count,
      index,
      incl,
      asc: hashString(`asc:${slug}`) * Math.PI * 2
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
      index: 0,
      incl: 0.026,
      asc: 0
    })
    nextRadius = 2.35
  }
  while (orbits.length < 4) {
    const index = orbits.length
    orbits.push({
      core: `__ambient_${index}`,
      name: '',
      color: '#b9a98a',
      radius: nextRadius,
      notes: 0,
      index,
      ambient: true,
      incl: (hashString(`incl:ambient:${index}`) - 0.5) * 0.12,
      asc: hashString(`asc:ambient:${index}`) * Math.PI * 2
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
      const localY = (hashString(`y:${node.id}`) - 0.5) * (0.16 + orbit.index * 0.015)
      const size = node.unresolved
        ? 2.2
        : 2.7 + Math.min(5.8, Math.sqrt(Math.max(0, node.degree)) * 1.7) + (node.reviewed ? 0.6 : 0)
      const position = orbitPoint(orbit, angle, radial, localY)
      planets.push({
        node,
        core: orbit.core,
        color: orbit.color,
        x: position.x,
        y: position.y,
        z: position.z,
        size,
        orbitIndex: orbit.index,
        angle
      })
    })
  }

  // Dust belts: several thousand fine warm specks concentrated into thin
  // channels with organic clumps and a secondary belt, closer to a planetary
  // ring system than an evenly dotted line.
  const dust: CosmosDust[] = []
  const rand = seeded(0x51a7c0de)
  const totalDust = 7600
  for (let index = 0; index < totalDust; index += 1) {
    const beltIndex = Math.min(orbits.length - 1, Math.floor(Math.pow(rand(), 1.55) * orbits.length))
    const orbit = orbits[beltIndex]!
    const belt = orbit.radius
    const secondary = rand() < 0.36
    const secondaryOffset = secondary ? (0.065 + rand() * 0.05) * (rand() < 0.5 ? -1 : 1) : 0
    const spread = 0.026 + belt * 0.018 + (secondary ? 0.015 : 0)
    const radial = Math.max(0.35, belt + secondaryOffset + (rand() - 0.5) * spread * 2)
    const clumpCount = 2 + (beltIndex % 3)
    const clumpPhase = hashString(`clump:${orbit.core}`) * Math.PI * 2
    let angle = rand() * Math.PI * 2
    if (rand() < 0.56) {
      const clump = Math.floor(rand() * clumpCount)
      const center = clumpPhase + (clump / clumpCount) * Math.PI * 2
      angle = center + (rand() + rand() + rand() - 1.5) * 0.36
    }
    const thickness = 0.01 + radial * 0.012
    const localY = (rand() - 0.5) * thickness * 2
    const position = orbitPoint(orbit, angle, radial, localY)
    dust.push({
      x: position.x,
      y: position.y,
      z: position.z,
      size: 0.28 + Math.pow(rand(), 1.8) * 1.75,
      alpha: 0.14 + rand() * 0.46,
      warm: rand() > 0.045
    })
  }
  // Sparse stray dust between belts keeps the disk organic and airy.
  for (let index = 0; index < 180; index += 1) {
    const orbit = orbits[Math.floor(rand() * orbits.length)]!
    const radial = orbit.radius * (0.72 + rand() * 0.58)
    const angle = rand() * Math.PI * 2
    const localY = (rand() - 0.5) * 0.48 * (radial / 5)
    const position = orbitPoint(orbit, angle, radial, localY)
    dust.push({
      x: position.x,
      y: position.y,
      z: position.z,
      size: 0.35 + rand() * 0.85,
      alpha: 0.06 + rand() * 0.16,
      warm: true
    })
  }

  // A few subtle supernova beacons in the outer sea of the system.
  const novas: CosmosNova[] = []
  const novaRand = seeded(0x9e3779b9)
  for (let index = 0; index < 4; index += 1) {
    const angle = (index / 4) * Math.PI * 2 + novaRand() * 1.4
    const orbit = orbits[(index + 1) % orbits.length]!
    const radial = Math.max(3.4, orbit.radius + 0.6 + novaRand() * 1.2)
    const position = orbitPoint(orbit, angle, radial, (novaRand() - 0.5) * 0.9)
    novas.push({
      x: position.x,
      y: position.y,
      z: position.z,
      size: 1.2 + novaRand() * 1.1,
      phase: novaRand() * Math.PI * 2,
      cool: novaRand() > 0.86
    })
  }

  const coreColor: Record<string, string> = {}
  for (const orbit of orbits) {
    if (!orbit.ambient) {
      coreColor[orbit.core] = orbit.color
    }
  }
  if (centerNode) {
    coreColor[MAIN_CORE] = colorFor(MAIN_CORE, meta, orderedSlugs)
  }

  return { orbits, planets, dust, novas, centerNode, edges: [...edges], coreColor }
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

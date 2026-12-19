/**
 * Atlas multi-star cosmos renderer — clean-room Canvas 2D implementation.
 *
 * Scene: `_core` is a rotating geodesic wireframe globe at the origin; each
 * sub-core is its own sun on a wide galactic orbit with local note orbits,
 * micro dust belts and micro-star notes. Edges stay hidden at rest and fire
 * crisp focus rays only for the hovered/selected star. Two pre-rendered glow
 * sprites are the only per-node bloom source, keeping the frame loop cheap.
 */

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react'

import { useNavigate } from 'react-router'

import { getAtlasLogs, type AtlasCoreMeta } from '@/api/atlas'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import { type CometBody, createComet, type GravityMass, stepComet } from './comet-physics'
import { CosmosHud, type CosmosRecentItem, type CosmosTelemetry } from './cosmos-hud'
import {
  buildGalaxy,
  buildGeodesicSphere,
  cameraTargetForNode,
  cameraTargetForOverview,
  cameraTargetForSystem,
  COSMOS_DEFAULT_PITCH,
  COSMOS_MAX_ZOOM,
  COSMOS_MIN_ZOOM,
  FOCUS_RAY_FAR_ALPHA,
  FOCUS_RAY_NEAR_ALPHA,
  focusNeighborIds,
  galaxyBaseScale,
  GEODESIC_SPHERE,
  incidentEdges,
  localOrbitPoint,
  projectCosmosPoint,
  stepCameraValue,
  type GalaxyBridge,
  type GalaxyCamera,
  type GalaxyCameraTarget,
  type GalaxyPlanet,
  type GalaxyRing,
  type GalaxySystem,
  type ProjectedPoint,
  type Vec3
} from './cosmos-model'
import { type GraphEdge, type GraphNode } from './graph-model'
import type { BeltRenderer } from './cosmos-webgl'

export interface AtlasCosmosCanvasProps {
  nodes: GraphNode[]
  edges: GraphEdge[]
  cores: AtlasCoreMeta[]
  selectedId: string | null
  explorerCollapsed: boolean
  onSelectNode: (node: GraphNode | null) => void
  onOpen: (node: GraphNode) => void
  onFocusCore: (core: string) => void
  onClearSelection?: () => void
  guideFocus?: { type: 'node' | 'core' | 'none'; path: string; core: string } | null
  guideHighlights?: string[]
  /** One-shot camera flight request from the note tab ("В галактике"). */
  focusRequest?: { path: string; nonce: number } | null
  onCleanViewChange?: (clean: boolean) => void
  webglModule?: typeof import('./cosmos-webgl') | null
}

interface Size {
  w: number
  h: number
}

type HitTarget =
  | { kind: 'planet'; node: GraphNode; x: number; y: number; radius: number }
  | { kind: 'sun'; system: GalaxySystem; x: number; y: number; radius: number }

type Quality = 'high' | 'balanced' | 'performance'

const WARM = '#d8c79a'
const COOL = '#9fb2c8'
const BODY_WARM = '#e9d8ae'
const BODY_COOL = '#dfe7ea'
const BRIGHT_CORE = '#fff3d0'
const SELECT_COLOR = '#f2c879'
const TEXT_PRIMARY = '#e8e4da'
const TEXT_MUTED = '#66707a'
const ICOSAHEDRON = buildGeodesicSphere(0)
const TAU = Math.PI * 2

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function rgba(color: string, alpha: number): string {
  const value = color.trim()
  if (value.startsWith('#')) {
    const hex = value.slice(1)
    const full = hex.length === 3 ? hex.split('').map(char => char + char).join('') : hex.slice(0, 6)
    const number = Number.parseInt(full, 16)
    if (Number.isFinite(number)) {
      return `rgba(${(number >> 16) & 255}, ${(number >> 8) & 255}, ${number & 255}, ${alpha})`
    }
  }
  return `rgba(232, 228, 218, ${alpha})`
}

function dprFor(quality: Quality): number {
  const cap = quality === 'high' ? 2 : quality === 'balanced' ? 1.5 : 1
  return Math.min(cap, window.devicePixelRatio || 1)
}

function buildGlowSprite(rgb: string, size = 64): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (ctx) {
    const radius = size / 2
    const grad = ctx.createRadialGradient(radius, radius, 0, radius, radius, radius)
    grad.addColorStop(0, `rgba(${rgb}, 0.95)`)
    grad.addColorStop(0.16, `rgba(${rgb}, 0.62)`)
    grad.addColorStop(0.42, `rgba(${rgb}, 0.18)`)
    grad.addColorStop(1, `rgba(${rgb}, 0)`)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, size, size)
  }
  return canvas
}

function buildGalaxyBackground(width: number, height: number, dpr: number, rim: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * dpr))
  canvas.height = Math.max(1, Math.round(height * dpr))
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return canvas
  }
  ctx.scale(dpr, dpr)
  ctx.fillStyle = '#05070b'
  ctx.fillRect(0, 0, width, height)

  // Deep blue-graphite base: slightly lighter center, almost black rim.
  const base = ctx.createRadialGradient(width * 0.54, height * 0.5, 0, width * 0.54, height * 0.5, Math.max(width, height) * 0.72)
  base.addColorStop(0, '#0a1018')
  base.addColorStop(0.52, '#070b11')
  base.addColorStop(1, '#040609')
  ctx.fillStyle = base
  ctx.fillRect(0, 0, width, height)

  // Multi-layer Milky Way haze: cold graphite, deep indigo, dusty gold.
  ctx.save()
  ctx.globalCompositeOperation = 'screen'
  const bands: Array<[number, number, number, number, string, number]> = [
    [0.45, 0.42, 0.72, -0.42, '72, 102, 154', 0.72],
    [0.2, 0.8, 0.6, -0.36, '52, 60, 128', 0.65],
    [0.8, 0.26, 0.56, -0.46, '172, 134, 78', 0.55],
    [0.58, 0.86, 0.52, -0.34, '118, 92, 62', 0.48]
  ]
  for (const [cx, cy, radius, angle, rgb, alpha] of bands) {
    ctx.save()
    ctx.translate(cx * width, cy * height)
    ctx.rotate(angle)
    ctx.scale(1.5, 0.62)
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, radius * Math.max(width, height))
    grad.addColorStop(0, `rgba(${rgb}, ${alpha})`)
    grad.addColorStop(0.48, `rgba(${rgb}, ${alpha * 0.46})`)
    grad.addColorStop(1, `rgba(${rgb}, 0)`)
    ctx.fillStyle = grad
    ctx.fillRect(-radius * Math.max(width, height), -radius * Math.max(width, height), radius * Math.max(width, height) * 2, radius * Math.max(width, height) * 2)
    ctx.restore()
  }
  // Quiet blue-grey fog across the middle, warm olive-charcoal cloud top-right.
  const layers: Array<[number, number, number, string, number]> = [
    [0.34, 0.5, 0.56, '30, 44, 62', 0.44],
    [0.54, 0.32, 0.46, '25, 36, 54', 0.38],
    [0.86, 0.2, 0.42, '78, 68, 52', 0.42],
    [0.93, 0.34, 0.3, '58, 50, 38', 0.34],
    [0.58, 0.88, 0.55, '24, 28, 38', 0.3],
    [0.1, 0.84, 0.36, '18, 24, 36', 0.3]
  ]
  for (const [cx, cy, radius, rgb, alpha] of layers) {
    const grad = ctx.createRadialGradient(cx * width, cy * height, 0, cx * width, cy * height, radius * Math.max(width, height))
    grad.addColorStop(0, `rgba(${rgb}, ${alpha})`)
    grad.addColorStop(0.55, `rgba(${rgb}, ${alpha * 0.42})`)
    grad.addColorStop(1, `rgba(${rgb}, 0)`)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, width, height)
  }

  // Deep field stars — sparse and dim, leaving the interactive scene dominant.
  let seed = 0x1a2b3c4d
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  for (let index = 0; index < 620; index += 1) {
    const x = rand() * width
    const y = rand() * height
    const radius = 0.3 + rand() * 0.95
    const alpha = 0.12 + rand() * 0.42
    ctx.beginPath()
    ctx.fillStyle = rand() > 0.78 ? `rgba(159, 178, 200, ${alpha})` : `rgba(232, 228, 218, ${alpha})`
    ctx.arc(x, y, radius, 0, TAU)
    ctx.fill()
  }
  for (let index = 0; index < 7; index += 1) {
    const x = rand() * width
    const y = rand() * height
    const halo = ctx.createRadialGradient(x, y, 0, x, y, 4 + rand() * 5)
    halo.addColorStop(0, 'rgba(237, 234, 226, 0.28)')
    halo.addColorStop(1, 'rgba(237, 234, 226, 0)')
    ctx.fillStyle = halo
    ctx.fillRect(x - 12, y - 12, 24, 24)
    ctx.beginPath()
    ctx.fillStyle = 'rgba(246, 243, 236, 0.85)'
    ctx.arc(x, y, 0.7 + rand() * 0.5, 0, TAU)
    ctx.fill()
  }

  // Dark perimeter vignette keeps the eye inside the galaxy.
  ctx.restore()
  const rimStrength = clamp(rim / 100, 0, 1)
  const vignette = ctx.createRadialGradient(width * 0.5, height * 0.5, Math.min(width, height) * 0.3, width * 0.5, height * 0.5, Math.max(width, height) * 0.72)
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)')
  vignette.addColorStop(1, `rgba(0, 0, 0, ${0.18 + rimStrength * 0.66})`)
  ctx.fillStyle = vignette
  ctx.fillRect(0, 0, width, height)
  return canvas
}

function rotateY(point: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return { x: point.x * c - point.z * s, y: point.y, z: point.x * s + point.z * c }
}

function rotateX(point: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return { x: point.x, y: point.y * c - point.z * s, z: point.y * s + point.z * c }
}

function buildSparkline(timestamps: number[]): number[] {
  if (timestamps.length === 0) {
    return Array.from({ length: 12 }, () => 0)
  }
  const min = Math.min(...timestamps)
  const max = Math.max(...timestamps)
  const span = Math.max(1, max - min)
  const buckets = Array.from({ length: 12 }, () => 0)
  for (const timestamp of timestamps) {
    const index = Math.min(11, Math.floor(((timestamp - min) / span) * 12))
    buckets[index] += 1
  }
  return buckets
}

export function AtlasCosmosCanvas({
  nodes,
  edges,
  cores,
  selectedId,
  explorerCollapsed,
  onSelectNode,
  onOpen,
  onFocusCore,
  onClearSelection,
  guideFocus,
  guideHighlights,
  focusRequest,
  onCleanViewChange,
  webglModule
}: AtlasCosmosCanvasProps) {
  const { locale, t } = useI18n()
  const navigate = useNavigate()
  const copy = t.atlas
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const webglCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const webglRendererRef = useRef<BeltRenderer | null>(null)
  const backgroundRef = useRef<HTMLCanvasElement | null>(null)
  const spritesRef = useRef<{ warm: HTMLCanvasElement; cool: HTMLCanvasElement } | null>(null)
  const hitsRef = useRef<HitTarget[]>([])
  const [size, setSize] = useState<Size>({ w: 0, h: 0 })
  const sizeRef = useRef<Size>({ w: 0, h: 0 })
  const [query, setQuery] = useState('')
  const [showOrbits, setShowOrbits] = useState(true)
  const [showNames, setShowNames] = useState(true)
  const [tour, setTour] = useState(false)
  const [hudVisible, setHudVisible] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [quality, setQuality] = useState<Quality>('balanced')
  const [starDensity, setStarDensity] = useState(0.75)
  const [rim, setRim] = useState(70)
  const [ringTilt, setRingTilt] = useState(100)
  const [glow, setGlow] = useState(100)
  const [linkLines, setLinkLines] = useState(60)
  const [comets, setComets] = useState(true)
  const [hideSuns, setHideSuns] = useState(false)
  const [focusedCore, setFocusedCore] = useState<string | null>(null)
  const [recent, setRecent] = useState<CosmosRecentItem[]>([])
  const [sparkline, setSparkline] = useState<number[]>(() => Array.from({ length: 12 }, () => 0))
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const layout = useMemo(() => buildGalaxy(nodes, edges, cores, { ringTilt: ringTilt / 100 }), [nodes, edges, cores, ringTilt])
  const layoutRef = useRef(layout)
  layoutRef.current = layout

  const selectedIdRef = useRef<string | null>(selectedId)
  selectedIdRef.current = selectedId
  const hoveredNodeIdRef = useRef<string | null>(null)
  const hoveredSunSlugRef = useRef<string | null>(null)
  const focusedCoreRef = useRef<string | null>(null)
  const showOrbitsRef = useRef(showOrbits)
  showOrbitsRef.current = showOrbits
  const showNamesRef = useRef(showNames)
  showNamesRef.current = showNames
  const tourRef = useRef(tour)
  tourRef.current = tour
  const hideSunsRef = useRef(hideSuns)
  hideSunsRef.current = hideSuns
  const starDensityRef = useRef(starDensity)
  starDensityRef.current = starDensity
  const glowRef = useRef(glow)
  glowRef.current = glow
  const linkLinesRef = useRef(linkLines)
  linkLinesRef.current = linkLines
  const cometsRef = useRef(comets)
  cometsRef.current = comets
  const qualityRef = useRef(quality)
  qualityRef.current = quality
  const matchedIdsRef = useRef<Set<string>>(new Set())
  const cometViewsRef = useRef<CometBody[]>([])
  const nextCometAtRef = useRef(0)
  const guideHighlightsRef = useRef<Set<string>>(new Set())
  guideHighlightsRef.current = new Set(guideHighlights ?? [])

  const matchedIds = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) {
      return new Set<string>()
    }
    return new Set(
      nodes
        .filter(node => !node.is_core_hub && !node.unresolved)
        .filter(node =>
          `${node.title}\n${node.path}\n${node.core}\n${(node.tags ?? []).join(' ')}`.toLowerCase().includes(needle)
        )
        .map(node => node.id)
    )
  }, [nodes, query])
  matchedIdsRef.current = matchedIds

  const cameraRef = useRef<GalaxyCamera>({
    yaw: -0.36,
    pitch: COSMOS_DEFAULT_PITCH,
    zoom: 1,
    tx: 0,
    ty: 0,
    tz: 0,
    cx: 0,
    cy: 0,
    base: 80
  })
  const targetRef = useRef<GalaxyCameraTarget>(cameraTargetForOverview())
  const dragRef = useRef<{ x: number; y: number; lastX: number; lastY: number; moved: boolean; button: number } | null>(null)
  const lastTimeRef = useRef(0)
  const reducedRef = useRef(false)

  const dims = useCallback(() => {
    const current = sizeRef.current
    return { w: current.w || 1200, h: current.h || 700 }
  }, [])

  const applyCameraTarget = useCallback(
    (target: GalaxyCameraTarget) => {
      targetRef.current = target
      focusedCoreRef.current = target.focusCore
      setFocusedCore(target.focusCore)
      onFocusCore(target.focusCore ?? '')
    },
    [onFocusCore]
  )

  const exitToOverview = useCallback(() => {
    hoveredNodeIdRef.current = null
    hoveredSunSlugRef.current = null
    onClearSelection?.()
    applyCameraTarget(cameraTargetForOverview())
  }, [applyCameraTarget, onClearSelection])

  const flyToSystem = useCallback(
    (slug: string) => {
      const { w, h } = dims()
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = null
      onClearSelection?.()
      applyCameraTarget(cameraTargetForSystem(layoutRef.current, slug, w, h))
    },
    [applyCameraTarget, dims, onClearSelection]
  )

  const flyToNode = useCallback(
    (node: GraphNode) => {
      const { w, h } = dims()
      onClearSelection?.()
      hoveredNodeIdRef.current = node.id
      applyCameraTarget(cameraTargetForNode(layoutRef.current, node.id, w, h))
    },
    [applyCameraTarget, dims, onClearSelection]
  )

  // External camera flight (note tab → "В галактике"): wait until the canvas is laid out
  // (size > 0) so the camera target uses the real viewport; then consume the request once.
  const lastFocusNonceRef = useRef(0)
  useEffect(() => {
    if (!focusRequest || focusRequest.nonce === lastFocusNonceRef.current || size.w === 0) {
      return
    }
    const target = nodes.find(node => node.path === focusRequest.path && !node.unresolved)
    if (!target) {
      return
    }
    lastFocusNonceRef.current = focusRequest.nonce
    flyToNode(target)
  }, [flyToNode, focusRequest, nodes, size.w])

  useEffect(() => {
    onCleanViewChange?.(!hudVisible)
  }, [hudVisible, onCleanViewChange])

  useEffect(() => {
    if (!guideFocus || guideFocus.type === 'none') {
      return
    }
    if (guideFocus.type === 'node' && guideFocus.path) {
      const node = nodes.find(item => item.path === guideFocus.path || item.id === guideFocus.path)
      if (node) {
        flyToNode(node)
        return
      }
    }
    if (guideFocus.core) {
      flyToSystem(guideFocus.core)
    }
    // Only react to an explicit guide focus request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [guideFocus])

  useEffect(() => {
    reducedRef.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    spritesRef.current = {
      warm: buildGlowSprite('245, 226, 170'),
      cool: buildGlowSprite('176, 200, 224')
    }
  }, [])

  // Lazy WebGL2 asteroid-belt renderer; falls back to Canvas 2D dust if absent.
  useEffect(() => {
    const canvas = webglCanvasRef.current
    if (!webglModule || !canvas) {
      return
    }
    let renderer: BeltRenderer | null = null
    try {
      renderer = webglModule.createBeltRenderer(canvas)
    } catch {
      renderer = null
    }
    webglRendererRef.current = renderer
    return () => {
      renderer?.dispose()
      if (webglRendererRef.current === renderer) {
        webglRendererRef.current = null
      }
    }
  }, [webglModule])

  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) {
      return
    }
    const apply = () => {
      const rect = wrap.getBoundingClientRect()
      const next = { w: Math.max(0, Math.round(rect.width)), h: Math.max(0, Math.round(rect.height)) }
      sizeRef.current = next
      setSize(previous => (previous.w === next.w && previous.h === next.h ? previous : next))
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(wrap)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (size.w <= 0 || size.h <= 0) {
      return
    }
    backgroundRef.current = buildGalaxyBackground(size.w, size.h, dprFor(quality), rim)
  }, [size.w, size.h, quality, rim])

  // Recent edits + activity sparkline from the existing Atlas logs.
  const coresKey = cores.map(core => core.slug).join('|')
  useEffect(() => {
    let cancelled = false
    if (cores.length === 0) {
      setRecent([])
      setSparkline(Array.from({ length: 12 }, () => 0))
      return
    }
    Promise.all(cores.map(core => getAtlasLogs(core.slug, 30).catch(() => null))).then(results => {
      if (cancelled) {
        return
      }
      const entries: Array<{ path: string; timestamp: number; time: string }> = []
      for (const result of results) {
        if (!result || !Array.isArray(result.lines)) {
          continue
        }
        for (const line of result.lines) {
          const match = /^- (\S+) \| .*?action=(\S+) \| (\S+)/.exec(line)
          if (!match) {
            continue
          }
          const path = match[3]!.replace(/\.md$/, '.md')
          const ts = Date.parse(match[1]!)
          const timestamp = Number.isFinite(ts) ? ts : 0
          let time = ''
          if (timestamp > 0) {
            try {
              time = new Date(timestamp).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
            } catch {
              time = new Date(timestamp).toISOString().slice(11, 16)
            }
          }
          entries.push({ path, timestamp, time })
        }
      }
      entries.sort((a, b) => b.timestamp - a.timestamp)
      const seen = new Set<string>()
      const latest: CosmosRecentItem[] = []
      for (const entry of entries) {
        if (seen.has(entry.path)) {
          continue
        }
        seen.add(entry.path)
        const node = layoutRef.current.byId.get(entry.path)
        latest.push({
          path: entry.path,
          title: node?.title || entry.path.split('/').pop()?.replace(/\.md$/i, '') || entry.path,
          time: entry.time
        })
        if (latest.length >= 5) {
          break
        }
      }
      setRecent(latest)
      setSparkline(buildSparkline(entries.map(entry => entry.timestamp).filter(value => value > 0)))
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- coresKey tracks core membership
  }, [coresKey, layout, locale])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const typing = Boolean(target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable))
      if (event.key === '/' && !typing) {
        event.preventDefault()
        setHudVisible(true)
        window.requestAnimationFrame(() => searchInputRef.current?.focus())
        return
      }
      if ((event.key === 'o' || event.key === 'O') && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        setHudVisible(value => !value)
        return
      }
      if (event.key === 'Escape' || event.key === 'Backspace') {
        if (typing) {
          if (event.key === 'Escape') {
            target?.blur()
          }
          return
        }
        event.preventDefault()
        exitToOverview()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [exitToOverview])

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      const needle = query.trim().toLowerCase()
      if (!needle) {
        return
      }
      const matches = nodes
        .filter(node => matchedIds.has(node.id))
        .sort((a, b) => b.degree - a.degree || a.title.localeCompare(b.title))
      if (matches[0]) {
        flyToNode(matches[0])
        return
      }
      const system = layout.systems.find(item => item.name.toLowerCase().includes(needle) || item.slug.toLowerCase().includes(needle))
      if (system) {
        flyToSystem(system.slug)
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (query) {
        setQuery('')
      } else {
        event.currentTarget.blur()
      }
      onClearSelection?.()
    }
  }

  const handleRecentSelect = (path: string) => {
    const node = nodes.find(item => item.path === path)
    if (node) {
      flyToNode(node)
    }
  }

  // One animation/draw loop for the lifetime of the canvas.
  useEffect(() => {
    let raf = 0
    const draw = (now: number) => {
      raf = window.requestAnimationFrame(draw)
      const canvas = canvasRef.current
      const wrap = wrapRef.current
      if (!canvas || !wrap) {
        return
      }
      const rect = wrap.getBoundingClientRect()
      const w = Math.max(1, Math.round(rect.width))
      const h = Math.max(1, Math.round(rect.height))
      if (w !== sizeRef.current.w || h !== sizeRef.current.h) {
        sizeRef.current = { w, h }
        setSize(previous => (previous.w === w && previous.h === h ? previous : { w, h }))
      }
      const dpr = dprFor(qualityRef.current)
      const pixelW = Math.round(w * dpr)
      const pixelH = Math.round(h * dpr)
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW
        canvas.height = pixelH
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        return
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)

      const dt = Math.min(0.05, (now - (lastTimeRef.current || now)) / 1000)
      lastTimeRef.current = now
      const camera = cameraRef.current
      const target = targetRef.current
      camera.tx = stepCameraValue(camera.tx, target.tx, dt, 4.8)
      camera.ty = stepCameraValue(camera.ty, target.ty, dt, 4.8)
      camera.tz = stepCameraValue(camera.tz, target.tz, dt, 4.8)
      camera.zoom = stepCameraValue(camera.zoom, target.zoom, dt, 4.2)
      if (tourRef.current && !dragRef.current && !reducedRef.current) {
        camera.yaw += dt * 0.085
      }
      camera.cx = w * 0.5
      camera.cy = h * 0.54
      const current = layoutRef.current
      camera.base = galaxyBaseScale(current, w, h)
      const focusCore = focusedCoreRef.current
      const systemDim = (slug: string) => (focusCore ? (slug === focusCore ? 1 : 0.25) : 1)
      const focusNodeId = hoveredNodeIdRef.current ?? selectedIdRef.current
      const neighborIds = focusNodeId ? focusNeighborIds(current, focusNodeId) : new Set<string>()
      const hoverSun = hoveredSunSlugRef.current
      const proj = (x: number, y: number, z: number) => projectCosmosPoint(x, y, z, camera)

      if (backgroundRef.current) {
        ctx.drawImage(backgroundRef.current, 0, 0, w, h)
      } else {
        ctx.fillStyle = '#050607'
        ctx.fillRect(0, 0, w, h)
      }

      const glRenderer = webglRendererRef.current
      if (glRenderer) {
        glRenderer.draw({
          camera,
          layout: current,
          width: w,
          height: h,
          dpr,
          focusCore,
          focusNodeActive: Boolean(focusNodeId),
          density: starDensityRef.current
        })
      } else {
        // Canvas 2D fallback for environments without WebGL2.
        const dustFraction = clamp(starDensityRef.current, 0.1, 1.2)
        const dustCount = Math.ceil(current.dust.length * dustFraction)
        const dustStep = current.dust.length / Math.max(1, dustCount)
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'
        for (let index = 0; index < dustCount; index += 1) {
          const dust = current.dust[Math.min(current.dust.length - 1, Math.floor(index * dustStep))]!
          const point = proj(dust.x, dust.y, dust.z)
          if (point.x < -4 || point.y < -4 || point.x > w + 4 || point.y > h + 4) {
            continue
          }
          const depthNorm = clamp((point.depth + current.maxExtent) / (2 * current.maxExtent), 0, 1)
          const alpha = dust.alpha * (0.5 + 0.58 * depthNorm) * systemDim(dust.systemSlug) * (focusNodeId ? 0.72 : 1)
          const dot = clamp(dust.size * (0.78 + 0.42 * depthNorm), 0.8, 1.9)
          ctx.globalAlpha = alpha
          ctx.fillStyle = dust.cool ? '#9fb2c8' : '#d8c79a'
          ctx.fillRect(point.x - dot / 2, point.y - dot / 2, dot, dot)
        }
        ctx.restore()
      }

      // Thin local orbits: whisper-thin 3D-tilted guide rings controlled by Link Lines.
      const orbitBase = 0.0065 * linkLinesRef.current
      if (showOrbitsRef.current && orbitBase > 0.0005) {
        ctx.save()
        for (const system of current.systems) {
          const dim = systemDim(system.slug)
          if (!system.isMain && !system.spiralArms) {
            const galaxyRadius = Math.hypot(system.x, system.z)
            ctx.beginPath()
            for (let step = 0; step <= 72; step += 1) {
              const angle = (step / 72) * TAU
              const point = proj(Math.cos(angle) * galaxyRadius, 0, Math.sin(angle) * galaxyRadius)
              if (step === 0) ctx.moveTo(point.x, point.y)
              else ctx.lineTo(point.x, point.y)
            }
            ctx.strokeStyle = rgba(WARM, orbitBase * 0.45 * dim)
            ctx.lineWidth = 0.55
            ctx.stroke()
          }
          for (const ring of system.rings) {
            ctx.beginPath()
            for (let step = 0; step <= 96; step += 1) {
              const angle = (step / 96) * TAU
              const local = localOrbitPoint(ring, angle, ring.radius)
              const point = proj(system.x + local.x, system.y + local.y, system.z + local.z)
              if (step === 0) ctx.moveTo(point.x, point.y)
              else ctx.lineTo(point.x, point.y)
            }
            ctx.strokeStyle = rgba(
              system.isMain ? WARM : system.tint,
              (ring.ambient ? orbitBase * 0.45 : orbitBase) * dim * (focusCore === system.slug ? 1.5 : 1)
            )
            ctx.lineWidth = 0.6
            ctx.stroke()
          }
        }
        ctx.restore()
      }
      // Comets: rare 3D gravity-deflected flybys with a 30-point tail buffer.
      if (cometsRef.current && !reducedRef.current && qualityRef.current !== 'performance') {
        const masses: GravityMass[] = current.systems.map(system => ({
          pos: { x: system.x, y: system.y, z: system.z },
          mass: system.isMain
            ? Math.max(2.2, Math.sqrt(Math.max(1, system.noteIds.length)) * 0.85)
            : Math.sqrt(Math.max(1, system.noteIds.length))
        }))
        if (now >= nextCometAtRef.current) {
          nextCometAtRef.current = now + 8000 + Math.random() * 10000
          const angle = Math.random() * TAU
          cometViewsRef.current.push(
            createComet(
              { x: 0, y: 0, z: 0 },
              current.maxExtent * 1.18,
              current.maxExtent * 0.105,
              angle,
              26 + Math.random() * 8
            )
          )
          if (cometViewsRef.current.length > 2) {
            cometViewsRef.current.shift()
          }
        }
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'
        const frameDt = 1 / 60
        cometViewsRef.current = cometViewsRef.current
          .map(comet => stepComet(comet, masses, frameDt, { maxTail: 30, sunRadius: 0.22 }))
          .filter(comet => !comet.dead && comet.age < comet.life)
        for (const comet of cometViewsRef.current) {
          const fade = Math.sin(Math.PI * clamp(comet.age / comet.life, 0, 1))
          const head = proj(comet.pos.x, comet.pos.y, comet.pos.z)
          if (comet.tail.length >= 2) {
            const first = proj(comet.tail[0].x, comet.tail[0].y, comet.tail[0].z)
            const grad = ctx.createLinearGradient(first.x, first.y, head.x, head.y)
            grad.addColorStop(0, 'rgba(180, 205, 230, 0)')
            grad.addColorStop(0.65, `rgba(205, 222, 240, ${0.18 * fade})`)
            grad.addColorStop(1, `rgba(255, 244, 212, ${0.62 * fade * comet.brightness})`)
            ctx.strokeStyle = grad
            ctx.lineWidth = 1.15
            ctx.beginPath()
            comet.tail.forEach((point, index) => {
              const projected = proj(point.x, point.y, point.z)
              if (index === 0) ctx.moveTo(projected.x, projected.y)
              else ctx.lineTo(projected.x, projected.y)
            })
            ctx.stroke()
          }
          const halo = ctx.createRadialGradient(head.x, head.y, 0, head.x, head.y, 4.6 * comet.brightness)
          halo.addColorStop(0, `rgba(255, 250, 230, ${0.92 * fade})`)
          halo.addColorStop(0.3, `rgba(220, 232, 245, ${0.42 * fade})`)
          halo.addColorStop(1, 'rgba(220, 232, 245, 0)')
          ctx.fillStyle = halo
          ctx.beginPath()
          ctx.arc(head.x, head.y, 4.6 * comet.brightness, 0, TAU)
          ctx.fill()
        }
        ctx.restore()
      }

      // Cross-core bridge arcs: soft at rest, lifted into view on sun/node hover.
      const quietBridgeScale = Math.min(1, 110 / Math.max(1, current.bridges.length))
      const bridgeAlpha = (bridge: GalaxyBridge): number => {
        if (bridge.kind === 'spine') {
          const highlighted = hoverSun === bridge.toSystem || focusCore === bridge.toSystem
          return highlighted ? 0.26 : 0.045
        }
        const highlighted =
          (focusNodeId && (bridge.sourceId === focusNodeId || bridge.targetId === focusNodeId)) ||
          (hoverSun && (bridge.fromSystem === hoverSun || bridge.toSystem === hoverSun))
        return highlighted ? 0.2 : 0.05 * quietBridgeScale
      }
      ctx.save()
      for (const bridge of current.bridges) {
        const a = proj(bridge.from.x, bridge.from.y, bridge.from.z)
        const b = proj(bridge.to.x, bridge.to.y, bridge.to.z)
        if ((a.x < -80 && b.x < -80) || (a.x > w + 80 && b.x > w + 80) || (a.y < -80 && b.y < -80) || (a.y > h + 80 && b.y > h + 80)) {
          continue
        }
        const mid = proj(
          (bridge.from.x + bridge.to.x) / 2,
          (bridge.from.y + bridge.to.y) / 2 + bridge.lift,
          (bridge.from.z + bridge.to.z) / 2
        )
        const dim = Math.min(systemDim(bridge.fromSystem), systemDim(bridge.toSystem))
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.quadraticCurveTo(mid.x, mid.y, b.x, b.y)
        ctx.strokeStyle = rgba(WARM, bridgeAlpha(bridge) * dim)
        ctx.lineWidth = bridge.kind === 'spine' ? 0.75 : 0.6
        ctx.stroke()
      }
      ctx.restore()

      // Project stars and suns once; rays and labels reuse these points.
      interface SunView {
        system: GalaxySystem
        point: ProjectedPoint
        radius: number
        dim: number
      }
      const sunViews: SunView[] = current.systems.map(system => {
        const point = proj(system.x, system.y, system.z)
        const radius = Math.max(6, system.sunRadius * camera.base * point.scale * 1.25)
        return { system, point, radius, dim: systemDim(system.slug) }
      })
      const sunBySlug = new Map(sunViews.map(view => [view.system.slug, view]))

      const planetViews = current.planets.map(planet => {
        const point = proj(planet.x, planet.y, planet.z)
        const depthNorm = clamp((point.depth + current.maxExtent) / (2 * current.maxExtent), 0, 1)
        const dim = systemDim(planet.systemSlug)
        const focusDim = focusNodeId && !neighborIds.has(planet.node.id) ? 0.32 : 1
        const neighborBright = focusNodeId && planet.node.id !== focusNodeId && neighborIds.has(planet.node.id) ? 1.18 : 1
        const searchMatch = matchedIdsRef.current.has(planet.node.id)
        const isFocus = planet.node.id === focusNodeId
        const isSelected = planet.node.id === selectedIdRef.current
        const guided = guideHighlightsRef.current.has(planet.node.path)
        const alpha = depthNormAlpha(depthNorm) * dim * focusDim * neighborBright * (guided ? 1.35 : 1)
        const coreRadius = clamp(planet.size * (0.86 + 0.28 * depthNorm), 1.1, 2.9) * (guided ? 1.12 : 1)
        return { planet, point, depthNorm, dim, alpha, coreRadius, focusDim, searchMatch, isFocus, isSelected, guided }
      })
      const nodeProjection = new Map<string, ProjectedPoint>()
      for (const view of planetViews) {
        nodeProjection.set(view.planet.node.id, view.point)
      }
      for (const system of current.systems) {
        const sunPoint = sunBySlug.get(system.slug)?.point
        if (!sunPoint) {
          continue
        }
        for (const hub of nodes) {
          if (hub.is_core_hub && hub.core === system.slug) {
            nodeProjection.set(hub.id, sunPoint)
          }
        }
      }

      // Crisp focus rays appear only for the hovered/selected star.
      if (focusNodeId) {
        const from = nodeProjection.get(focusNodeId)
        if (from) {
          const rays = incidentEdges(current.edges, focusNodeId)
          ctx.save()
          ctx.globalCompositeOperation = 'lighter'
          for (const edge of rays) {
            const otherId = edge.source === focusNodeId ? edge.target : edge.source
            const to = nodeProjection.get(otherId)
            if (!to) {
              continue
            }
            const gradient = ctx.createLinearGradient(from.x, from.y, to.x, to.y)
            gradient.addColorStop(0, `rgba(245, 226, 170, ${FOCUS_RAY_NEAR_ALPHA})`)
            gradient.addColorStop(1, `rgba(245, 226, 170, ${FOCUS_RAY_FAR_ALPHA})`)
            ctx.beginPath()
            ctx.moveTo(from.x, from.y)
            ctx.lineTo(to.x, to.y)
            ctx.strokeStyle = gradient
            ctx.lineWidth = 0.8
            ctx.stroke()
          }
          ctx.restore()
        }
      }

      const sprites = spritesRef.current
      const glowScale = clamp(glowRef.current / 100, 0.2, 2.2)
      const drawGlow = (sprite: HTMLCanvasElement | undefined, x: number, y: number, radius: number, alpha: number) => {
        if (!sprite || alpha <= 0.005 || radius <= 0.5) {
          return
        }
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'
        ctx.globalAlpha = clamp(alpha * glowScale, 0, 1)
        ctx.drawImage(sprite, x - radius, y - radius, radius * 2, radius * 2)
        ctx.restore()
      }

      // Spiral systems glow softly along each arm: a dust-and-gas nebula rather
      // than a chain of isolated points. Cheap additive sprite stamps.
      if (sprites) {
        ctx.save()
        ctx.globalCompositeOperation = 'lighter'
        for (const system of current.systems) {
          const shape = system.spiralShape
          if (!shape) {
            continue
          }
          const dim = systemDim(system.slug)
          const plane = { incl: 0, tiltX: shape.tiltX, tiltZ: shape.tiltZ }
          const sprite = system.cool ? sprites.cool : sprites.warm
          const steps = 11
          for (let arm = 0; arm < shape.arms; arm += 1) {
            for (let step = 0; step < steps; step += 1) {
              const t = (step + 0.5) / steps
              const radial = shape.maxRadius * (0.14 + 0.86 * t)
              const angle = shape.phase + arm * (TAU / shape.arms) + radial * shape.twist
              const local = localOrbitPoint(plane, angle, radial, 0)
              const p = proj(system.x + local.x, system.y + local.y, system.z + local.z)
              const radiusPx = Math.max(10, shape.maxRadius * (0.42 + 0.18 * t) * camera.base * camera.zoom * p.scale)
              const alpha = (0.16 + 0.075 * t) * dim * (0.72 + 0.28 * Math.sin(step * 0.9 + arm))
              ctx.globalAlpha = clamp(alpha, 0, 1)
              ctx.drawImage(sprite, p.x - radiusPx, p.y - radiusPx, radiusPx * 2, radiusPx * 2)
            }
          }
        }
        ctx.restore()
      }

      // Suns: _core is a slowly rotating geodesic wireframe; sub-cores are tiny
      // tinted wireframe/glowing hearts. Sun names are quiet mono captions.
      if (!hideSunsRef.current) {
        for (const view of sunViews) {
          const { system, point, radius, dim } = view
          const isHover = hoverSun === system.slug
          const sprite = system.isMain ? sprites?.warm : system.cool ? sprites?.cool : sprites?.warm
          drawGlow(sprite, point.x, point.y, radius * (system.isMain ? 4.4 : 3.8), (isHover ? 0.52 : 0.34) * dim)
          // Soft stellar core behind the wireframe: bright centre fading to transparent.
          {
            const coreRadius = radius * (system.isMain ? 1.15 : 1.55)
            const core = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, coreRadius)
            if (system.isMain) {
              core.addColorStop(0, `rgba(255, 249, 232, ${clamp(0.52 * dim * glowScale, 0, 1)})`)
              core.addColorStop(0.3, `rgba(237, 234, 226, ${clamp(0.24 * dim * glowScale, 0, 1)})`)
              core.addColorStop(0.65, `rgba(237, 234, 226, ${clamp(0.07 * dim * glowScale, 0, 1)})`)
              core.addColorStop(1, 'rgba(237, 234, 226, 0)')
            } else {
              core.addColorStop(0, `rgba(255, 250, 238, ${clamp((isHover ? 0.98 : 0.88) * dim * glowScale, 0, 1)})`)
              core.addColorStop(0.24, rgba(system.tint, clamp((isHover ? 0.78 : 0.64) * dim * glowScale, 0, 1)))
              core.addColorStop(0.55, rgba(system.tint, clamp(0.22 * dim * glowScale, 0, 1)))
              core.addColorStop(1, rgba(system.tint, 0))
            }
            ctx.save()
            ctx.globalCompositeOperation = 'lighter'
            ctx.fillStyle = core
            ctx.beginPath()
            ctx.arc(point.x, point.y, coreRadius, 0, TAU)
            ctx.fill()
            ctx.restore()
          }
          const mesh = system.isMain ? GEODESIC_SPHERE : ICOSAHEDRON
          const spin = system.isMain ? now * 0.00011 : -now * 0.00016 + hashStringRuntime(system.slug) * 2
          const tilt = system.isMain ? 0.28 : 0.45
          const projected = mesh.vertices.map(vertex => {
            const spun = rotateY(vertex, spin)
            const tilted = rotateX(spun, tilt)
            return proj(
              system.x + tilted.x * system.sunRadius,
              system.y + tilted.y * system.sunRadius,
              system.z + tilted.z * system.sunRadius
            )
          })
          ctx.save()
          ctx.strokeStyle = system.isMain
            ? `rgba(237, 234, 226, ${(isHover ? 0.5 : 0.28) * dim})`
            : rgba(system.tint, (isHover ? 0.85 : 0.58) * dim)
          ctx.lineWidth = 0.75
          ctx.beginPath()
          for (const [from, to] of mesh.edges) {
            const a = projected[from]
            const b = projected[to]
            if (!a || !b) {
              continue
            }
            ctx.moveTo(a.x, a.y)
            ctx.lineTo(b.x, b.y)
          }
          ctx.stroke()
          ctx.restore()

          if (showNamesRef.current) {
            const outerRing = system.rings.reduce<GalaxyRing | null>((outer, ring) => (!outer || ring.radius > outer.radius ? ring : outer), null)
            let labelY = point.y + radius + 14
            let frontY = Number.NEGATIVE_INFINITY
            if (outerRing) {
              for (let step = 0; step < 64; step += 1) {
                const angle = (step / 64) * TAU
                const local = localOrbitPoint(outerRing, angle, outerRing.radius)
                const sample = proj(system.x + local.x, system.y + local.y, system.z + local.z)
                if (sample.y > frontY) {
                  frontY = sample.y
                }
              }
            } else if (system.spiralArms && system.extent > 0) {
              const labelRadius = system.extent * 0.72
              for (let step = 0; step < 48; step += 1) {
                const angle = (step / 48) * TAU
                const sample = proj(
                  system.x + Math.cos(angle) * labelRadius,
                  system.y,
                  system.z + Math.sin(angle) * labelRadius
                )
                if (sample.y > frontY) {
                  frontY = sample.y
                }
              }
            }
            if (Number.isFinite(frontY)) {
              labelY = Math.min(h - 8, frontY + 11)
            }
            ctx.save()
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
            ;(ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = '0.12em'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.shadowColor = 'rgba(4, 6, 10, 0.95)'
            ctx.shadowBlur = 5
            ctx.fillStyle = `rgba(236, 232, 222, ${(isHover ? 0.95 : focusCore && system.slug !== focusCore ? 0.18 : 0.78) * dim})`
            ctx.fillText(system.name.toUpperCase(), point.x, labelY)
            ;(ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = '0px'
            ctx.restore()
          }
        }
      }

      // Micro-stars: sharp core + one of the two pre-rendered bloom sprites.
      planetViews.sort((a, b) => a.point.depth - b.point.depth)
      const pushedHits: HitTarget[] = []
      if (!hideSunsRef.current) {
        for (const view of sunViews) {
          pushedHits.push({ kind: 'sun', system: view.system, x: view.point.x, y: view.point.y, radius: view.radius + 10 })
        }
      }
      for (const view of planetViews) {
        const { planet, point, depthNorm, alpha, coreRadius, isFocus, isSelected, searchMatch, guided } = view
        const system = current.systems.find(item => item.slug === planet.systemSlug)
        const bloom = coreRadius * (isSelected ? 8.2 : isFocus ? 6.5 : searchMatch ? 5.8 : 4.8) * (0.82 + 0.38 * depthNorm) * (isFocus ? 1.25 : 1)
        drawGlow(system?.cool ? sprites?.cool : sprites?.warm, point.x, point.y, bloom, alpha * (isSelected || isFocus ? 0.95 : searchMatch ? 0.85 : 0.62))
        const bodyColor = isSelected ? '#ffe0a0' : system?.cool ? BODY_COOL : BODY_WARM
        ctx.save()
        ctx.globalAlpha = clamp(alpha, 0, 1)
        ctx.fillStyle = bodyColor
        ctx.beginPath()
        ctx.arc(point.x, point.y, coreRadius, 0, TAU)
        ctx.fill()
        ctx.fillStyle = 'rgba(255, 252, 244, 0.92)'
        ctx.beginPath()
        ctx.arc(point.x - coreRadius * 0.22, point.y - coreRadius * 0.24, Math.max(0.45, coreRadius * 0.36), 0, TAU)
        ctx.fill()
        ctx.restore()
        if (isSelected) {
          ctx.save()
          ctx.globalCompositeOperation = 'lighter'
          const sparkCount = 8 + Math.floor(hashStringRuntime(planet.node.id) * 5)
          for (let spark = 0; spark < sparkCount; spark += 1) {
            const angle = (spark / sparkCount) * TAU + hashStringRuntime(`${planet.node.id}:${spark}`) * 0.5
            const inner = coreRadius + 3.4
            const length = 6 + hashStringRuntime(`${planet.node.id}:len:${spark}`) * 13
            ctx.beginPath()
            ctx.moveTo(point.x + Math.cos(angle) * inner, point.y + Math.sin(angle) * inner)
            ctx.lineTo(point.x + Math.cos(angle) * (inner + length), point.y + Math.sin(angle) * (inner + length))
            ctx.strokeStyle = rgba(SELECT_COLOR, 0.14 + hashStringRuntime(`${planet.node.id}:a:${spark}`) * 0.16)
            ctx.lineWidth = 1
            ctx.stroke()
          }
          ctx.restore()
        }
        if (isFocus || isSelected || searchMatch || guided) {
          ctx.save()
          ctx.strokeStyle = rgba(isSelected || guided ? SELECT_COLOR : '#e8e4da', isSelected ? 0.68 : guided ? 0.78 : isFocus ? 0.55 : 0.38)
          ctx.lineWidth = guided ? 1.1 : 0.75
          ctx.beginPath()
          ctx.arc(point.x, point.y, coreRadius + (isSelected ? 4.2 : guided ? 5.5 : isFocus ? 5 : 3.4), 0, TAU)
          ctx.stroke()
          ctx.restore()
        }
        pushedHits.push({ kind: 'planet', node: planet.node, x: point.x, y: point.y, radius: Math.max(7, coreRadius + 6) })
      }
      hitsRef.current = pushedHits

      // Dynamic labels: only hovered star + nearest neighbours, selected star,
      // deep zoom inside one system, and sun names above.
      ctx.save()
      ctx.font = '400 10.5px ui-sans-serif, system-ui, sans-serif'
      ctx.textAlign = 'left'
      ctx.textBaseline = 'middle'
      ctx.shadowColor = 'rgba(5, 6, 7, 0.95)'
      ctx.shadowBlur = 4
      const occupied: Array<{ x: number; y: number; w: number; h: number }> = []
      const drawCleanName = (node: GraphNode, point: ProjectedPoint, alpha = 0.82) => {
        const label = (node.title || node.path || node.id).slice(0, 30)
        const width = ctx.measureText(label).width
        let x = point.x + 8
        let y = point.y - 8
        if (x + width > w - 8) {
          x = point.x - width - 8
        }
        y = clamp(y, 10, h - 10)
        if (occupied.some(rect => x < rect.x + rect.w + 4 && x + width > rect.x - 4 && y - 7 < rect.y + rect.h + 2 && y + 7 > rect.y - 2)) {
          return false
        }
        occupied.push({ x, y: y - 7, w: width, h: 14 })
        ctx.fillStyle = `rgba(231, 213, 170, ${alpha})`
        ctx.fillText(label, x, y)
        return true
      }
      if (focusNodeId) {
        const focusView = planetViews.find(view => view.planet.node.id === focusNodeId)
        const focusCenter = nodeProjection.get(focusNodeId)
        if (focusView && focusCenter) {
          drawCleanName(focusView.planet.node, focusCenter, 0.92)
          const neighbors = Array.from(current.adjacency.get(focusNodeId) ?? [])
            .map(id => ({ id, point: nodeProjection.get(id), node: current.byId.get(id) }))
            .filter((item): item is { id: string; point: ProjectedPoint; node: GraphNode } => Boolean(item.point && item.node))
            .sort((a, b) => Math.hypot(a.point.x - focusCenter.x, a.point.y - focusCenter.y) - Math.hypot(b.point.x - focusCenter.x, b.point.y - focusCenter.y))
            .slice(0, 4)
          for (const neighbor of neighbors) {
            drawCleanName(neighbor.node, neighbor.point, 0.62)
          }
        } else if (focusCenter && current.byId.has(focusNodeId)) {
          drawCleanName(current.byId.get(focusNodeId)!, focusCenter, 0.78)
        }
      }
      if (selectedIdRef.current && selectedIdRef.current !== focusNodeId) {
        const selectedView = planetViews.find(view => view.planet.node.id === selectedIdRef.current)
        if (selectedView) {
          drawCleanName(selectedView.planet.node, selectedView.point, 0.8)
        }
      }
      if (showNamesRef.current && focusCore && camera.zoom >= 2.25) {
        const members = planetViews
          .filter(view => view.planet.systemSlug === focusCore)
          .sort((a, b) => b.planet.node.degree - a.planet.node.degree)
          .slice(0, 18)
        for (const view of members) {
          if (view.planet.node.id !== focusNodeId && view.planet.node.id !== selectedIdRef.current) {
            drawCleanName(view.planet.node, view.point, 0.58)
          }
        }
      }
      ctx.restore()

    }

    raf = window.requestAnimationFrame(draw)
    return () => window.cancelAnimationFrame(raf)
  }, [nodes])

  const screenPoint = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect()
    return { x: clientX - (rect?.left ?? 0), y: clientY - (rect?.top ?? 0) }
  }, [])

  const nodeAt = useCallback(
    (clientX: number, clientY: number): HitTarget | null => {
      const point = screenPoint(clientX, clientY)
      let best: HitTarget | null = null
      let bestDistance = Infinity
      for (const hit of hitsRef.current) {
        const distance = Math.hypot(point.x - hit.x, point.y - hit.y)
        if (distance <= Math.max(9, hit.radius) && distance < bestDistance) {
          best = hit
          bestDistance = distance
        }
      }
      return best
    },
    [screenPoint]
  )

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button === 2) {
      return
    }
    dragRef.current = { x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, button: event.button }
    event.currentTarget.setPointerCapture(event.pointerId)
    hoveredNodeIdRef.current = null
    hoveredSunSlugRef.current = null
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (drag) {
      const dx = event.clientX - drag.lastX
      const dy = event.clientY - drag.lastY
      if (Math.abs(event.clientX - drag.x) > 3 || Math.abs(event.clientY - drag.y) > 3) {
        drag.moved = true
      }
      if (drag.moved) {
        const camera = cameraRef.current
        camera.yaw -= dx * 0.006
        camera.pitch = clamp(camera.pitch + dy * 0.004, 0.1, 1.22)
      }
      drag.lastX = event.clientX
      drag.lastY = event.clientY
      return
    }
    const hit = nodeAt(event.clientX, event.clientY)
    if (hit?.kind === 'planet') {
      hoveredNodeIdRef.current = hit.node.id
      hoveredSunSlugRef.current = null
      event.currentTarget.style.cursor = 'pointer'
    } else if (hit?.kind === 'sun') {
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = hit.system.slug
      event.currentTarget.style.cursor = 'pointer'
    } else {
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = null
      event.currentTarget.style.cursor = 'grab'
    }
  }

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (drag?.moved) {
      return
    }
    const hit = nodeAt(event.clientX, event.clientY)
    if (hit?.kind === 'sun') {
      flyToSystem(hit.system.slug)
      return
    }
    if (hit?.kind === 'planet') {
      onSelectNode(hit.node)
      return
    }
    onClearSelection?.()
  }

  const handleDoubleClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const hit = nodeAt(event.clientX, event.clientY)
    if (hit?.kind === 'planet') {
      onOpen(hit.node)
      return
    }
    if (hit?.kind === 'sun') {
      flyToSystem(hit.system.slug)
      return
    }
    exitToOverview()
  }

  const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
    event.preventDefault()
    const factor = Math.exp(-event.deltaY * 0.0013)
    targetRef.current.zoom = clamp(targetRef.current.zoom * factor, COSMOS_MIN_ZOOM, COSMOS_MAX_ZOOM)
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape' && document.activeElement === searchInputRef.current) {
      return
    }
  }

  const telemetry: CosmosTelemetry = {
    notes: layout.stats.notes,
    links: layout.stats.links,
    cores: layout.stats.systems,
    recent,
    sparkline
  }

  return (
    <div className='atlas-graph atlas-cosmos' data-slot='atlas-cosmos' data-focused-core={focusedCore ?? ''}>
      <div className='atlas-graph-stage' data-slot='atlas-graph-stage' onKeyDown={handleKeyDown} ref={wrapRef} tabIndex={0}>
        <canvas
          aria-label={copy.graphLabel}
          className='atlas-graph-canvas atlas-cosmos-canvas'
          onDoubleClick={handleDoubleClick}
          onPointerDown={handlePointerDown}
          onPointerLeave={() => {
            hoveredNodeIdRef.current = null
            hoveredSunSlugRef.current = null
          }}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onWheel={handleWheel}
          ref={canvasRef}
          role='img'
        />
        <canvas aria-hidden='true' className='atlas-cosmos-webgl' ref={webglCanvasRef} />
      </div>
      {hudVisible ? (
        <CosmosHud
          comets={comets}
          copy={copy}
          explorerCollapsed={explorerCollapsed}
          hideSuns={hideSuns}
          linkLines={linkLines}
          matchCount={matchedIds.size}
          onCometsChange={setComets}
          onGlowChange={setGlow}
          onHideSunsToggle={() => setHideSuns(value => !value)}
          onLinkLinesChange={setLinkLines}
          onQueryChange={setQuery}
          onRecentSelect={handleRecentSelect}
          onOpenModels={() => navigate('/settings?tab=config:model&aux=atlas_librarian')}
          onRimChange={setRim}
          onRingTiltChange={setRingTilt}
          onSearchKeyDown={handleSearchKeyDown}
          onStarDensityChange={setStarDensity}
          onToggleHud={() => setHudVisible(false)}
          onToggleNames={() => setShowNames(value => !value)}
          onToggleOrbits={() => setShowOrbits(value => !value)}
          onToggleSettings={() => setSettingsOpen(value => !value)}
          onToggleTour={() => setTour(value => !value)}
          onQualityChange={setQuality}
          quality={quality}
          query={query}
          rim={rim}
          ringTilt={ringTilt}
          searchInputRef={searchInputRef}
          settingsOpen={settingsOpen}
          showNames={showNames}
          showOrbits={showOrbits}
          starDensity={starDensity}
          glow={glow}
          telemetry={telemetry}
          tour={tour}
        />
      ) : (
        <button className='atlas-hud-restore' onClick={() => setHudVisible(true)} title='O' type='button'>
          ◦
        </button>
      )}
    </div>
  )
}

function depthNormAlpha(depthNorm: number): number {
  return 0.5 + 0.5 * depthNorm
}

function hashStringRuntime(value: string): number {
  let h = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000) / 1000
}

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

import { type AtlasCoreMeta } from '@/api/atlas'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import spaceBackdropUrl from './assets/space-backdrop.png'
import { type CometBody, createComet, type GravityMass, stepComet } from './comet-physics'
import {
  BIRTH_DURATION_MS,
  BIRTH_STAGGER_MS,
  birthPhase,
  DEATH_DURATION_MS,
  DEATH_STAGGER_MS,
  deathPhase,
  isHudRestoreKey
} from './cosmos-controls'
import { CosmosHud, type CosmosRecentItem, type CosmosTelemetry } from './cosmos-hud'
import {
  buildGalaxy,
  buildGeodesicSphere,
  cameraTargetForNode,
  cameraTargetForOverview,
  cameraTargetForSystem,
  COSMOS_MAX_ZOOM,
  COSMOS_MIN_ZOOM,
  cosmosCameraDistance,
  cosmosCameraRig,
  cosmosCompassAxes,
  cosmosDefaultQuat,
  cosmosOrientationDegrees,
  dragCameraQuat,
  galaxyMacroLod,
  galaxyOverviewFrame,
  nodeZoomScale,
  galaxyRotationSpeed,
  galaxyZoomFade,
  doubleClickCameraTarget,
  clampSunScreenRadius,
  planetPositionAt,
  stepOrbitBrake,
  COSMOS_FOCAL,
  incidentEdges,
  localOrbitPoint,
  panCameraTarget,
  projectCosmosPoint,
  quatAngleBetween,
  quatFromAxisAngle,
  quatMultiply,
  quatNormalize,
  quatSlerp,
  solarTooltip,
  stepCameraValue,
  FOCUS_RAY_FAR_ALPHA,
  FOCUS_RAY_NEAR_ALPHA,
  focusNeighborIds,
  galaxyBaseScale,
  type GalaxyBridge,
  type GalaxyCamera,
  type GalaxyCameraTarget,
  type GalaxyLayout,
  type GalaxyPlanet,
  type GalaxyRing,
  type GalaxySystem,
  type ProjectedPoint,
  type Quat,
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
  /** Notes created by the agent before last_seen_at; animated as newborn stars. */
  birthPaths?: string[]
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

const WARM = '#a99f86'
const COOL = '#8a95a8'
const BODY_WARM = '#a99f86'
const BODY_COOL = '#8a95a8'
const BRIGHT_CORE = '#f4ecd8'
const SELECT_COLOR = '#f2c879'
const TEXT_PRIMARY = '#e8e4da'
const TEXT_MUTED = '#66707a'
const ICOSAHEDRON = buildGeodesicSphere(0)
const TAU = Math.PI * 2

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function rgbTuple(color: string): [number, number, number] {
  const value = color.trim()
  if (value.startsWith('#')) {
    const hex = value.slice(1)
    const full = hex.length === 3 ? hex.split('').map(char => char + char).join('') : hex.slice(0, 6)
    const number = Number.parseInt(full, 16)
    if (Number.isFinite(number)) {
      return [(number >> 16) & 255, (number >> 8) & 255, number & 255]
    }
  }
  return [232, 228, 218]
}

function mixHex(color: string, target: string, amount: number): string {
  const a = rgbTuple(color)
  const b = rgbTuple(target)
  const t = clamp(amount, 0, 1)
  const mix = (index: number) => Math.round(a[index]! + (b[index]! - a[index]!) * t)
  return `rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`
}

function rgba(color: string, alpha: number): string {
  if (color.trim().startsWith('rgb')) {
    return color.replace(/^rgb\(([^)]+)\)$/, `rgba($1, ${alpha})`)
  }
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
  // Keep lines and stars crisp at 1.5x; only the lightest quality drops to 1x.
  const cap = quality === 'performance' ? 1 : 1.5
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
  // Deep near-black space: no screen blending, no full-screen bright clouds.
  ctx.fillStyle = '#050507'
  ctx.fillRect(0, 0, width, height)
  const rimStrength = clamp(rim / 100, 0, 1)
  const vignette = ctx.createRadialGradient(
    width * 0.5,
    height * 0.5,
    Math.min(width, height) * 0.28,
    width * 0.5,
    height * 0.5,
    Math.max(width, height) * 0.72
  )
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)')
  vignette.addColorStop(1, `rgba(0, 0, 0, ${rimStrength * 0.22})`)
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
  birthPaths = [],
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
  const [rim, setRim] = useState(90)
  const [ringTilt, setRingTilt] = useState(100)
  const [glow, setGlow] = useState(70)
  const [linkLines, setLinkLines] = useState(6)
  const [showCrossLinks, setShowCrossLinks] = useState(true)
  const [comets, setComets] = useState(true)
  const [hideSuns, setHideSuns] = useState(false)
  const [focusedCore, setFocusedCore] = useState<string | null>(null)
  const [recent, setRecent] = useState<CosmosRecentItem[]>([])
  const [sparkline, setSparkline] = useState<number[]>(() => Array.from({ length: 12 }, () => 0))
  const [sunTip, setSunTip] = useState<{ x: number; y: number; title: string } | null>(null)
  const [hudWake, setHudWake] = useState(false)
  const hudWakeTimerRef = useRef<number | null>(null)
  const compassRef = useRef<HTMLCanvasElement | null>(null)
  const compassAnglesRef = useRef<HTMLSpanElement | null>(null)
  const backdropImgRef = useRef<HTMLImageElement | null>(null)
  const birthsRef = useRef<Map<string, { start: number; path: string }>>(new Map())
  const deathsRef = useRef<Array<{ start: number; path: string; x: number; y: number; z: number }>>([])
  const prevLayoutRef = useRef<GalaxyLayout | null>(null)
  const initialBirthScheduledRef = useRef<Set<string>>(new Set())
  const orbitAnglesRef = useRef<Map<string, number>>(new Map())
  const orbitBrakesRef = useRef<Map<string, number>>(new Map())
  const orbitPrevNowRef = useRef<number | null>(null)
  const animatedPlanetsRef = useRef<Map<string, Vec3>>(new Map())
  const followNodeIdRef = useRef<string | null>(null)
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
  const rimRef = useRef(rim)
  rimRef.current = rim
  const showCrossLinksRef = useRef(showCrossLinks)
  showCrossLinksRef.current = showCrossLinks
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

  const initialOverviewRef = useRef<GalaxyCameraTarget>(cameraTargetForOverview())
  const cameraRef = useRef<GalaxyCamera>({
    quat: initialOverviewRef.current.quat ?? cosmosDefaultQuat(),
    zoom: 1,
    tx: 0,
    ty: 0,
    tz: 0,
    cx: 0,
    cy: 0,
    base: 80
  })
  const targetRef = useRef<GalaxyCameraTarget>(initialOverviewRef.current)
  const dragRef = useRef<{ x: number; y: number; lastX: number; lastY: number; moved: boolean; button: number } | null>(null)
  const lastTimeRef = useRef(0)
  const reducedRef = useRef(false)

  const dims = useCallback(() => {
    const current = sizeRef.current
    return { w: current.w || 1200, h: current.h || 700 }
  }, [])

  const applyCameraTarget = useCallback(
    (target: GalaxyCameraTarget) => {
      // Overview/Center carries a target quaternion for slerp; system/node
      // flights keep the user's current free orientation.
      const next: GalaxyCameraTarget = {
        ...target,
        quat: target.quat ? quatNormalize(target.quat) : null
      }
      targetRef.current = next
      focusedCoreRef.current = next.focusCore
      setFocusedCore(next.focusCore)
      onFocusCore(next.focusCore ?? '')
    },
    [onFocusCore]
  )

  const exitToOverview = useCallback(() => {
    hoveredNodeIdRef.current = null
    hoveredSunSlugRef.current = null
    followNodeIdRef.current = null
    onClearSelection?.()
    applyCameraTarget(cameraTargetForOverview())
  }, [applyCameraTarget, onClearSelection])

  const flyToSystem = useCallback(
    (slug: string) => {
      const { w, h } = dims()
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = null
      followNodeIdRef.current = null
      onClearSelection?.()
      applyCameraTarget(cameraTargetForSystem(layoutRef.current, slug, w, h))
    },
    [applyCameraTarget, dims, onClearSelection]
  )

  const flyToNode = useCallback(
    (node: GraphNode, keepSelection = false) => {
      const { w, h } = dims()
      if (!keepSelection) {
        onClearSelection?.()
      }
      hoveredNodeIdRef.current = node.id
      followNodeIdRef.current = node.id
      const animated = animatedPlanetsRef.current.get(node.id)
      const target = cameraTargetForNode(layoutRef.current, node.id, w, h)
      applyCameraTarget(animated ? { ...target, tx: animated.x, ty: animated.y, tz: animated.z } : target)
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
        // Guide navigation must keep an already-open note card (open_card).
        flyToNode(node, true)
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
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const syncReduced = () => {
      reducedRef.current = media.matches
    }
    syncReduced()
    media.addEventListener('change', syncReduced)
    spritesRef.current = {
      warm: buildGlowSprite('245, 226, 170'),
      cool: buildGlowSprite('176, 200, 224')
    }
    return () => {
      media.removeEventListener('change', syncReduced)
      spritesRef.current = null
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
      // Drop the backing store so the GPU surface is released immediately.
      canvas.width = 0
      canvas.height = 0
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
    // The galaxy volume/background is soft; render it slightly below the crisp
    // 2D layer DPR (lines, sphere mesh and note stars stay at full 1.5x).
    const previous = backgroundRef.current
    backgroundRef.current = buildGalaxyBackground(size.w, size.h, Math.min(1.25, dprFor(quality)), rim)
    if (previous) {
      previous.width = 0
      previous.height = 0
    }
    return () => {
      const current = backgroundRef.current
      backgroundRef.current = null
      if (current) {
        current.width = 0
        current.height = 0
      }
    }
  }, [size.w, size.h, quality, rim])

  // Recent notes come straight from graph nodes (updated_at), with a stable
  // path fallback when timestamps are equal or missing.
  const recentKey = `${cores.map(core => core.slug).join('|')}:${nodes.length}`
  useEffect(() => {
    const notes = nodes.filter(node => !node.is_core_hub && !node.unresolved && node.path)
    const stamp = (value: string | undefined): number => {
      const parsed = value ? Date.parse(value) : 0
      return Number.isFinite(parsed) ? parsed : 0
    }
    const sorted = [...notes].sort((a, b) => {
      const diff = stamp(b.updated) - stamp(a.updated)
      if (diff !== 0) {
        return diff
      }
      return a.path.localeCompare(b.path)
    })
    const latest: CosmosRecentItem[] = sorted.slice(0, 5).map(node => {
      const ts = stamp(node.updated)
      let time = ''
      if (ts > 0) {
        try {
          time = new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
        } catch {
          time = new Date(ts).toISOString().slice(11, 16)
        }
      }
      return { path: node.path, title: node.title || node.path, time }
    })
    setRecent(latest)
    setSparkline(Array.from({ length: 12 }, (_, index) => sorted.filter((_, rank) => rank % 12 === index).length))
  }, [locale, nodes, recentKey])

  useEffect(() => {
    const img = new Image()
    img.src = spaceBackdropUrl
    backdropImgRef.current = img
    return () => {
      if (backdropImgRef.current === img) {
        backdropImgRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      // Clean view: O and Esc always restore the HUD, regardless of focus.
      if (isHudRestoreKey(event, hudVisible)) {
        event.preventDefault()
        if (!event.repeat) {
          setHudVisible(true)
        }
        return
      }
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
  }, [exitToOverview, hudVisible])

  // Animate new/missing notes and the initial unseen new_paths set.
  useEffect(() => {
    const now = performance.now()
    const prev = prevLayoutRef.current
    const currentIds = new Set(layout.planets.map(planet => planet.node.id))
    const scheduleBirth = (path: string, index: number, at = now): boolean => {
      const planet = layout.planets.find(item => item.node.path === path)
      if (!planet || birthsRef.current.has(planet.node.id)) {
        return false
      }
      birthsRef.current.set(planet.node.id, { start: at + index * BIRTH_STAGGER_MS, path })
      return true
    }
    if (prev) {
      const prevIds = new Set(prev.planets.map(planet => planet.node.id))
      const added = layout.planets.filter(planet => !prevIds.has(planet.node.id))
      added.forEach((planet, index) => scheduleBirth(planet.node.path, index))
      const removed = prev.planets.filter(planet => !currentIds.has(planet.node.id))
      removed.forEach((planet, index) => {
        if (!deathsRef.current.some(item => item.path === planet.node.path)) {
          deathsRef.current.push({
            start: now + index * DEATH_STAGGER_MS,
            path: planet.node.path,
            x: animatedPlanetsRef.current.get(planet.node.id)?.x ?? planet.x,
            y: animatedPlanetsRef.current.get(planet.node.id)?.y ?? planet.y,
            z: animatedPlanetsRef.current.get(planet.node.id)?.z ?? planet.z
          })
        }
      })
    } else if (birthPaths.length > 0) {
      birthPaths.forEach((path, index) => {
        if (!initialBirthScheduledRef.current.has(path) && scheduleBirth(path, index)) {
          initialBirthScheduledRef.current.add(path)
        }
      })
    }
    // Initial unseen paths may arrive after the first graph snapshot.
    birthPaths.forEach((path, index) => {
      if (!initialBirthScheduledRef.current.has(path) && scheduleBirth(path, index)) {
        initialBirthScheduledRef.current.add(path)
      }
    })
    prevLayoutRef.current = layout
  }, [layout, birthPaths])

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
    let active = true
    let running = false
    let intersect = true
    const pause = () => {
      running = false
      if (raf) {
        window.cancelAnimationFrame(raf)
      }
      raf = 0
      lastTimeRef.current = 0
    }
    const schedule = () => {
      if (!active || running || document.hidden || !intersect) {
        return
      }
      running = true
      raf = window.requestAnimationFrame(draw)
    }
    const draw = (now: number) => {
      raf = 0
      running = false
      if (!active || document.hidden || !intersect) {
        lastTimeRef.current = 0
        return
      }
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
      if (target.quat) {
        const quatFactor = 1 - Math.exp(-Math.max(0, dt) * 4.4)
        camera.quat = quatSlerp(camera.quat, target.quat, quatFactor)
        if (quatAngleBetween(camera.quat, target.quat) < 0.002) {
          camera.quat = quatNormalize(target.quat)
          target.quat = null
        }
      }
      const spinWorld = (angle: number) => {
        if (!Number.isFinite(angle) || angle === 0) {
          return
        }
        const delta = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, angle)
        camera.quat = quatNormalize(quatMultiply(delta, camera.quat))
        if (target.quat) {
          target.quat = quatNormalize(quatMultiply(delta, target.quat))
        }
      }
      if (tourRef.current && !dragRef.current && !reducedRef.current) {
        spinWorld(dt * 0.085)
      }
      const current = layoutRef.current
      const focusCore = focusedCoreRef.current
      camera.camDist = cosmosCameraDistance(current.galaxyRadius)
      const macroLod = galaxyMacroLod(camera.zoom)
      const macroVisibility = clamp(1 - macroLod / 0.45, 0, 1)
      const deepZoomBridgeFade = clamp(1 - Math.max(0, camera.zoom - 1.8) / 1.2, 0, 1)
      if (!tourRef.current) {
        const interacting = Boolean(
          dragRef.current ||
            hoveredNodeIdRef.current ||
            hoveredSunSlugRef.current ||
            selectedIdRef.current ||
            focusCore
        )
        const rotation = galaxyRotationSpeed(camera.zoom, interacting, reducedRef.current)
        if (rotation > 0) {
          spinWorld(dt * rotation)
        }
      }
      const frame = galaxyOverviewFrame(current, w, h, camera.quat)
      camera.base = frame.base
      if (focusCore) {
        camera.cx = w * 0.5
        camera.cy = h * 0.54
      } else {
        camera.cx = frame.cx
        camera.cy = frame.cy
      }
      const camRig = cosmosCameraRig(camera)
      const systemDim = (slug: string) => (focusCore ? (slug === focusCore || slug === '__meteor__' ? 1 : 0.25) : 1)
      const focusNodeId = hoveredNodeIdRef.current ?? selectedIdRef.current
      const neighborIds = focusNodeId ? focusNeighborIds(current, focusNodeId) : new Set<string>()
      const hoverSun = hoveredSunSlugRef.current
      const proj = (x: number, y: number, z: number) => projectCosmosPoint(x, y, z, camera)

      const glRenderer = webglRendererRef.current
      if (glRenderer) {
        // WebGL2 owns the opaque deep-space + nebula background; keep 2D transparent.
        ctx.clearRect(0, 0, w, h)
      } else {
        if (backgroundRef.current) {
          ctx.drawImage(backgroundRef.current, 0, 0, w, h)
        } else {
          ctx.fillStyle = '#050507'
          ctx.fillRect(0, 0, w, h)
        }
        // Fallback backdrop: same 10% Milky Way texture when WebGL2 is unavailable.
        const backdropImg = backdropImgRef.current
        if (backdropImg && backdropImg.complete && backdropImg.naturalWidth > 0) {
          ctx.save()
          ctx.globalAlpha = 0.1
          const scale = Math.max(w / backdropImg.naturalWidth, h / backdropImg.naturalHeight)
          const dw = backdropImg.naturalWidth * scale
          const dh = backdropImg.naturalHeight * scale
          ctx.drawImage(backdropImg, (w - dw) / 2, (h - dh) / 2, dw, dh)
          ctx.restore()
        }
        // Fallback disk haze; source-over and capped to RGB(18,22,32).
        const origin = proj(0, 0, 0)
        const diskPx = current.maxExtent * camera.base * camera.zoom * origin.scale * 0.94
        if (diskPx > 6) {
          const haze = ctx.createRadialGradient(origin.x, origin.y, 0, origin.x, origin.y, diskPx)
          haze.addColorStop(0, 'rgba(18, 22, 32, 0.16)')
          haze.addColorStop(0.55, 'rgba(14, 18, 26, 0.09)')
          haze.addColorStop(0.84, 'rgba(8, 10, 15, 0.03)')
          haze.addColorStop(1, 'rgba(8, 10, 15, 0)')
          ctx.save()
          ctx.globalCompositeOperation = 'source-over'
          ctx.fillStyle = haze
          ctx.beginPath()
          ctx.arc(origin.x, origin.y, diskPx, 0, TAU)
          ctx.fill()
          ctx.restore()
        }
      }

      if (glRenderer) {
        glRenderer.draw({
          camera,
          layout: current,
          width: w,
          height: h,
          dpr: Math.min(1.25, dpr),
          focusCore,
          focusNodeActive: Boolean(focusNodeId),
          density: starDensityRef.current,
          rim: rimRef.current / 100,
          reducedMotion: reducedRef.current,
          zoomFade: galaxyZoomFade(camera.zoom),
          macroLod
        })
      } else {
        // Canvas 2D fallback for environments without WebGL2.
        const dustFraction = clamp(starDensityRef.current, 0.1, 1.2)
        const dustCount = Math.ceil(current.dust.length * dustFraction)
        const dustStep = current.dust.length / Math.max(1, dustCount)
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        for (let index = 0; index < dustCount; index += 1) {
          const dust = current.dust[Math.min(current.dust.length - 1, Math.floor(index * dustStep))]!
          const point = proj(dust.x, dust.y, dust.z)
          if (point.x < -4 || point.y < -4 || point.x > w + 4 || point.y > h + 4) {
            continue
          }
          const depthNorm = clamp((point.depth + current.maxExtent) / (2 * current.maxExtent), 0, 1)
          const alpha = clamp(dust.alpha * (0.8 + 0.15 * depthNorm) * systemDim(dust.systemSlug) * (focusNodeId ? 0.6 : 1), 0, 0.9)
          const dot = clamp(dust.size * (0.78 + 0.25 * depthNorm), 0.6, 1.6)
          ctx.globalAlpha = alpha
          ctx.fillStyle = dust.cool ? '#8a95a8' : '#a99f86'
          ctx.fillRect(point.x - dot / 2, point.y - dot / 2, dot, dot)
        }
        ctx.restore()
      }

      // Deep-space background stars: tiny, twinkling, slow parallax.
      {
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        const count = 430
        const pax = reducedRef.current ? 0 : -camRig.forward.x * 26 - camera.tx * 5
        const pay = reducedRef.current ? 0 : camRig.forward.z * 18 - camera.ty * 5
        for (let index = 0; index < count; index += 1) {
          const h1 = hashStringRuntime(`bgx:${index}`)
          const h2 = hashStringRuntime(`bgy:${index}`)
          const h3 = hashStringRuntime(`bgl:${index}`)
          const x = ((h1 * w + pax) % w + w) % w
          const y = ((h2 * h + pay) % h + h) % h
          const twinkle = reducedRef.current ? 1 : 0.72 + 0.28 * Math.sin(now * 0.00045 + index * 1.9)
          const alpha = (0.12 + 0.38 * h3) * twinkle
          const size = 1 + (index % 3 === 0 ? 0.5 : 0)
          ctx.fillStyle = h3 > 0.5 ? `rgba(168, 190, 216, ${alpha})` : `rgba(239, 224, 176, ${alpha})`
          ctx.fillRect(x, y, size, size)
        }
        ctx.restore()
      }

      // One line per shared concentric shell (never one per note). Alpha is
      // ~0.085-0.105 at the default Orbit Lines slider (about 90% transparent);
      // even the 100% slider stays a delicate guide, never a bright fat ring.
      if (showOrbitsRef.current && linkLinesRef.current > 0 && macroLod < 0.75) {
        ctx.save()
        const camDistOrbit = camera.camDist ?? COSMOS_FOCAL
        const orbitSegments = camera.zoom > 3 ? 128 : 88
        const orbitGain = Math.min(1.8, 0.45 + 0.55 * (linkLinesRef.current / 6))
        for (const system of current.systems) {
          const dim = systemDim(system.slug)
          const sunPoint = proj(system.x, system.y, system.z)
          const isFocused = focusCore === system.slug
          const detailed = isFocused || (camera.zoom >= 1.6 && !macroLod)
          if (!detailed) {
            continue
          }
          if (
            sunPoint &&
            !isFocused &&
            (sunPoint.x < -60 || sunPoint.x > w + 60 || sunPoint.y < -60 || sunPoint.y > h + 60)
          ) {
            continue
          }
          const orbitAlpha = (isFocused ? 0.105 : 0.085) * dim * orbitGain * (1 - macroLod * 0.85)
          for (const ring of system.rings) {
            if (ring.count <= 0 || ring.ambient) {
              continue
            }
            ctx.beginPath()
            let drawing = false
            let broken = false
            for (let step = 0; step <= orbitSegments; step += 1) {
              const angle = (step / orbitSegments) * TAU
              const local = localOrbitPoint(ring, angle, ring.radius, 0)
              const point = proj(system.x + local.x, system.y + local.y, system.z + local.z)
              if (point.depth > camDistOrbit - 1.5) {
                drawing = false
                broken = true
                continue
              }
              if (!drawing) {
                ctx.moveTo(point.x, point.y)
                drawing = true
              } else {
                ctx.lineTo(point.x, point.y)
              }
            }
            if (!broken) {
              ctx.closePath()
            }
            ctx.strokeStyle = rgba(system.isMain ? WARM : system.tint, orbitAlpha)
            ctx.lineWidth = 0.55
            ctx.stroke()
          }
        }
        ctx.restore()
      }
      // Local belt dust: crisp star grains bound to each belt's angular motion,
      // drawn only when the system is detailed/focused and fading with macro LOD.
      const localDustFade = clamp(1 - macroLod / 0.55, 0, 1)
      if (current.localDust.length > 0 && localDustFade > 0.01) {
        const deltaByRing = new Map<string, number>()
        for (const planet of current.planets) {
          if (deltaByRing.has(planet.ringId)) {
            continue
          }
          const currentAngle = orbitAnglesRef.current.get(planet.node.id) ?? planet.angle
          deltaByRing.set(planet.ringId, currentAngle - (planet.baseAngle ?? planet.angle))
        }
        const camDistDust = camera.camDist ?? COSMOS_FOCAL
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        for (const system of current.systems) {
          const isFocused = focusCore === system.slug
          const detailed = isFocused || (camera.zoom >= 1.6 && !macroLod)
          if (!detailed) {
            continue
          }
          const sunPoint = proj(system.x, system.y, system.z)
          if (
            !isFocused &&
            (sunPoint.x < -180 || sunPoint.x > w + 180 || sunPoint.y < -180 || sunPoint.y > h + 180)
          ) {
            continue
          }
          const dim = systemDim(system.slug)
          const warmColor = system.isMain ? '#efe0b0' : mixHex(system.tint, '#efe0b0', 0.68)
          const coolColor = system.isMain ? '#cfd9e8' : mixHex(system.tint, '#cfe0f2', 0.45)
          // Two batched passes (warm ivory, then cool spectral tint) keep
          // thousands of grains fast without rebuilding a colour string each.
          for (let pass = 0; pass < 2; pass += 1) {
            const wantCool = pass === 1
            ctx.fillStyle = wantCool ? coolColor : warmColor
            for (const grain of current.localDust) {
              if (grain.systemSlug !== system.slug || grain.cool !== wantCool) {
                continue
              }
              const delta = deltaByRing.get(grain.ringId) ?? 0
              const local = localOrbitPoint(
                { incl: 0, tiltX: grain.tiltX, tiltZ: grain.tiltZ, ellipse: grain.ellipse },
                grain.angle + delta,
                grain.radius,
                grain.orbitY
              )
              const point = proj(system.x + local.x, system.y + local.y, system.z + local.z)
              if (point.depth > camDistDust - 1.5) {
                continue
              }
              const alpha = grain.alpha * localDustFade * dim * (0.82 + 0.18 * clamp(point.scale, 0, 1.5))
              if (alpha < 0.02) {
                continue
              }
              ctx.globalAlpha = Math.min(0.82, alpha)
              const size = clamp(grain.size, 1, 2.2)
              ctx.fillRect(point.x - size / 2, point.y - size / 2, size, size)
            }
          }
          ctx.globalAlpha = 1
        }
        ctx.restore()
      }

      // Comets: rare 3D gravity-deflected flybys from the outer Oort cloud.
      if (cometsRef.current && !reducedRef.current && qualityRef.current !== 'performance') {
        const masses: GravityMass[] = current.systems.map(system => ({
          pos: { x: system.x, y: system.y, z: system.z },
          // Mass follows the spectral class: red dwarf pulls weakly, blue giant strongly.
          mass: system.isMain ? Math.max(2.2, system.mass * 1.4) : system.mass
        }))
        if (now >= nextCometAtRef.current) {
          nextCometAtRef.current = now + 8000 + Math.random() * 10000
          const angle = Math.random() * TAU
          cometViewsRef.current.push(
            createComet(
              { x: 0, y: 0, z: 0 },
              current.maxExtent * (1.08 + Math.random() * 0.2),
              current.maxExtent * 0.09,
              angle,
              26 + Math.random() * 8
            )
          )
          if (cometViewsRef.current.length > 2) {
            cometViewsRef.current.shift()
          }
        }
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        const frameDt = 1 / 60
        cometViewsRef.current = cometViewsRef.current
          .map(comet => stepComet(comet, masses, frameDt, { maxTail: 30, sunRadius: 0.22 }))
          .filter(comet => !comet.dead && comet.age < comet.life)
        for (const comet of cometViewsRef.current) {
          const fade = comet.opacity
          if (fade <= 0.01) {
            continue
          }
          const head = proj(comet.pos.x, comet.pos.y, comet.pos.z)
          const tailPoints = comet.tail.slice(-Math.max(8, Math.round(10 + comet.brightness * 18)))
          if (tailPoints.length >= 2) {
            const first = proj(tailPoints[0].x, tailPoints[0].y, tailPoints[0].z)
            const grad = ctx.createLinearGradient(first.x, first.y, head.x, head.y)
            grad.addColorStop(0, 'rgba(150, 170, 200, 0)')
            grad.addColorStop(0.65, `rgba(170, 190, 220, ${0.18 * fade})`)
            grad.addColorStop(1, `rgba(227, 211, 165, ${0.62 * fade * comet.brightness})`)
            ctx.strokeStyle = grad
            ctx.lineWidth = 1.1
            ctx.beginPath()
            tailPoints.forEach((point, index) => {
              const projected = proj(point.x, point.y, point.z)
              if (index === 0) ctx.moveTo(projected.x, projected.y)
              else ctx.lineTo(projected.x, projected.y)
            })
            ctx.stroke()
          }
          const headAlpha = clamp(0.9 * fade, 0, 0.9)
          const halo = ctx.createRadialGradient(head.x, head.y, 0, head.x, head.y, 4.2 * comet.brightness)
          halo.addColorStop(0, `rgba(237, 230, 214, ${headAlpha})`)
          halo.addColorStop(0.3, `rgba(200, 215, 235, ${0.35 * fade})`)
          halo.addColorStop(1, 'rgba(200, 215, 235, 0)')
          ctx.fillStyle = halo
          ctx.beginPath()
          ctx.arc(head.x, head.y, 4.2 * comet.brightness, 0, TAU)
          ctx.fill()
        }
        ctx.restore()
      }

      // Cross-core bridge arcs: soft at rest, lifted into view on sun/node hover.
      const quietBridgeScale = Math.min(1, 110 / Math.max(1, current.bridges.length))
      const bridgeAlpha = (bridge: GalaxyBridge): number => {
        if (bridge.kind === 'spine') {
          const highlighted = hoverSun === bridge.toSystem || focusCore === bridge.toSystem
          return (highlighted ? 0.2 : 0.035) * macroVisibility * deepZoomBridgeFade
        }
        const highlighted =
          (focusNodeId && (bridge.sourceId === focusNodeId || bridge.targetId === focusNodeId)) ||
          (hoverSun && (bridge.fromSystem === hoverSun || bridge.toSystem === hoverSun))
        return (highlighted ? 0.3 : 0.04 * quietBridgeScale) * macroVisibility * deepZoomBridgeFade
      }
      ctx.save()
      for (const bridge of current.bridges) {
        if (!showCrossLinksRef.current && bridge.kind === 'edge') {
          continue
        }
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
        ctx.strokeStyle =
          bridge.kind === 'spine' ? rgba(WARM, bridgeAlpha(bridge) * dim) : rgba('#7ea8d4', bridgeAlpha(bridge) * dim)
        ctx.lineWidth = bridge.kind === 'spine' ? 0.7 : 0.6
        ctx.stroke()
      }
      ctx.restore()

      // Project stars and suns once; rays and labels reuse these points.
      interface SunView {
        system: GalaxySystem
        point: ProjectedPoint
        radius: number
        rawRadius: number
        dim: number
      }
      const sunViews: SunView[] = current.systems.map(system => {
        const point = proj(system.x, system.y, system.z)
        const rawRadius = Math.max(4.5, system.sunRadius * camera.base * point.scale * 1.25)
        const radius = clampSunScreenRadius(rawRadius, system.isMain, system.spectral.radiusScale)
        return {
          system,
          point,
          radius,
          rawRadius,
          dim: systemDim(system.slug) * (system.isMain ? 1 - macroLod * 0.65 : 1)
        }
      })
      const sunBySlug = new Map(sunViews.map(view => [view.system.slug, view]))

      // Live orbital motion with a single animated position source for render,
      // hover rays, labels, hit-testing and camera follow.
      const prevNow = orbitPrevNowRef.current
      orbitPrevNowRef.current = now
      const dtSec = prevNow === null ? 0 : clamp((now - prevNow) / 1000, 0, 0.05)
      const motionActive = !reducedRef.current
      const systemBySlug = new Map(current.systems.map(system => [system.slug, system]))
      const hoveredPlanetSlug = hoveredNodeIdRef.current
        ? current.planetByNodeId.get(hoveredNodeIdRef.current)?.systemSlug
        : null
      const selectedPlanetSlug = selectedIdRef.current
        ? current.planetByNodeId.get(selectedIdRef.current)?.systemSlug
        : null
      const dynamicPositions = new Map<string, Vec3>()
      const brakes = orbitBrakesRef.current
      if (motionActive && dtSec > 0) {
        for (const system of current.systems) {
          const hovered =
            hoveredSunSlugRef.current === system.slug ||
            hoveredPlanetSlug === system.slug ||
            selectedPlanetSlug === system.slug
          const previous = brakes.get(system.slug) ?? 1
          brakes.set(system.slug, stepOrbitBrake(previous, hovered, dtSec))
        }
      }
      const orbitAngles = orbitAnglesRef.current
      for (const planet of current.planets) {
        const nodeId = planet.node.id
        let angle = orbitAngles.get(nodeId)
        if (angle === undefined) {
          angle = planet.angle
        }
        const brake =
          planet.systemSlug === '__meteor__' ? 1 : (brakes.get(planet.systemSlug) ?? 1)
        if (motionActive && dtSec > 0) {
          angle += planet.angularSpeed * dtSec * brake
        }
        orbitAngles.set(nodeId, angle)
        const system = systemBySlug.get(planet.systemSlug) ?? { x: 0, y: 0, z: 0 }
        dynamicPositions.set(nodeId, planetPositionAt(planet, system, angle))
      }
      animatedPlanetsRef.current = dynamicPositions
      if (followNodeIdRef.current) {
        const followed = dynamicPositions.get(followNodeIdRef.current)
        if (followed) {
          targetRef.current.tx = followed.x
          targetRef.current.ty = followed.y
          targetRef.current.tz = followed.z
        }
      }

      const meteorDrift = now * 0.000012
      const projectPlanetPoint = (planet: GalaxyPlanet): ProjectedPoint => {
        const animated = dynamicPositions.get(planet.node.id) ?? planet
        return proj(animated.x, animated.y, animated.z)
      }
      // Top ~8% notes by degree stay as bright anchors at galaxy scale.
      const rankedDegrees = current.planets
        .filter(planet => !planet.meteor)
        .map(planet => planet.node.degree)
        .sort((a, b) => b - a)
      const importantCount = Math.max(1, Math.ceil(rankedDegrees.length * 0.08))
      const importantDegree = rankedDegrees[Math.min(rankedDegrees.length - 1, importantCount - 1)] ?? 0
      const planetViews = current.planets.map(planet => {
        const point = projectPlanetPoint(planet)
        const depthNorm = clamp((point.depth + current.maxExtent) / (2 * current.maxExtent), 0, 1)
        const dim = systemDim(planet.systemSlug)
        const focusDim = focusNodeId && !neighborIds.has(planet.node.id) ? 0.32 : 1
        const neighborBright = focusNodeId && planet.node.id !== focusNodeId && neighborIds.has(planet.node.id) ? 1.18 : 1
        const searchMatch = matchedIdsRef.current.has(planet.node.id)
        const isFocus = planet.node.id === focusNodeId
        const isSelected = planet.node.id === selectedIdRef.current
        const guided = guideHighlightsRef.current.has(planet.node.path)
        const alpha = clamp(
          planet.brightness * (0.86 + 0.24 * depthNorm) * dim * focusDim * neighborBright * (guided ? 1.25 : 1),
          0,
          0.94
        )
        const nodeScale = nodeZoomScale(camera.zoom)
        const coreRadius = clamp(planet.size * (1.35 + 0.25 * depthNorm), 1.8, 3.2) * (guided ? 1.08 : 1) * nodeScale
        const significant =
          isSelected ||
          isFocus ||
          searchMatch ||
          guided ||
          (importantDegree > 0 && planet.node.degree >= importantDegree)
        const macroFade = significant ? 1 - macroLod * 0.35 : clamp(1 - macroLod / 0.6, 0, 1)
        return { planet, point, depthNorm, dim, alpha, coreRadius, focusDim, searchMatch, isFocus, isSelected, guided, significant, macroFade }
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

      // Crisp focus rays: warm local intra-core rays vs thin cool cross-core arcs.
      if (focusNodeId) {
        const from = nodeProjection.get(focusNodeId)
        if (from) {
          const rays = incidentEdges(current.edges, focusNodeId)
          ctx.save()
          ctx.globalCompositeOperation = 'source-over'
          for (const edge of rays) {
            const otherId = edge.source === focusNodeId ? edge.target : edge.source
            const to = nodeProjection.get(otherId)
            if (!to) {
              continue
            }
            const cross = Boolean(edge.cross_core)
            if (cross && !showCrossLinksRef.current) {
              continue
            }
            const gradient = ctx.createLinearGradient(from.x, from.y, to.x, to.y)
            if (cross) {
              gradient.addColorStop(0, `rgba(126, 168, 212, ${FOCUS_RAY_FAR_ALPHA + 0.1})`)
              gradient.addColorStop(1, 'rgba(126, 168, 212, 0.25)')
              ctx.setLineDash([4, 3])
              ctx.lineWidth = 0.65
            } else {
              gradient.addColorStop(0, `rgba(239, 224, 176, ${FOCUS_RAY_NEAR_ALPHA})`)
              gradient.addColorStop(1, `rgba(239, 224, 176, ${FOCUS_RAY_FAR_ALPHA})`)
              ctx.setLineDash([])
              ctx.lineWidth = 0.8
            }
            ctx.beginPath()
            ctx.moveTo(from.x, from.y)
            ctx.quadraticCurveTo(
              (from.x + to.x) / 2 + (cross ? 0 : 0),
              (from.y + to.y) / 2 - (cross ? 14 : 0),
              to.x,
              to.y
            )
            ctx.strokeStyle = gradient
            ctx.stroke()
          }
          ctx.setLineDash([])
          ctx.restore()
        }
      }

      const sprites = spritesRef.current
      const glowScale = clamp(0.5 + glowRef.current / 200, 0.5, 1)
      const drawGlow = (sprite: HTMLCanvasElement | undefined, x: number, y: number, radius: number, alpha: number) => {
        if (!sprite || alpha <= 0.004 || radius <= 0.5) {
          return
        }
        // Soft halo and readable alpha, source-over to avoid additive blobs.
        const safeRadius = Math.max(1, Math.min(radius, 96))
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        ctx.globalAlpha = clamp(alpha * glowScale, 0, 0.42)
        ctx.drawImage(sprite, x - safeRadius, y - safeRadius, safeRadius * 2, safeRadius * 2)
        ctx.restore()
      }

      const drawSunArc = (
        system: GalaxySystem,
        radius: number,
        tiltX: number,
        tiltZ: number,
        start: number,
        end: number,
        segments: number,
        stroke: string,
        width: number,
        dim: number,
        alpha: number
      ) => {
        ctx.save()
        ctx.globalCompositeOperation = 'source-over'
        ctx.strokeStyle = stroke
        ctx.globalAlpha = clamp(alpha * dim, 0, 1)
        ctx.lineWidth = width
        ctx.lineCap = 'round'
        ctx.beginPath()
        const camDist = camera.camDist ?? COSMOS_FOCAL
        let drawing = false
        let broken = false
        for (let step = 0; step <= segments; step += 1) {
          const angle = start + ((end - start) * step) / Math.max(1, segments)
          const local = localOrbitPoint({ incl: 0, tiltX, tiltZ }, angle, radius)
          const p = proj(system.x + local.x, system.y + local.y, system.z + local.z)
          if (p.depth > camDist - 1.5) {
            drawing = false
            broken = true
            continue
          }
          if (!drawing) {
            ctx.moveTo(p.x, p.y)
            drawing = true
          } else {
            ctx.lineTo(p.x, p.y)
          }
        }
        if (!broken && Math.abs(end - start - TAU) < 1e-4) {
          ctx.closePath()
        }
        ctx.stroke()
        ctx.restore()
      }

      // Suns: MAIN CORE is the galactic hub — a compact warm heart with a dark
      // gold accretion ring, a 1.4× geodesic sphere and a slow counter-rotating
      // astrolabe ring with delicate arcs. Sub-cores stay simple smooth spheres.
      if (!hideSunsRef.current && macroLod > 0.01) {
        // Macro LOD: each local system merges into one soft spectral cluster glow.
        for (const view of sunViews) {
          const { system, point, radius, dim } = view
          const haloRadius = Math.max(radius * 3.4, system.extent * camera.base * camera.zoom * point.scale * 1.12)
          if (haloRadius <= 1) {
            continue
          }
          const cluster = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, haloRadius)
          cluster.addColorStop(0, rgba(system.tint, 0.3 * macroLod * dim))
          cluster.addColorStop(0.38, rgba(system.tint, 0.16 * macroLod * dim))
          cluster.addColorStop(1, rgba(system.tint, 0))
          ctx.save()
          ctx.globalCompositeOperation = 'source-over'
          ctx.fillStyle = cluster
          ctx.beginPath()
          ctx.arc(point.x, point.y, haloRadius, 0, TAU)
          ctx.fill()
          ctx.restore()
        }
      }
      if (!hideSunsRef.current) {
        for (const view of sunViews) {
          const { system, point, radius, rawRadius, dim } = view
          const isHover = hoverSun === system.slug
          const isMain = system.isMain
          const ringScale = radius / Math.max(0.001, rawRadius)
          const sprite = isMain ? sprites?.warm : system.cool ? sprites?.cool : sprites?.warm
          drawGlow(sprite, point.x, point.y, radius * (isMain ? 2.6 : 2.35), (isHover ? 0.42 : isMain ? 0.36 : 0.32) * dim)
          // Soft living star core: compact bright body + spherical tinted corona.
          {
            const coreRadius = radius * (isMain ? 1.05 : 0.96)
            const core = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, coreRadius)
            if (isMain) {
              core.addColorStop(0, `rgba(255, 248, 228, ${clamp(0.82 * dim * glowScale, 0, 1)})`)
              core.addColorStop(0.24, `rgba(250, 230, 184, ${clamp(0.58 * dim * glowScale, 0, 1)})`)
              core.addColorStop(0.5, `rgba(239, 214, 164, ${clamp(0.26 * dim * glowScale, 0, 1)})`)
              core.addColorStop(0.78, `rgba(214, 184, 138, ${clamp(0.08 * dim * glowScale, 0, 1)})`)
              core.addColorStop(1, 'rgba(214, 184, 138, 0)')
            } else {
              const hot = mixHex(system.tint, '#fff7e6', 0.55)
              core.addColorStop(0, rgba(hot, clamp(0.76 * dim * glowScale, 0, 1)))
              core.addColorStop(0.26, rgba(mixHex(system.tint, '#ffffff', 0.2), clamp(0.48 * dim * glowScale, 0, 1)))
              core.addColorStop(0.56, rgba(system.tint, clamp(0.2 * dim * glowScale, 0, 1)))
              core.addColorStop(0.82, rgba(system.tint, clamp(0.05 * dim * glowScale, 0, 1)))
              core.addColorStop(1, rgba(system.tint, 0))
            }
            ctx.save()
            ctx.globalCompositeOperation = 'source-over'
            ctx.fillStyle = core
            ctx.beginPath()
            ctx.arc(point.x, point.y, coreRadius, 0, TAU)
            ctx.fill()
            ctx.restore()
          }
          // Smooth lat-long wireframe sphere. Each meridian/parallel is its own
          // closed path, so no segment can bridge across the sphere interior.
          const meshRadius = (radius * (isMain ? 0.92 : 0.86)) / Math.max(0.0001, camera.base * point.scale)
          const spin = isMain ? now * 0.00011 : now * 0.00011 + hashStringRuntime(system.slug) * 1.4
          const tilt = 0.28
          const camDistMesh = camera.camDist ?? COSMOS_FOCAL
          const strokeSphereCircle = (pointAt: (angle: number) => Vec3, segments = 72) => {
            ctx.beginPath()
            let drawing = false
            let broken = false
            for (let step = 0; step <= segments; step += 1) {
              const local = pointAt((step / segments) * TAU)
              const spun = rotateY(local, spin)
              const tilted = rotateX(spun, tilt)
              const p = proj(
                system.x + tilted.x * meshRadius,
                system.y + tilted.y * meshRadius,
                system.z + tilted.z * meshRadius
              )
              if (p.depth > camDistMesh - 1.5) {
                drawing = false
                broken = true
                continue
              }
              if (!drawing) {
                ctx.moveTo(p.x, p.y)
                drawing = true
              } else {
                ctx.lineTo(p.x, p.y)
              }
            }
            if (!broken) {
              ctx.closePath()
            }
            ctx.stroke()
          }
          ctx.save()
          ctx.globalCompositeOperation = 'source-over'
          ctx.strokeStyle = isMain ? '#efe0b0' : rgba(system.tint, (isHover ? 0.8 : 0.5) * dim)
          ctx.globalAlpha = isMain ? clamp(0.26 * dim, 0, 0.3) : clamp(0.24 * dim, 0, 0.3)
          ctx.lineWidth = isMain ? 0.62 : 0.58
          const meridians = isMain ? 4 : 3
          for (let m = 0; m < meridians; m += 1) {
            const lon = (m / meridians) * Math.PI
            strokeSphereCircle(angle => ({
              x: Math.sin(angle) * Math.cos(lon),
              y: Math.cos(angle),
              z: Math.sin(angle) * Math.sin(lon)
            }))
          }
          const parallels = isMain ? [-0.52, 0.52] : [0]
          for (const lat of parallels) {
            const cosLat = Math.cos(lat)
            const sinLat = Math.sin(lat)
            strokeSphereCircle(angle => ({
              x: cosLat * Math.cos(angle),
              y: sinLat,
              z: cosLat * Math.sin(angle)
            }))
          }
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
              // Keep the system label above the bottom command dock on close-ups.
              labelY = Math.min(h - 118, frontY + 11)
            }
            ctx.save()
            ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace'
            ;(ctx as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = '0.12em'
            ctx.textAlign = 'center'
            ctx.textBaseline = 'middle'
            ctx.shadowColor = 'rgba(4, 6, 10, 0.95)'
            ctx.shadowBlur = 5
            const labelRgb = system.isMain ? [236, 232, 222] : rgbTuple(system.tint)
            const labelAlpha =
              (isHover ? 0.95 : focusCore && system.slug !== focusCore ? 0.18 : 0.78) * dim * macroVisibility
            ctx.fillStyle = `rgba(${labelRgb[0]}, ${labelRgb[1]}, ${labelRgb[2]}, ${labelAlpha})`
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
        const macroFade = view.macroFade
        if (macroFade < 0.01 && !isSelected && !isFocus && !searchMatch && !guided) {
          continue
        }
        const system = current.systems.find(item => item.slug === planet.systemSlug)
        const birth = birthsRef.current.get(planet.node.id)
        let birthAlpha = 1
        let birthScale = 1
        if (birth) {
          if (now < birth.start) {
            continue
          }
          const phase = birthPhase(now - birth.start, reducedRef.current)
          if (phase.active) {
            birthAlpha = phase.starAlpha
            birthScale = phase.starScale
          }
        }
        const drawCore = coreRadius * birthScale
        // Short readable radial halo (7–13 px, alpha 0.22–0.42 after glow slider).
        const haloRadius =
          (planet.meteor
            ? 3.2
            : 7 + (planet.brightness >= 0.75 ? 5.5 : planet.brightness >= 0.45 ? 2.2 : 0) + depthNorm * 1.1) *
          (0.75 + 0.25 * nodeZoomScale(camera.zoom))
        const haloAlpha = planet.meteor ? 0.14 : planet.brightness >= 0.75 ? 0.46 : planet.brightness >= 0.45 ? 0.36 : 0.26
        drawGlow(
          system?.cool ? sprites?.cool : sprites?.warm,
          point.x,
          point.y,
          haloRadius * (0.5 + 0.5 * birthScale),
          haloAlpha * birthAlpha * macroFade * (isSelected || isFocus ? 1.08 : 1) * (guided ? 1.08 : 1)
        )
        const bodyColor =
          isSelected ? '#ffe0a0' : planet.brightness >= 0.75 ? BRIGHT_CORE : system?.cool ? BODY_COOL : BODY_WARM
        ctx.save()
        ctx.globalAlpha = clamp(alpha * birthAlpha * macroFade, 0, 1)
        if (planet.meteor) {
          // Stone-ash angular shard for belt notes with degree === 0.
          const shard = drawCore + 1.9
          ctx.translate(point.x, point.y)
          ctx.rotate(planet.angle + meteorDrift)
          ctx.fillStyle = '#9b9890'
          ctx.strokeStyle = 'rgba(210, 206, 195, 0.7)'
          ctx.lineWidth = 0.75
          ctx.beginPath()
          ctx.moveTo(0, -shard)
          ctx.lineTo(shard * 0.72, -shard * 0.1)
          ctx.lineTo(shard * 0.36, shard)
          ctx.lineTo(-shard * 0.62, shard * 0.26)
          ctx.lineTo(-shard * 0.78, -shard * 0.34)
          ctx.closePath()
          ctx.fill()
          ctx.stroke()
          ctx.restore()
        } else {
          ctx.fillStyle = bodyColor
          ctx.beginPath()
          ctx.arc(point.x, point.y, drawCore, 0, TAU)
          ctx.fill()
          const sparkRadius =
            planet.brightness >= 0.75 || isSelected
              ? Math.max(2.28, drawCore * 0.72)
              : planet.brightness >= 0.55
                ? Math.max(1.55, drawCore * 0.43)
                : 0
          if (sparkRadius > 0) {
            // Tiny white spark in bright/mid hubs; clipped pixels stay punctual, not blobby.
            ctx.fillStyle = isSelected ? 'rgba(255, 255, 255, 0.99)' : 'rgba(255, 255, 255, 0.96)'
            ctx.beginPath()
            ctx.arc(point.x, point.y, sparkRadius, 0, TAU)
            ctx.fill()
          }
          ctx.restore()
        }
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
        if (macroFade > 0.05 || isSelected || isFocus || searchMatch || guided) {
          pushedHits.push({ kind: 'planet', node: planet.node, x: point.x, y: point.y, radius: Math.max(7, coreRadius + 6) })
        }
      }
      hitsRef.current = pushedHits

      // Birth (mini-nova) and death (collapse + comet shards) star animations.
      if (!reducedRef.current) {
        for (const [nodeId, life] of Array.from(birthsRef.current.entries())) {
          const elapsed = now - life.start
          const planet = current.planetByNodeId.get(nodeId)
          if (elapsed >= BIRTH_DURATION_MS || !planet) {
            if (elapsed >= BIRTH_DURATION_MS) {
              birthsRef.current.delete(nodeId)
            }
            continue
          }
          if (elapsed < 0) {
            continue
          }
          const phase = birthPhase(elapsed, false)
          const animated = animatedPlanetsRef.current.get(nodeId) ?? planet
          const point = proj(animated.x, animated.y, animated.z)
          const system = current.systems.find(item => item.slug === planet.systemSlug)
          const tint = system?.tint ?? '#ffe0a0'
          ctx.save()
          const burstRadius = 8 + 32 * phase.progress
          if (phase.flash > 0.01) {
            const flash = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, burstRadius)
            flash.addColorStop(0, `rgba(255, 250, 236, ${0.95 * phase.flash})`)
            flash.addColorStop(0.35, rgba(tint, 0.65 * phase.flash))
            flash.addColorStop(1, rgba(tint, 0))
            ctx.fillStyle = flash
            ctx.beginPath()
            ctx.arc(point.x, point.y, burstRadius, 0, TAU)
            ctx.fill()
          }
          if (phase.ring > 0.01) {
            ctx.strokeStyle = rgba(tint, 0.85 * phase.ring)
            ctx.lineWidth = 1.4
            ctx.beginPath()
            ctx.arc(point.x, point.y, 6 + 34 * phase.progress, 0, TAU)
            ctx.stroke()
          }
          if (phase.sparks > 0.01) {
            const count = 18
            for (let index = 0; index < count; index += 1) {
              const angle = (index / count) * TAU + hashStringRuntime(`${nodeId}:b:${index}`) * 0.5
              const speed = 16 + hashStringRuntime(`${nodeId}:s:${index}`) * 24
              const dist = 4 + speed * phase.progress
              const sx = point.x + Math.cos(angle) * dist
              const sy = point.y + Math.sin(angle) * dist * 0.78
              ctx.fillStyle = rgba(index % 3 === 0 ? '#fff3d6' : tint, 0.9 * phase.sparks)
              ctx.beginPath()
              ctx.arc(sx, sy, 1.25 + (index % 2) * 0.6, 0, TAU)
              ctx.fill()
            }
          }
          if (phase.progress < 0.82) {
            const rayAlpha = (1 - phase.progress / 0.82) * 0.75
            for (const neighborId of Array.from(current.adjacency.get(nodeId) ?? []).slice(0, 5)) {
              const other = current.planetByNodeId.get(neighborId)
              if (other) {
                const tx2 = proj(other.x, other.y, other.z)
                ctx.strokeStyle = rgba(tint, rayAlpha)
                ctx.lineWidth = 0.65
                ctx.beginPath()
                ctx.moveTo(point.x, point.y)
                ctx.lineTo(tx2.x, tx2.y)
                ctx.stroke()
                continue
              }
              const neighborSystem = current.systems.find(item => item.slug === current.systemByNodeId.get(neighborId))
              if (!neighborSystem) {
                continue
              }
              const ts = proj(neighborSystem.x, neighborSystem.y, neighborSystem.z)
              ctx.strokeStyle = rgba(tint, rayAlpha)
              ctx.lineWidth = 0.65
              ctx.beginPath()
              ctx.moveTo(point.x, point.y)
              ctx.lineTo(ts.x, ts.y)
              ctx.stroke()
            }
          }
          ctx.restore()
        }
        for (let index = deathsRef.current.length - 1; index >= 0; index -= 1) {
          const death = deathsRef.current[index]!
          const elapsed = now - death.start
          if (elapsed >= DEATH_DURATION_MS) {
            deathsRef.current.splice(index, 1)
            continue
          }
          if (elapsed < 0) {
            continue
          }
          const phase = deathPhase(elapsed, false)
          const point = proj(death.x, death.y, death.z)
          ctx.save()
          if (phase.collapse > 0.01) {
            ctx.strokeStyle = `rgba(239, 224, 176, ${0.85 * phase.collapse})`
            ctx.lineWidth = 1.6
            ctx.beginPath()
            ctx.arc(point.x, point.y, 16 * phase.collapse + 2, 0, TAU)
            ctx.stroke()
          }
          if (phase.burst > 0.01) {
            const burst = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, 30)
            burst.addColorStop(0, `rgba(255, 247, 226, ${0.9 * phase.burst})`)
            burst.addColorStop(0.5, `rgba(239, 224, 176, ${0.48 * phase.burst})`)
            burst.addColorStop(1, 'rgba(239, 224, 176, 0)')
            ctx.fillStyle = burst
            ctx.beginPath()
            ctx.arc(point.x, point.y, 30, 0, TAU)
            ctx.fill()
            const count = 18
            for (let spark = 0; spark < count; spark += 1) {
              const angle = (spark / count) * TAU + hashStringRuntime(`${death.path}:d:${spark}`) * 0.6
              const dist = 4 + (26 + hashStringRuntime(`${death.path}:v:${spark}`) * 30) * phase.progress
              ctx.fillStyle = `rgba(255, 232, 190, ${0.9 * phase.burst})`
              ctx.beginPath()
              ctx.arc(point.x + Math.cos(angle) * dist, point.y + Math.sin(angle) * dist * 0.78, 1.3 + (spark % 2) * 0.5, 0, TAU)
              ctx.fill()
            }
          }
          if (phase.shards > 0.01) {
            // 1-2 short comet fragments fly outward from the collapsing star.
            for (let shard = 0; shard < 2; shard += 1) {
              const angle = hashStringRuntime(`${death.path}:sh:${shard}`) * TAU
              const dist = 8 + (52 + shard * 22) * phase.progress
              const hx = point.x + Math.cos(angle) * dist
              const hy = point.y + Math.sin(angle) * dist * 0.68
              const tail = 12 + 10 * phase.shards
              const grad = ctx.createLinearGradient(hx, hy, hx - Math.cos(angle) * tail, hy - Math.sin(angle) * tail * 0.68)
              grad.addColorStop(0, `rgba(255, 240, 212, ${0.95 * phase.shards})`)
              grad.addColorStop(1, 'rgba(160, 178, 204, 0)')
              ctx.strokeStyle = grad
              ctx.lineWidth = 1.8
              ctx.beginPath()
              ctx.moveTo(hx, hy)
              ctx.lineTo(hx - Math.cos(angle) * tail, hy - Math.sin(angle) * tail * 0.68)
              ctx.stroke()
            }
          }
          ctx.restore()
        }
      } else {
        // Reduced motion: simply expire queues; birth fade is already applied per star.
        for (const [nodeId, life] of Array.from(birthsRef.current.entries())) {
          if (now - life.start >= BIRTH_DURATION_MS) {
            birthsRef.current.delete(nodeId)
          }
        }
        for (let index = deathsRef.current.length - 1; index >= 0; index -= 1) {
          const death = deathsRef.current[index]!
          if (now - death.start >= DEATH_DURATION_MS) {
            deathsRef.current.splice(index, 1)
            continue
          }
          if (now >= death.start) {
            const point = proj(death.x, death.y, death.z)
            const phase = deathPhase(now - death.start, true)
            ctx.save()
            ctx.fillStyle = `rgba(239, 224, 176, ${0.28 * (1 - phase.progress)})`
            ctx.beginPath()
            ctx.arc(point.x, point.y, 3 + 6 * phase.progress, 0, TAU)
            ctx.fill()
            ctx.restore()
          }
        }
      }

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

      // 3D astrolabe compass: live camera quaternion + orientation readout.
      if (compassRef.current) {
        drawCompassCanvas(compassRef.current, camera.quat)
      }
      if (compassAnglesRef.current) {
        const orientation = cosmosOrientationDegrees(camera.quat)
        compassAnglesRef.current.textContent = `X ${Math.round(orientation.elevation)}° · Y ${Math.round(orientation.azimuth)}° · Z ${Math.round(orientation.roll)}°`
      }
      schedule()
    }

    const onVisibility = () => {
      if (document.hidden || !intersect) {
        pause()
      } else {
        schedule()
      }
    }
    const observer = new IntersectionObserver(
      entries => {
        intersect = entries[entries.length - 1]?.isIntersecting ?? true
        onVisibility()
      },
      { threshold: 0.01 }
    )
    if (wrapRef.current) {
      observer.observe(wrapRef.current)
    }
    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    return () => {
      active = false
      pause()
      document.removeEventListener('visibilitychange', onVisibility)
      observer.disconnect()
    }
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
      event.preventDefault()
    }
    followNodeIdRef.current = null
    setSunTip(null)
    dragRef.current = { x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, button: event.button }
    event.currentTarget.setPointerCapture(event.pointerId)
    event.currentTarget.style.cursor = event.button === 2 ? 'grabbing' : 'move'
    if (event.button !== 2) {
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = null
    }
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
        if (drag.button === 2) {
          const panned = panCameraTarget(targetRef.current, dx, dy, camera)
          targetRef.current = {
            ...targetRef.current,
            tx: panned.tx,
            ty: panned.ty,
            tz: panned.tz
          }
        } else {
          // Free 360° trackball: rotate around the camera's current local right/up
          // axes. No pitch poles, no 180° stops; target orientation follows the drag.
          camera.quat = dragCameraQuat(camera.quat, dx, dy)
          targetRef.current.quat = null
        }
      }
      drag.lastX = event.clientX
      drag.lastY = event.clientY
      if (drag.moved) {
        setSunTip(null)
      }
      return
    }
    const hit = nodeAt(event.clientX, event.clientY)
    if (hit?.kind === 'planet') {
      hoveredNodeIdRef.current = hit.node.id
      hoveredSunSlugRef.current = null
      setSunTip(null)
      event.currentTarget.style.cursor = 'pointer'
    } else if (hit?.kind === 'sun') {
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = hit.system.slug
      const title = solarTooltip(hit.system)
      setSunTip(prev =>
        prev && prev.title === title && Math.abs(prev.x - hit.x) < 0.5 && Math.abs(prev.y - hit.y) < 0.5
          ? prev
          : { x: hit.x, y: hit.y, title }
      )
      event.currentTarget.style.cursor = 'pointer'
    } else {
      hoveredNodeIdRef.current = null
      hoveredSunSlugRef.current = null
      setSunTip(null)
      event.currentTarget.style.cursor = 'grab'
    }
  }

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (drag?.moved || drag?.button === 2) {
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
    if (!hit) {
      exitToOverview()
      return
    }
    const { w, h } = dims()
    if (hit.kind === 'planet') {
      hoveredNodeIdRef.current = hit.node.id
      followNodeIdRef.current = hit.node.id
      const animated = animatedPlanetsRef.current.get(hit.node.id)
      const target = doubleClickCameraTarget(layoutRef.current, { kind: 'node', nodeId: hit.node.id }, w, h)
      applyCameraTarget(animated ? { ...target, tx: animated.x, ty: animated.y, tz: animated.z } : target)
      return
    }
    followNodeIdRef.current = null
    hoveredSunSlugRef.current = hit.system.slug
    applyCameraTarget(doubleClickCameraTarget(layoutRef.current, { kind: 'sun', slug: hit.system.slug }, w, h))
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
    <div
      className='atlas-graph atlas-cosmos'
      data-focused-core={focusedCore ?? ''}
      data-slot='atlas-cosmos'
      onPointerMove={() => {
        setHudWake(true)
        if (hudWakeTimerRef.current) {
          window.clearTimeout(hudWakeTimerRef.current)
        }
        hudWakeTimerRef.current = window.setTimeout(() => setHudWake(false), 1400)
      }}
    >
      <div className='atlas-graph-stage' data-slot='atlas-graph-stage' onKeyDown={handleKeyDown} ref={wrapRef} tabIndex={0}>
        <canvas
          aria-label={copy.graphLabel}
          className='atlas-graph-canvas atlas-cosmos-canvas'
          onContextMenu={event => event.preventDefault()}
          onDoubleClick={handleDoubleClick}
          onPointerDown={handlePointerDown}
          onPointerLeave={() => {
            hoveredNodeIdRef.current = null
            hoveredSunSlugRef.current = null
            setSunTip(null)
          }}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onWheel={handleWheel}
          ref={canvasRef}
          role='img'
        />
        <canvas aria-hidden='true' className='atlas-cosmos-webgl' ref={webglCanvasRef} />
        {sunTip ? (
          <div
            className='atlas-sun-tip'
            data-slot='atlas-sun-tip'
            role='tooltip'
            style={{ left: `${sunTip.x}px`, top: `${sunTip.y}px` }}
          >
            {sunTip.title.split('\n').map((line, index) =>
              index === 0 ? (
                <span className='atlas-sun-tip-title' key='title'>
                  {line}
                </span>
              ) : (
                <span className='atlas-sun-tip-detail' key={`detail-${index}`}>
                  {line}
                </span>
              )
            )}
          </div>
        ) : null}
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
          onRecenter={exitToOverview}
          onRimChange={setRim}
          onRingTiltChange={setRingTilt}
          onSearchKeyDown={handleSearchKeyDown}
          onShowCrossLinksChange={setShowCrossLinks}
          showCrossLinks={showCrossLinks}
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
        <button
          className={cn('atlas-hud-restore', hudWake && 'is-awake')}
          onClick={() => setHudVisible(true)}
          title='Показать интерфейс (O)'
          type='button'
        >
          Показать интерфейс (O)
        </button>
      )}
      {hudVisible ? (
        <Tip label='Пространственный компас · двойной клик — центр' side='top'>
          <button
            aria-label='Пространственный компас'
            className='atlas-compass'
            data-slot='atlas-compass'
            onDoubleClick={exitToOverview}
            type='button'
          >
            <canvas className='atlas-compass-canvas' height={78} ref={compassRef} width={78} />
            <span className='atlas-compass-angles' ref={compassAnglesRef}>
              X 67° · Y -20° · Z 0°
            </span>
          </button>
        </Tip>
      ) : null}
    </div>
  )
}

function drawCompassCanvas(canvas: HTMLCanvasElement, quat: Quat): void {
  const size = 78
  const dpr = Math.min(1.5, window.devicePixelRatio || 1)
  const pixel = Math.round(size * dpr)
  if (canvas.width !== pixel || canvas.height !== pixel) {
    canvas.width = pixel
    canvas.height = pixel
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, size, size)
  const cx = size / 2
  const cy = size / 2
  const brass = '#efe0b0'
  const silver = '#7ea8d4'
  const orientation = cosmosOrientationDegrees(quat)
  ctx.save()
  // Brass astrolabe rings + cold silver inner ring.
  ctx.lineWidth = 0.8
  ctx.strokeStyle = 'rgba(239, 224, 176, 0.5)'
  ctx.beginPath()
  ctx.arc(cx, cy, 35, 0, TAU)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(126, 168, 212, 0.42)'
  ctx.beginPath()
  ctx.arc(cx, cy, 29.5, 0, TAU)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(239, 224, 176, 0.22)'
  ctx.beginPath()
  ctx.arc(cx, cy, 21, 0, TAU)
  ctx.stroke()
  // Graduated rotating arcs / ticks driven by azimuth and elevation.
  const az = (orientation.azimuth * Math.PI) / 180
  const el = (orientation.elevation * Math.PI) / 180
  for (let index = 0; index < 24; index += 1) {
    const angle = az + (index / 24) * TAU
    const major = index % 6 === 0
    const inner = major ? 30 : 32.2
    ctx.strokeStyle = major ? 'rgba(239, 224, 176, 0.55)' : 'rgba(126, 168, 212, 0.34)'
    ctx.lineWidth = major ? 0.9 : 0.6
    ctx.beginPath()
    ctx.moveTo(cx + Math.cos(angle) * inner, cy + Math.sin(angle) * inner)
    ctx.lineTo(cx + Math.cos(angle) * 35, cy + Math.sin(angle) * 35)
    ctx.stroke()
  }
  ctx.strokeStyle = 'rgba(239, 224, 176, 0.5)'
  ctx.lineWidth = 0.9
  ctx.beginPath()
  ctx.arc(cx, cy, 16.5, el - 0.7, el + 0.7)
  ctx.stroke()
  ctx.strokeStyle = 'rgba(126, 168, 212, 0.4)'
  ctx.beginPath()
  ctx.arc(cx, cy, 13, az - 2.4, az + 0.6)
  ctx.stroke()
  // Three world axes projected from the live camera quaternion.
  const axes = cosmosCompassAxes(quat)
  const axisColors: Record<'X' | 'Y' | 'Z', string> = { X: brass, Y: silver, Z: '#d7c1ad' }
  for (const axis of axes) {
    const ox = cx + axis.x * 25
    const oy = cy + axis.y * 25
    const alpha = 0.45 + 0.5 * clamp((axis.depth + 1) / 2, 0, 1)
    ctx.strokeStyle = rgba(axisColors[axis.axis], alpha)
    ctx.lineWidth = 1.05
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.lineTo(ox, oy)
    ctx.stroke()
    ctx.fillStyle = rgba(axisColors[axis.axis], alpha)
    ctx.beginPath()
    ctx.arc(ox, oy, 1.5, 0, TAU)
    ctx.fill()
    ctx.font = '700 7px ui-monospace, SFMono-Regular, Menlo, monospace'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(axis.axis, cx + axis.x * 31, cy + axis.y * 31)
  }
  ctx.fillStyle = 'rgba(237, 234, 226, 0.85)'
  ctx.beginPath()
  ctx.arc(cx, cy, 1.4, 0, TAU)
  ctx.fill()
  ctx.restore()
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

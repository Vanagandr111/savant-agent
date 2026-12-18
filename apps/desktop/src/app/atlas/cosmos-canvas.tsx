/**
 * Native 3D Atlas cosmos renderer — a dependency-free Canvas 2D perspective
 * star system inspired by orbital galaxy maps: top folders become orbits, notes
 * become planets, links become faint light paths, and the main core is a small
 * central globe. Interaction: drag to orbit, wheel to zoom, click to select,
 * double-click a planet to open its note, double-click the sky to reset.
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

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import { type AtlasCoreMeta } from '@/api/atlas'
import {
  buildCosmos,
  COSMOS_DEFAULT_PITCH,
  COSMOS_MAX_ZOOM,
  COSMOS_MIN_ZOOM,
  hashString,
  projectCosmosPoint,
  type CosmosCamera,
  type CosmosLayout
} from './cosmos-model'
import {
  type GraphEdge,
  type GraphFilter,
  type GraphNode,
  MAIN_CORE,
  selectGraph
} from './graph-model'

interface AtlasCosmosCanvasProps {
  nodes: GraphNode[]
  edges: GraphEdge[]
  cores: AtlasCoreMeta[]
  filter: GraphFilter
  selectedId: string | null
  onFilterChange: (next: GraphFilter) => void
  onFocusCore: (core: string) => void
  onOpen: (node: GraphNode) => void
  onSelectNode?: (node: GraphNode) => void
  onReset: () => void
}

interface Size {
  w: number
  h: number
}

interface HitTarget {
  node: GraphNode
  x: number
  y: number
  radius: number
}

const WARM_DUST = '231, 220, 195'
const COOL_DUST = '183, 194, 214'

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** Hex or rgb token → canvas rgba; unknown values fall back to warm cream. */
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
  const rgb = /^rgba?\(([^)]+)\)$/i.exec(value)
  if (rgb) {
    const parts = rgb[1]!.split(',').map(part => Number.parseFloat(part.trim()))
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
      return `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${alpha})`
    }
  }
  return `rgba(231, 220, 195, ${alpha})`
}

function buildBackground(width: number, height: number, dpr: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width * dpr))
  canvas.height = Math.max(1, Math.round(height * dpr))
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    return canvas
  }
  ctx.scale(dpr, dpr)
  ctx.fillStyle = '#050506'
  ctx.fillRect(0, 0, width, height)

  // Soft warm/cool nebula clouds, deterministic so the sky stays familiar.
  const clouds: Array<[number, number, number, string, number]> = [
    [0.28, 0.3, 0.42, '36, 30, 22', 0.34],
    [0.74, 0.36, 0.38, '26, 29, 34', 0.28],
    [0.55, 0.82, 0.5, '24, 20, 16', 0.3],
    [0.12, 0.8, 0.32, '20, 24, 30', 0.22],
    [0.9, 0.76, 0.3, '31, 24, 19', 0.25]
  ]
  for (const [cx, cy, radius, rgb, alpha] of clouds) {
    const grad = ctx.createRadialGradient(cx * width, cy * height, 0, cx * width, cy * height, radius * Math.max(width, height))
    grad.addColorStop(0, `rgba(${rgb}, ${alpha})`)
    grad.addColorStop(0.55, `rgba(${rgb}, ${alpha * 0.4})`)
    grad.addColorStop(1, `rgba(${rgb}, 0)`)
    ctx.fillStyle = grad
    ctx.fillRect(0, 0, width, height)
  }

  // Distant star field.
  let seed = 0x1a2b3c4d
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 4294967296
  }
  for (let index = 0; index < 980; index += 1) {
    const x = rand() * width
    const y = rand() * height
    const radius = 0.25 + rand() * 0.9
    const alpha = 0.14 + rand() * 0.55
    ctx.beginPath()
    ctx.fillStyle = rand() > 0.78 ? `rgba(${COOL_DUST}, ${alpha})` : `rgba(${WARM_DUST}, ${alpha})`
    ctx.arc(x, y, radius, 0, Math.PI * 2)
    ctx.fill()
  }
  // A few brighter beacons with tiny halos.
  for (let index = 0; index < 10; index += 1) {
    const x = rand() * width
    const y = rand() * height
    const halo = ctx.createRadialGradient(x, y, 0, x, y, 5 + rand() * 6)
    halo.addColorStop(0, 'rgba(255, 246, 225, 0.28)')
    halo.addColorStop(1, 'rgba(255, 240, 210, 0)')
    ctx.fillStyle = halo
    ctx.fillRect(x - 14, y - 14, 28, 28)
    ctx.beginPath()
    ctx.fillStyle = 'rgba(255, 249, 234, 0.9)'
    ctx.arc(x, y, 0.8 + rand() * 0.7, 0, Math.PI * 2)
    ctx.fill()
  }

  // Gentle vignette: the dark rim draws the eye into the system.
  const vignette = ctx.createRadialGradient(width * 0.5, height * 0.5, Math.min(width, height) * 0.28, width * 0.5, height * 0.5, Math.max(width, height) * 0.72)
  vignette.addColorStop(0, 'rgba(0, 0, 0, 0)')
  vignette.addColorStop(1, 'rgba(0, 0, 0, 0.58)')
  ctx.fillStyle = vignette
  ctx.fillRect(0, 0, width, height)
  return canvas
}

function roundedRect(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number) {
  const r = Math.min(radius, width / 2, height / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + width, y, x + width, y + height, r)
  ctx.arcTo(x + width, y + height, x, y + height, r)
  ctx.arcTo(x, y + height, x, y, r)
  ctx.arcTo(x, y, x + width, y, r)
  ctx.closePath()
}

export function AtlasCosmosCanvas({
  nodes,
  edges,
  cores,
  filter,
  selectedId,
  onFilterChange,
  onFocusCore,
  onOpen,
  onSelectNode,
  onReset
}: AtlasCosmosCanvasProps) {
  const { t } = useI18n()
  const copy = t.atlas
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const backgroundRef = useRef<HTMLCanvasElement | null>(null)
  const hitsRef = useRef<HitTarget[]>([])
  const [size, setSize] = useState<Size>({ w: 0, h: 0 })
  const [hovered, setHovered] = useState<{ node: GraphNode; x: number; y: number } | null>(null)
  const [pinned, setPinned] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [showLabels, setShowLabels] = useState(true)
  const [showEdges, setShowEdges] = useState(true)

  const cameraRef = useRef<CosmosCamera>({
    yaw: -0.38,
    pitch: COSMOS_DEFAULT_PITCH,
    zoom: 1,
    panX: 0,
    panY: 0,
    cx: 0,
    cy: 0,
    base: 60
  })
  const dragRef = useRef<{ x: number; y: number; lastX: number; lastY: number; moved: boolean; pan: boolean } | null>(null)
  const hoveredIdRef = useRef<string | null>(null)
  const selectedIdRef = useRef<string | null>(selectedId)
  const showLabelsRef = useRef(true)
  const showEdgesRef = useRef(true)
  const pinnedRef = useRef(false)
  const sizeRef = useRef<Size>({ w: 0, h: 0 })
  const lastTimeRef = useRef(0)
  const reducedRef = useRef(false)

  const view = useMemo(() => selectGraph(nodes, edges, filter), [nodes, edges, filter])
  const layout = useMemo<CosmosLayout>(() => buildCosmos(view.nodes, view.edges, cores), [view.nodes, view.edges, cores])
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  selectedIdRef.current = selectedId
  showLabelsRef.current = showLabels
  showEdgesRef.current = showEdges
  pinnedRef.current = pinned
  sizeRef.current = size

  // Size the backing canvas (DPR-aware) and rebuild the static sky.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) {
      return
    }
    const apply = () => {
      const rect = wrap.getBoundingClientRect()
      const next = { w: Math.max(0, Math.round(rect.width)), h: Math.max(0, Math.round(rect.height)) }
      setSize(next)
      sizeRef.current = next
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(wrap)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    reducedRef.current = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  }, [])

  useEffect(() => {
    if (size.w <= 0 || size.h <= 0) {
      return
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    backgroundRef.current = buildBackground(size.w, size.h, dpr)
  }, [size.h, size.w])

  const screenPoint = useCallback((clientX: number, clientY: number) => {
    const rect = canvasRef.current?.getBoundingClientRect()
    return {
      x: clientX - (rect?.left ?? 0),
      y: clientY - (rect?.top ?? 0)
    }
  }, [])

  const nodeAt = useCallback((clientX: number, clientY: number): HitTarget | null => {
    const point = screenPoint(clientX, clientY)
    let best: HitTarget | null = null
    let bestDistance = Infinity
    for (const hit of hitsRef.current) {
      const distance = Math.hypot(point.x - hit.x, point.y - hit.y)
      if (distance <= Math.max(9, hit.radius + 7) && distance < bestDistance) {
        best = hit
        bestDistance = distance
      }
    }
    return best
  }, [screenPoint])

  const resetCamera = useCallback(() => {
    const camera = cameraRef.current
    camera.yaw = -0.38
    camera.pitch = COSMOS_DEFAULT_PITCH
    camera.zoom = 1
    camera.panX = 0
    camera.panY = 0
    setPinned(false)
  }, [])

  const zoomBy = useCallback((factor: number) => {
    const camera = cameraRef.current
    camera.zoom = clamp(camera.zoom * factor, COSMOS_MIN_ZOOM, COSMOS_MAX_ZOOM)
  }, [])

  // Animation + drawing loop: one rAF for the lifetime of the canvas.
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
      const dpr = Math.min(2, window.devicePixelRatio || 1)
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
      camera.cx = w * 0.5
      camera.cy = h * 0.52
      camera.base = Math.min(w / 14.2, h / 7.8)
      if (!pinnedRef.current && !dragRef.current && !reducedRef.current) {
        camera.yaw += dt * 0.032
      }
      const updateHits: HitTarget[] = []

      if (backgroundRef.current) {
        ctx.drawImage(backgroundRef.current, 0, 0, w, h)
      } else {
        ctx.fillStyle = '#050506'
        ctx.fillRect(0, 0, w, h)
      }

      const current = layoutRef.current
      const activeCore = (filter.core || '').trim()
      const selected = selectedIdRef.current
      const hoveredId = hoveredIdRef.current
      const proj = (x: number, y: number, z: number) => projectCosmosPoint(x, y, z, camera)

      // Ambient dust belts, drawn before the solid bodies.
      ctx.save()
      for (const dust of current.dust) {
        const point = proj(dust.x, dust.y, dust.z)
        if (point.x < -8 || point.y < -8 || point.x > w + 8 || point.y > h + 8) {
          continue
        }
        const brightness = 0.7 + 0.3 * clamp((point.depth + 5) / 10, 0, 1)
        ctx.globalAlpha = dust.alpha * brightness
        ctx.fillStyle = dust.warm ? `rgb(${WARM_DUST})` : `rgb(${COOL_DUST})`
        const dot = Math.max(0.55, dust.size * point.scale * 1.05)
        if (dot < 1.1) {
          ctx.fillRect(point.x, point.y, dot, dot)
        } else {
          ctx.beginPath()
          ctx.arc(point.x, point.y, dot * 0.55, 0, Math.PI * 2)
          ctx.fill()
        }
      }
      ctx.restore()

      // Orbit rings: hairline ellipses in 3D, coloured by core.
      const orbitSegments = 112
      for (const orbit of current.orbits) {
        const dimmed = Boolean(activeCore) && orbit.core !== activeCore
        ctx.beginPath()
        for (let step = 0; step <= orbitSegments; step += 1) {
          const angle = (step / orbitSegments) * Math.PI * 2
          const point = proj(Math.cos(angle) * orbit.radius, 0, Math.sin(angle) * orbit.radius)
          if (step === 0) {
            ctx.moveTo(point.x, point.y)
          } else {
            ctx.lineTo(point.x, point.y)
          }
        }
        ctx.lineJoin = 'round'
        ctx.strokeStyle = rgba(orbit.color, dimmed ? 0.04 : 0.08)
        ctx.lineWidth = 9
        ctx.stroke()
        ctx.strokeStyle = rgba(orbit.color, dimmed ? 0.16 : 0.42)
        ctx.lineWidth = dimmed ? 0.7 : 1.05
        ctx.stroke()
        if (showLabelsRef.current && !orbit.ambient && orbit.core !== MAIN_CORE) {
          const labelAngle = -Math.PI * 0.62 + orbit.index * 0.35
          const point = proj(Math.cos(labelAngle) * orbit.radius, 0, Math.sin(labelAngle) * orbit.radius)
          ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          const label = `${orbit.name.toUpperCase()} · ${orbit.notes}`
          ctx.fillStyle = rgba(orbit.color, dimmed ? 0.34 : 0.82)
          ctx.fillText(label, point.x, point.y - 10)
        }
      }

      // Hub positions: the main hub sits at the origin; sub-core hubs anchor
      // their orbit so structural links still connect cleanly.
      const hubPositions = new Map<string, { x: number; y: number; z: number }>()
      if (current.centerNode) {
        hubPositions.set(current.centerNode.id, { x: 0, y: 0, z: 0 })
      }
      for (const node of nodes) {
        if (!node.is_core_hub || node.unresolved) {
          continue
        }
        if (node.core === MAIN_CORE) {
          hubPositions.set(node.id, { x: 0, y: 0, z: 0 })
          continue
        }
        const orbit = current.orbits.find(item => item.core === node.core)
        const angle = -Math.PI * 0.5
        hubPositions.set(node.id, {
          x: Math.cos(angle) * (orbit?.radius ?? 1.8),
          y: 0,
          z: Math.sin(angle) * (orbit?.radius ?? 1.8)
        })
      }

      const planetProjection = new Map<string, { x: number; y: number; depth: number; scale: number }>()
      const projectedPlanets = current.planets.map(planet => {
        const point = proj(planet.x, planet.y, planet.z)
        planetProjection.set(planet.node.id, point)
        return { planet, point }
      })
      for (const [id, position] of hubPositions) {
        planetProjection.set(id, proj(position.x, position.y, position.z))
      }

      // Links — faint luminous threads, brighter around selection/hover.
      if (showEdgesRef.current) {
        for (const edge of current.edges) {
          const from = planetProjection.get(edge.source)
          const to = planetProjection.get(edge.target)
          if (!from || !to) {
            continue
          }
          const activeEdge =
            edge.source === selected || edge.target === selected || edge.source === hoveredId || edge.target === hoveredId
          ctx.beginPath()
          ctx.moveTo(from.x, from.y)
          ctx.lineTo(to.x, to.y)
          const alpha = activeEdge ? 0.68 : edge.unresolved ? 0.16 : edge.cross_core ? 0.24 : 0.16
          ctx.strokeStyle = activeEdge ? `rgba(255, 243, 214, ${alpha})` : `rgba(${WARM_DUST}, ${alpha})`
          ctx.lineWidth = activeEdge ? 1.25 : 0.85
          ctx.setLineDash(edge.unresolved ? [2, 4] : edge.cross_core ? [5, 6] : [])
          ctx.stroke()
        }
        ctx.setLineDash([])
      }

      // Central globe: a small grid-etched planet at the heart of the system.
      const centerPoint = proj(0, 0, 0)
      const globeRadius = Math.max(22, Math.min(w, h) * 0.056) * clamp(camera.zoom, 0.75, 1.5)
      const globeGrad = ctx.createRadialGradient(
        centerPoint.x - globeRadius * 0.32,
        centerPoint.y - globeRadius * 0.34,
        globeRadius * 0.12,
        centerPoint.x,
        centerPoint.y,
        globeRadius * 1.08
      )
      globeGrad.addColorStop(0, '#fff2da')
      globeGrad.addColorStop(0.38, '#c6b59b')
      globeGrad.addColorStop(0.76, '#6d6253')
      globeGrad.addColorStop(1, '#211c17')
      const halo = ctx.createRadialGradient(centerPoint.x, centerPoint.y, globeRadius * 0.75, centerPoint.x, centerPoint.y, globeRadius * 2.6)
      halo.addColorStop(0, 'rgba(241, 220, 184, 0.2)')
      halo.addColorStop(0.5, 'rgba(218, 188, 143, 0.08)')
      halo.addColorStop(1, 'rgba(218, 188, 143, 0)')
      ctx.fillStyle = halo
      ctx.beginPath()
      ctx.arc(centerPoint.x, centerPoint.y, globeRadius * 2.6, 0, Math.PI * 2)
      ctx.fill()
      ctx.beginPath()
      ctx.arc(centerPoint.x, centerPoint.y, globeRadius, 0, Math.PI * 2)
      ctx.fillStyle = globeGrad
      ctx.fill()
      ctx.save()
      ctx.clip()
      ctx.strokeStyle = 'rgba(45, 39, 31, 0.38)'
      ctx.lineWidth = 0.8
      for (let index = -2; index <= 2; index += 1) {
        const y = centerPoint.y + (index / 3) * globeRadius
        const half = Math.sqrt(Math.max(0, globeRadius * globeRadius - (y - centerPoint.y) ** 2))
        ctx.beginPath()
        ctx.ellipse(centerPoint.x, y, half, Math.max(1, half * 0.2), 0, 0, Math.PI * 2)
        ctx.stroke()
      }
      for (let index = -2; index <= 2; index += 1) {
        const rx = Math.max(1, Math.abs(index / 3) * globeRadius)
        ctx.beginPath()
        ctx.ellipse(centerPoint.x, centerPoint.y, rx, globeRadius, 0, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.restore()
      ctx.beginPath()
      ctx.arc(centerPoint.x, centerPoint.y, globeRadius, 0, Math.PI * 2)
      ctx.strokeStyle = 'rgba(255, 241, 214, 0.36)'
      ctx.lineWidth = 1
      ctx.stroke()
      if (current.centerNode) {
        updateHits.push({ node: current.centerNode, x: centerPoint.x, y: centerPoint.y, radius: globeRadius + 4 })
      }

      // Planets, back-to-front so nearer spheres overlap farther ones.
      projectedPlanets.sort((a, b) => a.point.depth - b.point.depth)
      for (const { planet, point } of projectedPlanets) {
        const { node } = planet
        const isSelected = node.id === selected
        const isHovered = node.id === hoveredId
        const dimmed = Boolean(activeCore) && node.core !== activeCore
        const radius = Math.max(1.7, planet.size * 0.9 * point.scale * (isSelected || isHovered ? 1.2 : 1))
        if (!node.unresolved) {
          const glow = ctx.createRadialGradient(point.x, point.y, 0, point.x, point.y, radius * 3.6)
          glow.addColorStop(0, rgba(planet.color, dimmed ? 0.13 : 0.3))
          glow.addColorStop(0.45, rgba(planet.color, dimmed ? 0.05 : 0.12))
          glow.addColorStop(1, rgba(planet.color, 0))
          ctx.fillStyle = glow
          ctx.beginPath()
          ctx.arc(point.x, point.y, radius * 3.6, 0, Math.PI * 2)
          ctx.fill()
        }
        if (node.unresolved) {
          ctx.beginPath()
          ctx.arc(point.x, point.y, radius, 0, Math.PI * 2)
          ctx.strokeStyle = 'rgba(210, 196, 168, 0.7)'
          ctx.lineWidth = 1
          ctx.setLineDash([2, 2])
          ctx.stroke()
          ctx.setLineDash([])
        } else {
          const sphere = ctx.createRadialGradient(
            point.x - radius * 0.34,
            point.y - radius * 0.36,
            Math.max(0.2, radius * 0.08),
            point.x,
            point.y,
            radius * 1.08
          )
          sphere.addColorStop(0, 'rgba(255, 248, 232, 0.98)')
          sphere.addColorStop(0.34, rgba(planet.color, 0.96))
          sphere.addColorStop(1, rgba(planet.color, 0.42))
          ctx.beginPath()
          ctx.arc(point.x, point.y, radius, 0, Math.PI * 2)
          ctx.fillStyle = sphere
          ctx.fill()
          ctx.strokeStyle = isSelected ? 'rgba(255, 246, 224, 0.95)' : rgba(planet.color, dimmed ? 0.4 : 0.8)
          ctx.lineWidth = isSelected ? 2 : 0.8
          ctx.stroke()
        }
        if (isSelected || isHovered) {
          ctx.beginPath()
          ctx.arc(point.x, point.y, radius + 5, 0, Math.PI * 2)
          ctx.strokeStyle = isSelected ? 'rgba(255, 244, 218, 0.9)' : 'rgba(255, 236, 200, 0.55)'
          ctx.lineWidth = 1.1
          ctx.stroke()
        }
        if (node.reviewed && !node.unresolved) {
          ctx.beginPath()
          ctx.arc(point.x, point.y, radius + 2.4, 0, Math.PI * 2)
          ctx.strokeStyle = rgba(planet.color, 0.58)
          ctx.lineWidth = 0.7
          ctx.stroke()
        }
        updateHits.push({ node, x: point.x, y: point.y, radius: Math.max(6, radius + 2) })
      }
      hitsRef.current = updateHits

      // Core labels above the scene, plus a readable label for the center.
      if (showLabelsRef.current) {
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.font = '600 10px ui-sans-serif, system-ui, sans-serif'
        const centerCore = cores.find(core => core.slug === MAIN_CORE)
        const centerName = centerCore?.name || 'Atlas'
        ctx.fillStyle = 'rgba(235, 221, 197, 0.7)'
        ctx.fillText(centerName, centerPoint.x, centerPoint.y + globeRadius + 16)
      }

      // Labels for selected/hovered planets drawn at top for legibility.
      const focus = projectedPlanets.find(item => item.planet.node.id === (hoveredId ?? selected))
      if (focus && showLabelsRef.current) {
        const { planet, point } = focus
        const label = planet.node.title || planet.node.path || planet.node.id
        ctx.font = '500 12px ui-sans-serif, system-ui, sans-serif'
        const metrics = ctx.measureText(label)
        const paddingX = 9
        const boxW = Math.min(w - 24, metrics.width + paddingX * 2)
        const boxH = 24
        let bx = point.x + 12
        let by = point.y - 30
        bx = clamp(bx, 10, w - boxW - 10)
        by = clamp(by, 10, h - boxH - 10)
        ctx.fillStyle = 'rgba(8, 8, 9, 0.8)'
        ctx.strokeStyle = 'rgba(244, 228, 199, 0.25)'
        ctx.lineWidth = 1
        roundedRect(ctx, bx, by, boxW, boxH, 6)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = '#f4ebda'
        ctx.textAlign = 'left'
        ctx.fillText(label, bx + paddingX, by + boxH / 2 + 0.5, boxW - paddingX * 2)
        ctx.textAlign = 'center'
      }
    }
    raf = window.requestAnimationFrame(draw)
    return () => window.cancelAnimationFrame(raf)
  }, [cores, filter.core, nodes])

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button === 2) {
      return
    }
    const pan = event.button === 1 || event.shiftKey
    dragRef.current = { x: event.clientX, y: event.clientY, lastX: event.clientX, lastY: event.clientY, moved: false, pan }
    event.currentTarget.setPointerCapture(event.pointerId)
    setHovered(null)
    hoveredIdRef.current = null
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
        if (drag.pan) {
          camera.panX += dx
          camera.panY += dy
        } else {
          camera.yaw -= dx * 0.006
          camera.pitch = clamp(camera.pitch + dy * 0.004, 0.08, 1.28)
        }
      }
      drag.lastX = event.clientX
      drag.lastY = event.clientY
      return
    }
    const hit = nodeAt(event.clientX, event.clientY)
    const id = hit?.node.id ?? null
    if (id !== hoveredIdRef.current) {
      hoveredIdRef.current = id
    }
    if (hit) {
      const point = screenPoint(event.clientX, event.clientY)
      setHovered({ node: hit.node, x: point.x, y: point.y })
      event.currentTarget.style.cursor = 'pointer'
    } else {
      setHovered(null)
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
    if (!hit) {
      return
    }
    if (onSelectNode) {
      onSelectNode(hit.node)
    } else if (!hit.node.unresolved && hit.node.path) {
      onOpen(hit.node)
    }
  }

  const handleDoubleClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const hit = nodeAt(event.clientX, event.clientY)
    if (hit && !hit.node.unresolved && hit.node.path) {
      onOpen(hit.node)
      return
    }
    resetCamera()
  }

  const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
    event.preventDefault()
    const camera = cameraRef.current
    const factor = Math.exp(-event.deltaY * 0.0013)
    const nextZoom = clamp(camera.zoom * factor, COSMOS_MIN_ZOOM, COSMOS_MAX_ZOOM)
    const rect = event.currentTarget.getBoundingClientRect()
    const pointerX = event.clientX - rect.left - camera.cx
    const pointerY = event.clientY - rect.top - camera.cy
    const ratio = nextZoom / camera.zoom
    camera.zoom = nextZoom
    camera.panX += pointerX * (1 - ratio)
    camera.panY += pointerY * (1 - ratio)
  }

  const focusNode = () => {
    const id = hoveredIdRef.current ?? selectedIdRef.current
    if (id) {
      const node = nodes.find(item => item.id === id)
      if (node) {
        return node
      }
    }
    return null
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return
    }
    const key = event.key.toLowerCase()
    if (key === 'f') {
      event.preventDefault()
      resetCamera()
      return
    }
    if (key === 'p') {
      event.preventDefault()
      setPinned(value => !value)
      return
    }
    if (event.key === 'Enter') {
      const target = focusNode()
      if (target && !target.unresolved && target.path) {
        event.preventDefault()
        onOpen(target)
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setHovered(null)
      hoveredIdRef.current = null
      resetCamera()
      onReset()
    }
  }

  const tabsColors = new Map(cores.map(core => [core.slug, core.color]))
  const focusCore = filter.core ?? ''
  const hoveredNode = hovered?.node ?? null

  return (
    <div className='atlas-graph atlas-cosmos' data-slot='atlas-cosmos'>
      <div className='atlas-graph-hud atlas-graph-hud-left'>
        <div className='atlas-hud-panel atlas-hud-filter'>
          <span aria-hidden className='atlas-hud-search'>
            ⌕
          </span>
          <input
            aria-label={copy.filterLabel}
            className='atlas-hud-input'
            onChange={event => onFilterChange({ ...filter, q: event.target.value })}
            placeholder={copy.filterPlaceholder}
            type='search'
            value={filter.q ?? ''}
          />
          <span aria-label={copy.filterCountLabel} className='atlas-hud-count' role='status'>
            {view.count}/{view.total}
          </span>
        </div>
        <div className='atlas-hud-chips'>
          <button
            aria-pressed={!focusCore}
            className={cn('atlas-core-chip atlas-core-chip-all', !focusCore && 'is-active')}
            onClick={() => onFocusCore('')}
            type='button'
          >
            {copy.allCores}
          </button>
          {cores.map(core => (
            <button
              aria-pressed={focusCore === core.slug}
              className={cn('atlas-core-chip', focusCore === core.slug && 'is-active')}
              key={core.slug}
              onClick={() => onFocusCore(focusCore === core.slug ? '' : core.slug)}
              type='button'
            >
              <i style={{ background: tabsColors.get(core.slug) || core.color }} />
              <span>{core.name}</span>
              <em>{core.notes}</em>
            </button>
          ))}
        </div>
      </div>

      <div className='atlas-graph-hud atlas-graph-hud-right'>
        <div className='atlas-hud-panel atlas-hud-controls'>
          <Tip label={copy.zoomIn} side='bottom'>
            <button aria-label={copy.zoomIn} className='atlas-hud-btn' onClick={() => zoomBy(1.25)} type='button'>
              +
            </button>
          </Tip>
          <Tip label={copy.zoomOut} side='bottom'>
            <button aria-label={copy.zoomOut} className='atlas-hud-btn' onClick={() => zoomBy(0.8)} type='button'>
              −
            </button>
          </Tip>
          <span className='atlas-hud-sep' />
          <Tip label={copy.fitHint} side='bottom'>
            <button aria-label={copy.fit} className='atlas-hud-btn' onClick={resetCamera} type='button'>
              ⤢
            </button>
          </Tip>
          <Tip label={pinned ? copy.unpinHint : copy.pinHint} side='bottom'>
            <button
              aria-label={pinned ? copy.unpin : copy.pin}
              aria-pressed={pinned}
              className={cn('atlas-hud-btn', pinned && 'is-active')}
              onClick={() => setPinned(value => !value)}
              type='button'
            >
              ⌖
            </button>
          </Tip>
          <button
            aria-expanded={settingsOpen}
            aria-label={copy.graphSettings}
            className={cn('atlas-hud-btn', settingsOpen && 'is-active')}
            onClick={() => setSettingsOpen(value => !value)}
            type='button'
          >
            ⚙
          </button>
          {settingsOpen && (
            <div className='atlas-hud-popover' role='dialog'>
              <label className='atlas-hud-check'>
                <input checked={showLabels} onChange={event => setShowLabels(event.target.checked)} type='checkbox' />
                <span>{copy.showLabels}</span>
              </label>
              <label className='atlas-hud-check'>
                <input checked={showEdges} onChange={event => setShowEdges(event.target.checked)} type='checkbox' />
                <span>{copy.showEdges}</span>
              </label>
            </div>
          )}
        </div>
        <Tip label={copy.keysHint} side='bottom'>
          <span aria-label={copy.graphHelp} className='atlas-hud-help' tabIndex={0}>
            ?
          </span>
        </Tip>
      </div>

      <div
        className='atlas-graph-stage'
        data-slot='atlas-graph-stage'
        onKeyDown={handleKeyDown}
        ref={wrapRef}
        tabIndex={0}
      >
        <canvas
          aria-label={copy.graphLabel}
          className='atlas-graph-canvas atlas-cosmos-canvas'
          onDoubleClick={handleDoubleClick}
          onPointerDown={handlePointerDown}
          onPointerLeave={() => {
            setHovered(null)
            hoveredIdRef.current = null
          }}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onWheel={handleWheel}
          ref={canvasRef}
          role='img'
        />
        {hoveredNode && hovered && (
          <div
            className='atlas-graph-tooltip'
            style={{ left: Math.min(hovered.x + 14, Math.max(8, size.w - 250)), top: hovered.y + 14 }}
          >
            <strong>{hoveredNode.title}</strong>
            <span>
              {hoveredNode.core || copy.unresolved} · {copy.degree(hoveredNode.degree)}
            </span>
            {hoveredNode.path && <code>{hoveredNode.path}</code>}
          </div>
        )}
      </div>
    </div>
  )
}

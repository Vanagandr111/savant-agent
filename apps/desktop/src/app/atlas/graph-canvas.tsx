/**
 * Atlas graph — native Canvas 2D view: `_core` big in the centre, each
 * sub-core a coloured cluster, cross-core links dashed, unresolved wikilinks
 * outlined, with zoom/pan, fit, pin, hover tooltips and a filtered counter.
 *
 * All selection, filtering, layout and label-density decisions live in
 * `graph-model.ts`; this file only renders them. Graph interaction patterns
 * adapt brain-graph (MIT, PIR8-Software/hermes-brain-graph), implemented
 * natively for Savant.
 */

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent
} from 'react'

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import type { AtlasCoreMeta } from '@/api/atlas'
import {
  type GraphEdge,
  type GraphFilter,
  type GraphLayout,
  type GraphNode,
  labelForNode,
  layoutGraph,
  MAIN_CORE,
  selectGraph,
  type NodePosition
} from './graph-model'

interface AtlasGraphCanvasProps {
  nodes: GraphNode[]
  edges: GraphEdge[]
  cores: AtlasCoreMeta[]
  filter: GraphFilter
  selectedId: string | null
  onFilterChange: (next: GraphFilter) => void
  onFocusCore: (core: string) => void
  onOpen: (node: GraphNode) => void
  /** Single click: select the node and focus the inspector without leaving the graph. */
  onSelectNode?: (node: GraphNode) => void
  /** Esc: drop the focus + filter and fit the map again. */
  onReset: () => void
}

interface ViewTransform {
  scale: number
  tx: number
  ty: number
}

interface Size {
  w: number
  h: number
}

const MIN_SCALE = 0.25
const MAX_SCALE = 4
const FIT_PADDING = 56

function clampScale(scale: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale))
}

/** Canvas colour strings take `#rgb`; `color-mix()` does not reach 2D canvas. */
function withAlpha(color: string, alpha: number): string {
  if (color.startsWith('#')) {
    const hex = color.slice(1)
    const full = hex.length === 3 ? hex.split('').map(char => char + char).join('') : hex
    const number = Number.parseInt(full, 16)
    if (Number.isFinite(number)) {
      return `rgba(${(number >> 16) & 255}, ${(number >> 8) & 255}, ${number & 255}, ${alpha})`
    }
  }
  return color || `rgba(154, 160, 166, ${alpha})`
}

export function AtlasGraphCanvas({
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
}: AtlasGraphCanvasProps) {
  const { t } = useI18n()
  const copy = t.atlas
  const wrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const dragRef = useRef<{ x: number; y: number; moved: boolean } | null>(null)
  const [size, setSize] = useState<Size>({ w: 0, h: 0 })
  const [themeTick, setThemeTick] = useState(0)
  const [transform, setTransform] = useState<ViewTransform>({ scale: 1, tx: 0, ty: 0 })
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [hoverPoint, setHoverPoint] = useState<{ x: number; y: number } | null>(null)
  const [pinned, setPinned] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [showLabels, setShowLabels] = useState(true)
  const [showEdges, setShowEdges] = useState(true)

  const view = useMemo(() => selectGraph(nodes, edges, filter), [nodes, edges, filter])
  const layout = useMemo<GraphLayout>(
    () => layoutGraph(view.nodes, cores, { width: size.w || 1000, height: size.h || 640 }),
    [view.nodes, cores, size]
  )
  const byId = useMemo(() => new Map(view.nodes.map(node => [node.id, node])), [view.nodes])

  // Size the backing canvas (DPR-aware) and follow theme changes: one observer
  // pair, mounted and torn down in the same effect.
  useEffect(() => {
    const wrap = wrapRef.current
    if (!wrap) {
      return
    }
    const apply = () => {
      const rect = wrap.getBoundingClientRect()
      setSize({ w: Math.max(0, Math.round(rect.width)), h: Math.max(0, Math.round(rect.height)) })
    }
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(wrap)
    const theme = new MutationObserver(() => setThemeTick(value => value + 1))
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme', 'data-tone']
    })

    return () => {
      observer.disconnect()
      theme.disconnect()
    }
  }, [])

  const fitTo = useCallback(
    (target: GraphLayout) => {
      const { bounds } = target
      const w = size.w || 1
      const h = size.h || 1
      const spanX = Math.max(1, bounds.maxX - bounds.minX)
      const spanY = Math.max(1, bounds.maxY - bounds.minY)
      const scale = clampScale(Math.min((w - FIT_PADDING * 2) / spanX, (h - FIT_PADDING * 2) / spanY))
      setTransform({
        scale,
        tx: w / 2 - ((bounds.minX + bounds.maxX) / 2) * scale,
        ty: h / 2 - ((bounds.minY + bounds.maxY) / 2) * scale
      })
    },
    [size.h, size.w]
  )

  // Refit when the drawn set (or the canvas) changes — never while pinned, so
  // a pinned map stays where the user put it.
  const layoutKey = `${view.nodes.length}:${view.nodes[0]?.id ?? ''}:${
    view.nodes[view.nodes.length - 1]?.id ?? ''
  }:${size.w}x${size.h}`
  useEffect(() => {
    if (pinned) {
      return
    }
    fitTo(layout)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- layoutKey pins the refit to the drawn set
  }, [layoutKey, pinned])

  // One effect owns the draw; it re-runs on data, view, hover, selection,
  // resize and theme (themeTick is the trigger, not a value).
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || size.w <= 0 || size.h <= 0) {
      return
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const pixelW = Math.round(size.w * dpr)
    const pixelH = Math.round(size.h * dpr)
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW
      canvas.height = pixelH
      canvas.style.width = `${size.w}px`
      canvas.style.height = `${size.h}px`
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return
    }
    void themeTick
    drawGraph(ctx, {
      cores,
      degreeLabel: copy.degree,
      dpr,
      edges: view.edges,
      hoveredId,
      hubs: layout.hubs,
      nodes: view.nodes,
      positions: layout.positions,
      selectedId,
      showEdges,
      showLabels,
      size,
      transform
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    layout,
    cores,
    transform,
    hoveredId,
    selectedId,
    showEdges,
    showLabels,
    size,
    themeTick,
    view.edges,
    copy.degree
  ])

  const screenToWorld = useCallback(
    (clientX: number, clientY: number): NodePosition | null => {
      const canvas = canvasRef.current
      if (!canvas) {
        return null
      }
      const rect = canvas.getBoundingClientRect()
      return {
        x: (clientX - rect.left - transform.tx) / transform.scale,
        y: (clientY - rect.top - transform.ty) / transform.scale
      }
    },
    [transform]
  )

  const nodeAt = useCallback(
    (clientX: number, clientY: number): GraphNode | null => {
      const world = screenToWorld(clientX, clientY)
      if (!world) {
        return null
      }
      // Topmost first: the last drawn node wins the hit.
      for (let index = view.nodes.length - 1; index >= 0; index--) {
        const node = view.nodes[index]!
        const at = layout.positions.get(node.id)
        if (!at) {
          continue
        }
        const radius = node.is_core_hub ? 30 : node.unresolved ? 9 : 9 + Math.min(7, Math.sqrt(node.degree) * 2)
        if (Math.hypot(world.x - at.x, world.y - at.y) <= radius) {
          return node
        }
      }
      return null
    },
    [layout.positions, screenToWorld, view.nodes]
  )

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0) {
      return
    }
    dragRef.current = { x: event.clientX, y: event.clientY, moved: false }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (drag) {
      const dx = event.clientX - drag.x
      const dy = event.clientY - drag.y
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        drag.moved = true
      }
      if (drag.moved) {
        setTransform(previous => ({ ...previous, tx: previous.tx + dx, ty: previous.ty + dy }))
      }
      drag.x = event.clientX
      drag.y = event.clientY
      return
    }
    const hit = nodeAt(event.clientX, event.clientY)
    const rect = event.currentTarget.getBoundingClientRect()
    setHoveredId(hit?.id ?? null)
    setHoverPoint(hit ? { x: event.clientX - rect.left, y: event.clientY - rect.top } : null)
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
      onSelectNode(hit)
    } else if (!hit.unresolved && hit.path) {
      onOpen(hit)
    }
  }

  const handleDoubleClick = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    const hit = nodeAt(event.clientX, event.clientY)
    if (hit && !hit.unresolved && hit.path) {
      onOpen(hit)
    }
  }

  const zoomBy = (factor: number) => {
    setTransform(previous => {
      const nextScale = clampScale(previous.scale * factor)
      const ratio = nextScale / previous.scale
      const cx = (size.w || 1) / 2
      const cy = (size.h || 1) / 2
      return {
        scale: nextScale,
        tx: cx - (cx - previous.tx) * ratio,
        ty: cy - (cy - previous.ty) * ratio
      }
    })
  }

  const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
    event.preventDefault()
    const rect = event.currentTarget.getBoundingClientRect()
    const px = event.clientX - rect.left
    const py = event.clientY - rect.top
    setTransform(previous => {
      const nextScale = clampScale(previous.scale * Math.exp(-event.deltaY * 0.0016))
      const ratio = nextScale / previous.scale
      return { scale: nextScale, tx: px - (px - previous.tx) * ratio, ty: py - (py - previous.ty) * ratio }
    })
  }

  const hoveredNode = hoveredId ? (byId.get(hoveredId) ?? null) : null

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) {
      return
    }
    const key = event.key.toLowerCase()
    if (key === 'f') {
      event.preventDefault()
      setPinned(false)
      fitTo(layout)
      return
    }
    if (key === 'p') {
      event.preventDefault()
      setPinned(value => !value)
      return
    }
    if (event.key === 'Enter') {
      const target = hoveredNode ?? (selectedId ? (byId.get(selectedId) ?? null) : null)
      if (target && !target.unresolved && target.path) {
        event.preventDefault()
        onOpen(target)
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      setHoveredId(null)
      setHoverPoint(null)
      setPinned(false)
      onReset()
    }
  }

  const focusCore = filter.core ?? ''

  return (
    <div className='atlas-graph' data-slot='atlas-graph'>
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
              <i style={{ background: core.color }} />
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
            <button
              aria-label={copy.fit}
              className='atlas-hud-btn'
              onClick={() => {
                setPinned(false)
                fitTo(layout)
              }}
              type='button'
            >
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
        {view.nodes.length === 0 ? (
          <div className='atlas-graph-empty'>{filter.q || focusCore ? copy.emptyFilter : copy.emptyGraph}</div>
        ) : (
          <canvas
            aria-label={copy.graphLabel}
            className='atlas-graph-canvas'
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerLeave={() => {
              setHoveredId(null)
              setHoverPoint(null)
            }}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onWheel={handleWheel}
            ref={canvasRef}
            role='img'
          />
        )}

        {hoveredNode && hoverPoint && (
          <div
            className='atlas-graph-tooltip'
            style={{ left: Math.min(hoverPoint.x + 14, Math.max(8, size.w - 250)), top: hoverPoint.y + 14 }}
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

interface DrawState {
  cores: AtlasCoreMeta[]
  degreeLabel: (n: number) => string
  dpr: number
  edges: GraphEdge[]
  hoveredId: string | null
  hubs: GraphLayout['hubs']
  nodes: GraphNode[]
  positions: Map<string, NodePosition>
  selectedId: string | null
  showEdges: boolean
  showLabels: boolean
  size: Size
  transform: ViewTransform
}

function drawGraph(ctx: CanvasRenderingContext2D, state: DrawState): void {
  const { cores, degreeLabel, dpr, edges, hubs, hoveredId, nodes, positions, selectedId, showEdges, showLabels, size, transform } = state
  const styles = getComputedStyle(ctx.canvas)
  const read = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback

  const textPrimary = read('--ui-text-primary', '#e6e6e6')
  const textSecondary = read('--ui-text-secondary', '#9aa0a6')
  const textTertiary = read('--ui-text-tertiary', '#6f7480')
  const stroke = read('--ui-stroke-tertiary', '#3a3f47')
  const accent = read('--ui-accent', '#5b9cf6')
  const colorOf = (slug: string) => cores.find(core => core.slug === slug)?.color || textTertiary
  const nodeById = new Map(nodes.map(node => [node.id, node]))

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, size.w, size.h)
  ctx.save()
  ctx.translate(transform.tx, transform.ty)
  ctx.scale(transform.scale, transform.scale)

  const k = 1 / transform.scale // constant screen size at any zoom

  // Coloured cluster discs behind every sub-core.
  for (const hub of hubs) {
    if (hub.isMain) {
      continue
    }
    const color = hub.color || accent
    ctx.beginPath()
    ctx.arc(hub.x, hub.y, 120 * k, 0, Math.PI * 2)
    ctx.fillStyle = withAlpha(color, 0.06)
    ctx.fill()
    ctx.strokeStyle = withAlpha(color, 0.3)
    ctx.lineWidth = k
    ctx.stroke()
  }

  // Edges: solid inside a core, dashed across cores, dotted when unresolved.
  ctx.lineCap = 'round'
  for (const edge of edges) {
    if (!showEdges) {
      break
    }
    const from = positions.get(edge.source)
    const to = positions.get(edge.target)
    if (!from || !to) {
      continue
    }
    ctx.beginPath()
    ctx.moveTo(from.x, from.y)
    ctx.lineTo(to.x, to.y)
    if (edge.unresolved) {
      ctx.strokeStyle = withAlpha(textTertiary, 0.55)
      ctx.setLineDash([3 * k, 4 * k])
    } else if (edge.cross_core) {
      ctx.strokeStyle = withAlpha(accent, 0.65)
      ctx.setLineDash([7 * k, 5 * k])
    } else {
      ctx.strokeStyle = withAlpha(stroke, 0.75)
      ctx.setLineDash([])
    }
    ctx.lineWidth = (edge.cross_core ? 1.3 : 1) * k
    ctx.stroke()
  }
  ctx.setLineDash([])

  // Nodes.
  for (const [id, at] of positions) {
    const node = nodeById.get(id)
    if (!node) {
      continue
    }
    const color = node.unresolved ? textTertiary : colorOf(node.core)
    const isHovered = id === hoveredId
    const isSelected = id === selectedId
    const radius = node.is_core_hub
      ? (node.core === MAIN_CORE ? 24 : 15) * k
      : (node.unresolved ? 5 : 4.5 + Math.min(5, Math.sqrt(node.degree) * 1.6)) * k

    if (!node.unresolved && (node.is_core_hub || isHovered || isSelected)) {
      ctx.beginPath()
      ctx.arc(at.x, at.y, radius + 6 * k, 0, Math.PI * 2)
      ctx.fillStyle = withAlpha(color, 0.18)
      ctx.fill()
    }

    ctx.beginPath()
    ctx.arc(at.x, at.y, radius, 0, Math.PI * 2)
    if (node.unresolved) {
      ctx.fillStyle = 'transparent'
    } else if (node.is_core_hub) {
      ctx.fillStyle = withAlpha(color, 0.9)
    } else {
      ctx.fillStyle = withAlpha(color, isSelected || isHovered ? 0.85 : 0.45)
    }
    ctx.fill()
    ctx.strokeStyle = isSelected ? accent : withAlpha(color, 0.95)
    ctx.lineWidth = (isSelected ? 2.4 : 1.3) * k
    if (node.unresolved) {
      ctx.setLineDash([2 * k, 2 * k])
    }
    ctx.stroke()
    ctx.setLineDash([])
  }

  // Labels — density comes from `labelForNode`, never from a fixed list.
  ctx.textBaseline = 'middle'
  for (const [id, at] of positions) {
    if (!showLabels) {
      break
    }
    const node = nodeById.get(id)
    if (!node) {
      continue
    }
    const hub = node.is_core_hub ? hubs.find(item => item.slug === node.core) : undefined
    const label = labelForNode(node, {
      zoom: transform.scale,
      hovered: id === hoveredId,
      selected: id === selectedId,
      hubName: hub?.name
    })
    if (!label) {
      continue
    }
    const radius = node.is_core_hub ? (node.core === MAIN_CORE ? 24 : 15) * k : 6 * k
    ctx.font = `${(node.is_core_hub ? 12 : 11) * k}px ui-sans-serif, system-ui, sans-serif`
    ctx.fillStyle = id === selectedId || id === hoveredId ? textPrimary : textSecondary
    ctx.fillText(label, at.x + radius + 5 * k, at.y)
    if (hub) {
      ctx.font = `${10 * k}px ui-sans-serif, system-ui, sans-serif`
      ctx.fillStyle = textTertiary
      ctx.fillText(degreeLabel(hub.count), at.x - 20 * k, at.y + 36 * k)
    }
  }

  ctx.restore()
}

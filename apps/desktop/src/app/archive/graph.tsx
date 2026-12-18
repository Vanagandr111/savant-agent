/**
 * Archive memory graph — native SVG view.
 * Layout/selection patterns adapted from brain-graph (MIT,
 * PIR8-Software/hermes-brain-graph); implemented natively for Savant.
 */

import { useMemo, useState } from 'react'

import type { ArchiveEdge, ArchiveGraph, ArchiveNode } from '@/api/archive'

import type { ArchiveCopy } from './copy'

const WIDTH = 1040
const HEIGHT = 620

interface Positioned {
  x: number
  y: number
}

function layoutGraph(graph: ArchiveGraph): {
  positions: Record<string, Positioned>
  cores: Array<{ slug: string; color: string; name: string; x: number; y: number; count: number }>
} {
  const positions: Record<string, Positioned> = {}
  const center = { x: WIDTH / 2, y: HEIGHT / 2 }
  const hubByCore = new Map<string, ArchiveNode>()
  for (const node of graph.nodes) {
    if (node.is_core_hub && node.core && !hubByCore.has(node.core)) {
      hubByCore.set(node.core, node)
    }
  }
  const coreMetas = graph.cores.filter(item => item.slug !== '_core' || item.is_main)
  const ordered = [...coreMetas].sort((a, b) => {
    if (a.slug === '_core') return -1
    if (b.slug === '_core') return 1
    return a.slug.localeCompare(b.slug)
  })
  const subCores = ordered.filter(item => item.slug !== '_core')
  const mainExists = ordered.some(item => item.slug === '_core')
  if (mainExists) {
    positions['__hub__:_core'] = { ...center }
  }
  const radius = Math.min(WIDTH, HEIGHT) * 0.31
  const out: Array<{ slug: string; color: string; name: string; x: number; y: number; count: number }> = []
  if (mainExists) {
    const mainMeta = ordered.find(item => item.slug === '_core')
    out.push({
      slug: '_core',
      color: mainMeta?.color || '#d4a64a',
      name: mainMeta?.name || 'Main core',
      x: center.x,
      y: center.y,
      count: mainMeta?.notes || 0
    })
  }
  subCores.forEach((meta, index) => {
    const angle = (index / Math.max(1, subCores.length)) * Math.PI * 2 - Math.PI / 2
    out.push({
      slug: meta.slug,
      color: meta.color || '#5b9cf6',
      name: meta.name || meta.slug,
      x: center.x + Math.cos(angle) * radius,
      y: center.y + Math.sin(angle) * radius * 0.78,
      count: meta.notes || 0
    })
  })
  const hubPosition = (core: string): Positioned => {
    const found = out.find(item => item.slug === core)
    if (found) return { x: found.x, y: found.y }
    if (positions['__hub__:_core']) return positions['__hub__:_core']
    return center
  }
  const groups = new Map<string, ArchiveNode[]>()
  for (const node of graph.nodes) {
    if (node.is_core_hub || node.unresolved) continue
    const key = node.core || '_other'
    groups.set(key, [...(groups.get(key) || []), node])
  }
  groups.forEach((nodes, core) => {
    const hub = hubPosition(core)
    const sorted = [...nodes].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
    sorted.forEach((node, index) => {
      const angle = index * 2.399963229728653 + (core.length % 7) * 0.4
      const ring = 46 + Math.sqrt(index) * 29
      positions[node.id] = {
        x: Math.max(34, Math.min(WIDTH - 34, hub.x + Math.cos(angle) * ring)),
        y: Math.max(30, Math.min(HEIGHT - 30, hub.y + Math.sin(angle) * ring * 0.78))
      }
    })
  })
  const ghosts = graph.nodes.filter(node => node.unresolved)
  ghosts.forEach((node, index) => {
    const angle = (index / Math.max(1, ghosts.length)) * Math.PI * 2 + 0.6
    positions[node.id] = {
      x: center.x + Math.cos(angle) * (radius + 58),
      y: center.y + Math.sin(angle) * (radius * 0.86 + 42)
    }
  })
  // Hubs are drawn from real INDEX.md nodes; place their node at the hub coordinate.
  for (const [core, node] of hubByCore) {
    positions[node.id] = hubPosition(core)
  }
  return { positions, cores: out }
}

function edgePath(edge: ArchiveEdge, positions: Record<string, Positioned>): string | null {
  const source = positions[edge.source]
  const target = positions[edge.target]
  if (!source || !target) return null
  const midX = (source.x + target.x) / 2
  const midY = (source.y + target.y) / 2 - 14
  return `M ${source.x} ${source.y} Q ${midX} ${midY} ${target.x} ${target.y}`
}

export function ArchiveGraphView({
  graph,
  selectedId,
  focusCore,
  copy,
  onSelect,
  onFocusCore
}: {
  graph: ArchiveGraph
  selectedId: string | null
  focusCore: string
  copy: ArchiveCopy
  onSelect: (path: string, core: string) => void
  onFocusCore: (core: string) => void
}) {
  const { positions, cores } = useMemo(() => layoutGraph(graph), [graph])
  const [zoom, setZoom] = useState(1)
  const zoomedViewBox = `${(WIDTH - WIDTH / zoom) / 2} ${(HEIGHT - HEIGHT / zoom) / 2} ${WIDTH / zoom} ${HEIGHT / zoom}`
  const nodeByCore = useMemo(() => new Map(cores.map(item => [item.slug, item])), [cores])

  if (graph.nodes.length === 0) {
    return (
      <div className='archive-graph-empty'>
        <span>{copy.emptyGraph}</span>
      </div>
    )
  }

  return (
    <div className='archive-graph-wrap'>
      <div className='archive-graph-tools'>
        <button
          aria-label='Zoom out'
          className='archive-tool-btn'
          onClick={() => setZoom(value => Math.max(0.55, Number((value - 0.15).toFixed(2))))}
          type='button'
        >
          −
        </button>
        <span className='archive-zoom-label'>{Math.round(zoom * 100)}%</span>
        <button
          aria-label='Zoom in'
          className='archive-tool-btn'
          onClick={() => setZoom(value => Math.min(2.2, Number((value + 0.15).toFixed(2))))}
          type='button'
        >
          +
        </button>
        <button className='archive-tool-btn' onClick={() => setZoom(1)} type='button'>
          ⤢
        </button>
      </div>
      <div className='archive-graph-legend'>
        {cores.map(core => (
          <button
            className={`archive-legend-item ${focusCore === core.slug ? 'is-active' : ''}`}
            key={core.slug}
            onClick={() => onFocusCore(core.slug)}
            type='button'
          >
            <i style={{ background: core.color }} />
            <span>{core.name}</span>
            <em>{core.count}</em>
          </button>
        ))}
      </div>
      <svg
        aria-label={copy.graph}
        className='archive-graph-svg'
        data-slot='archive-graph'
        viewBox={zoomedViewBox}
      >
        <g>
          {graph.edges.map(edge => {
            const path = edgePath(edge, positions)
            if (!path) return null
            return (
              <path
                className={`archive-edge ${edge.cross_core ? 'is-cross' : ''} ${edge.unresolved ? 'is-unresolved' : ''}`}
                d={path}
                data-edge-cross={edge.cross_core ? '1' : '0'}
                key={`${edge.source}->${edge.target}`}
              />
            )
          })}
        </g>
        <g>
          {graph.nodes.map(node => {
            const pos = positions[node.id]
            if (!pos) return null
            const core = nodeByCore.get(node.core)
            const color = node.unresolved ? 'var(--ui-text-tertiary)' : core?.color || '#8a8f98'
            const selected = selectedId === node.path || selectedId === node.id
            const radius = node.is_core_hub ? 15 : node.unresolved ? 4.5 : 4.5 + Math.min(3.5, Math.sqrt(node.degree))
            const clickable = Boolean(node.path) && !node.unresolved
            return (
              <g
                className={`archive-node ${selected ? 'is-selected' : ''} ${node.unresolved ? 'is-unresolved' : ''}`}
                data-node-id={node.id}
                key={node.id}
                onClick={() => {
                  if (!clickable) return
                  if (node.is_core_hub && node.core && node.core !== '_core') {
                    onFocusCore(node.core)
                  }
                  onSelect(node.path, node.core)
                }}
                style={{ cursor: clickable ? 'pointer' : 'default' }}
              >
                <title>
                  {`${node.title} · ${node.core || copy.unresolved}${node.unresolved ? ` · ${copy.unresolved}` : ''} · degree ${node.degree}`}
                </title>
                <circle
                  cx={pos.x}
                  cy={pos.y}
                  fill={node.is_core_hub ? color : 'var(--ui-bg-editor)'}
                  r={radius}
                  stroke={color}
                  strokeDasharray={node.unresolved ? '2 2' : undefined}
                  strokeWidth={selected ? 2.6 : node.is_core_hub ? 2.4 : 1.4}
                />
                {(node.is_core_hub || selected || node.degree >= 5) && (
                  <text
                    className='archive-node-label'
                    x={pos.x + radius + 4}
                    y={pos.y + 3.5}
                  >
                    {node.is_core_hub
                      ? core?.name || node.core
                      : node.title.slice(0, 28)}
                  </text>
                )}
              </g>
            )
          })}
        </g>
      </svg>
    </div>
  )
}

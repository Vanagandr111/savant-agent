/**
 * Pure helpers for the native Atlas canvas — filtering, focus selection and
 * deterministic layout. No React, no DOM: the component only draws what this
 * file decides.
 *
 * Link-graph selection/layout patterns adapt brain-graph (MIT,
 * PIR8-Software/hermes-brain-graph); implemented natively for Savant.
 */

/** One note (or an unresolved wikilink ghost) in the graph payload. */
export interface GraphNode {
  id: string
  path: string
  title: string
  core: string
  category: string
  type?: string
  tags?: string[]
  reviewed: boolean
  auto_generated: boolean
  degree: number
  is_core_hub: boolean
  unresolved: boolean
  size_bytes?: number
  updated?: string
}

/** One link between nodes. `cross_core` spans cores; `unresolved` dangles. */
export interface GraphEdge {
  id?: string
  source: string
  target: string
  raw?: string
  cross_core: boolean
  unresolved: boolean
}

export interface NodePosition {
  x: number
  y: number
}

export interface GraphFilter {
  /** Free text matched against title, path, core and tags (case-insensitive). */
  q?: string
  /** Keep only this core's nodes (`''`/undefined = every core). */
  core?: string
}

export interface GraphFilterResult {
  nodes: GraphNode[]
  /** How many nodes survived the filter — the toolbar's counter numerator. */
  count: number
  /** How many nodes went in — the counter's denominator. */
  total: number
}

/** The main core every sub-core links back to. */
export const MAIN_CORE = '_core'

/** Golden-angle step: spreads a cluster evenly without a solver. */
const GOLDEN_ANGLE = 2.399963229728653

export function normalizeQuery(q?: string): string {
  return (q ?? '').trim().toLowerCase()
}

/** Does one node survive `filter`? Empty fields never narrow anything. */
export function nodeMatches(node: GraphNode, filter: GraphFilter = {}): boolean {
  const core = (filter.core ?? '').trim()
  if (core && node.core !== core) {
    return false
  }
  const q = normalizeQuery(filter.q)
  if (!q) {
    return true
  }
  const haystack = `${node.title}\n${node.path}\n${node.core}\n${(node.tags ?? []).join(' ')}`.toLowerCase()
  return haystack.includes(q)
}

/** Client-side filter with the counts the toolbar shows. */
export function filterGraph(nodes: readonly GraphNode[], filter: GraphFilter = {}): GraphFilterResult {
  const matched = nodes.filter(node => nodeMatches(node, filter))
  return { nodes: matched, count: matched.length, total: nodes.length }
}

/** id → node, for hit-testing and neighbour walks. */
export function indexNodesById(nodes: readonly GraphNode[]): Map<string, GraphNode> {
  return new Map(nodes.map(node => [node.id, node]))
}

export interface CoreFocusSelection {
  nodes: GraphNode[]
  edges: GraphEdge[]
  /** The selection's links into `_core` — the sub-core's bridges home. */
  bridges: GraphEdge[]
}

/**
 * The focused slice of the graph.
 *
 * - no focus: everything;
 * - `_core`: the main core plus every one-hop neighbour (the sub-core hubs
 *   that bridge into it);
 * - a sub-core: its own nodes plus the `_core` nodes it links to. Links to
 *   other sub-cores stay out of a focused view — they read in "all".
 *
 * Unresolved ghosts are never part of a focus selection.
 */
export function focusCoreSubgraph(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  focusCore?: string,
  /** Ids the selection may start from — a text filter's hits. Defaults to every node. */
  anchorIds?: ReadonlySet<string>
): CoreFocusSelection {
  const focus = (focusCore ?? '').trim()
  if (!focus && !anchorIds) {
    return { nodes: [...nodes], edges: [...edges], bridges: [] }
  }

  const byId = indexNodesById(nodes)
  const anchor = new Set<string>()
  for (const node of nodes) {
    if (anchorIds && !anchorIds.has(node.id)) {
      continue
    }
    if (focus) {
      if (node.unresolved) {
        continue
      }
      if (focus === MAIN_CORE ? node.core !== MAIN_CORE : node.core !== focus) {
        continue
      }
    }
    anchor.add(node.id)
  }

  const included = new Set(anchor)
  const bridges: GraphEdge[] = []
  // A text filter shows exactly its hits; a focus also pulls in the bridges.
  for (const edge of focus ? edges : []) {
    const sourceIn = anchor.has(edge.source)
    const targetIn = anchor.has(edge.target)
    if (sourceIn === targetIn) {
      continue
    }
    const otherId = sourceIn ? edge.target : edge.source
    const other = byId.get(otherId)
    if (!other || other.unresolved) {
      continue
    }
    // Into `_core` from a focused sub-core; out of `_core` into each sub-core's
    // hub — the structural bridges only, never a stray note on the other side.
    const isBridge = focus === MAIN_CORE ? other.is_core_hub && other.core !== MAIN_CORE : other.core === MAIN_CORE
    if (!isBridge) {
      continue
    }
    included.add(otherId)
    bridges.push(edge)
  }

  const selectedNodes = nodes.filter(node => included.has(node.id))
  const selectedEdges = edges.filter(edge => included.has(edge.source) && included.has(edge.target))
  return { nodes: selectedNodes, edges: selectedEdges, bridges }
}

/** Compose the view the canvas draws: filter first, then the focus slice. */
export function selectGraph(
  nodes: readonly GraphNode[],
  edges: readonly GraphEdge[],
  filter: GraphFilter = {}
): GraphFilterResult & { edges: GraphEdge[]; bridges: GraphEdge[] } {
  const filtered = filterGraph(nodes, filter)
  // The universe stays whole so a focused slice can still find its bridges.
  const anchorIds = new Set(filtered.nodes.map(node => node.id))
  const focused = focusCoreSubgraph(nodes, edges, filter.core, anchorIds)
  return { ...filtered, nodes: focused.nodes, edges: focused.edges, bridges: focused.bridges }
}

// ── Layout ───────────────────────────────────────────────────────────────────

export interface GraphHub {
  slug: string
  name: string
  color: string
  x: number
  y: number
  /** Notes the core holds (its cluster's size hint). */
  count: number
  isMain: boolean
}

export interface GraphLayout {
  positions: Map<string, NodePosition>
  hubs: GraphHub[]
  bounds: { minX: number; minY: number; maxX: number; maxY: number }
}

export interface LayoutOptions {
  width: number
  height: number
  /** Node ids that already sit at a hub (the `INDEX.md` rows). */
  hubIds?: ReadonlySet<string>
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/**
 * Deterministic layout: `_core` big and centred, sub-cores on an ellipse,
 * each core's notes in a golden-angle spiral around its hub, unresolved
 * ghosts on the outer ring. Same input → same picture, so tests can pin it.
 */
export function layoutGraph(
  nodes: readonly GraphNode[],
  cores: readonly { slug: string; name?: string; color?: string; notes?: number }[],
  options: LayoutOptions
): GraphLayout {
  const width = Math.max(1, options.width)
  const height = Math.max(1, options.height)
  const center = { x: width / 2, y: height / 2 }
  const positions = new Map<string, NodePosition>()

  const metaBySlug = new Map(cores.map(core => [core.slug, core]))
  const slugs = [...new Set([...cores.map(core => core.slug), ...nodes.map(node => node.core)].filter(Boolean))]
  slugs.sort((a, b) => (a === MAIN_CORE ? -1 : b === MAIN_CORE ? 1 : a.localeCompare(b)))

  const radiusX = Math.min(width, height) * 0.32
  const radiusY = radiusX * 0.78
  const hubs: GraphHub[] = []
  const hubPosition = new Map<string, NodePosition>()

  for (const [index, slug] of slugs.entries()) {
    const isMain = slug === MAIN_CORE
    const angle = isMain ? 0 : (index - (slugs.includes(MAIN_CORE) ? 1 : 0)) / Math.max(1, slugs.length - 1) * Math.PI * 2 - Math.PI / 2
    const x = isMain ? center.x : center.x + Math.cos(angle) * radiusX
    const y = isMain ? center.y : center.y + Math.sin(angle) * radiusY
    const meta = metaBySlug.get(slug)
    hubPosition.set(slug, { x, y })
    hubs.push({
      slug,
      name: meta?.name || slug,
      color: meta?.color || '',
      x,
      y,
      count: Number(meta?.notes || 0),
      isMain
    })
  }

  // Nodes that ARE a core hub (`INDEX.md`) sit exactly on their hub.
  const hubIds = options.hubIds ?? new Set(nodes.filter(node => node.is_core_hub).map(node => node.id))
  for (const node of nodes) {
    if (hubIds.has(node.id)) {
      const at = hubPosition.get(node.core) ?? center
      positions.set(node.id, { ...at })
    }
  }

  // Cluster every non-hub node around its core's hub.
  const clusters = new Map<string, GraphNode[]>()
  for (const node of nodes) {
    if (hubIds.has(node.id) || node.unresolved) {
      continue
    }
    const key = node.core || MAIN_CORE
    clusters.set(key, [...(clusters.get(key) || []), node])
  }
  clusters.forEach((cluster, slug) => {
    const at = hubPosition.get(slug) ?? center
    const seed = [...slug].reduce((sum, char) => sum + char.charCodeAt(0), 0)
    const ordered = [...cluster].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id))
    ordered.forEach((node, index) => {
      const angle = index * GOLDEN_ANGLE + (seed % 7) * 0.4
      const ring = 44 + Math.sqrt(index) * 26
      positions.set(node.id, {
        x: clamp(at.x + Math.cos(angle) * ring, 24, width - 24),
        y: clamp(at.y + Math.sin(angle) * ring * 0.8, 24, height - 24)
      })
    })
  })

  // Unresolved ghosts circle the whole map, outside every cluster.
  const ghosts = nodes.filter(node => node.unresolved)
  ghosts.forEach((node, index) => {
    const angle = (index / Math.max(1, ghosts.length)) * Math.PI * 2 + 0.6
    positions.set(node.id, {
      x: clamp(center.x + Math.cos(angle) * (radiusX + 70), 24, width - 24),
      y: clamp(center.y + Math.sin(angle) * (radiusY + 56), 24, height - 24)
    })
  })

  // Any node the branches above missed (unknown core) lands near the centre.
  for (const node of nodes) {
    if (!positions.has(node.id)) {
      positions.set(node.id, { ...center })
    }
  }

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  for (const position of positions.values()) {
    minX = Math.min(minX, position.x)
    minY = Math.min(minY, position.y)
    maxX = Math.max(maxX, position.x)
    maxY = Math.max(maxY, position.y)
  }
  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = width
    maxY = height
  }

  return { positions, hubs, bounds: { minX, minY, maxX, maxY } }
}

// ── Label density ────────────────────────────────────────────────────────────

export interface LabelOptions {
  /** Current zoom — labels thin out when the map is zoomed far out. */
  zoom: number
  hovered?: boolean
  selected?: boolean
  /** Name of the node's core, used for hub labels. */
  hubName?: string
}

/** Truncate to `max` characters with an ellipsis (never mid-word needed here). */
export function truncateLabel(text: string, max = 24): string {
  const value = (text || '').trim()
  return value.length <= max ? value : `${value.slice(0, Math.max(1, max - 1))}…`
}

/**
 * Which label (if any) a node draws. Hubs, the hovered node and the selected
 * node always speak; ordinary notes speak when zoomed in or well-connected,
 * which keeps a dense cluster readable without hiding its shape.
 */
export function labelForNode(node: GraphNode, options: LabelOptions): string | null {
  const title = node.is_core_hub ? options.hubName || node.title : truncateLabel(node.title)
  if (node.is_core_hub) {
    return title
  }
  if (options.hovered || options.selected) {
    return truncateLabel(node.title, 32)
  }
  if (options.zoom >= 1.35 || node.degree >= 6) {
    return title
  }
  return null
}

/**
 * AtlasGraphViewport — isolated full-bleed graph slot.
 *
 * The page passes only the graph data, selection and three intents. Swapping
 * the internal Canvas 2D view for a future 3D renderer touches this file
 * (and its canvas implementation), never the IDE shell around it.
 */

import { useCallback, useMemo, useState } from 'react'

import { useI18n } from '@/i18n'

import { type AtlasGraph } from '@/api/atlas'
import { AtlasCosmosCanvas } from './cosmos-canvas'
import { type GraphFilter, type GraphNode } from './graph-model'

export interface AtlasGraphViewportProps {
  graph: AtlasGraph | null
  selectedPath: string | null
  onSelectNode: (path: string) => void
  onOpenNote: (path: string) => void
  onFocusCore: (core: string) => void
}

export function AtlasGraphViewport({
  graph,
  selectedPath,
  onSelectNode,
  onOpenNote,
  onFocusCore
}: AtlasGraphViewportProps) {
  const { t } = useI18n()
  const copy = t.atlas
  const [filter, setFilter] = useState<GraphFilter>({ q: '' })

  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  const cores = graph?.cores ?? []

  const selectedId = useMemo(() => {
    if (!selectedPath) {
      return null
    }
    return nodes.find(node => node.path === selectedPath)?.id ?? null
  }, [nodes, selectedPath])

  const handleSelectNode = useCallback(
    (node: GraphNode) => {
      if (node.path) {
        onSelectNode(node.path)
      }
    },
    [onSelectNode]
  )

  const handleOpen = useCallback(
    (node: GraphNode) => {
      if (node.path) {
        onOpenNote(node.path)
      }
    },
    [onOpenNote]
  )

  const handleFocusCore = useCallback(
    (core: string) => {
      setFilter(previous => ({ ...previous, core: core || undefined }))
      onFocusCore(core)
    },
    [onFocusCore]
  )

  const handleReset = useCallback(() => {
    setFilter({ q: '' })
    onFocusCore('')
  }, [onFocusCore])

  if (!graph) {
    return (
      <div className='atlas-graph atlas-graph-loading' data-slot='atlas-graph-viewport'>
        <div className='atlas-muted'>{copy.loading}</div>
      </div>
    )
  }

  return (
    <div className='atlas-graph-viewport' data-slot='atlas-graph-viewport'>
      <AtlasCosmosCanvas
        cores={cores}
        edges={edges}
        filter={filter}
        nodes={nodes}
        onFilterChange={setFilter}
        onFocusCore={handleFocusCore}
        onOpen={handleOpen}
        onReset={handleReset}
        onSelectNode={handleSelectNode}
        selectedId={selectedId}
      />
    </div>
  )
}

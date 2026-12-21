/**
 * AtlasGraphViewport — isolated full-bleed graph slot.
 *
 * The page passes graph data, selection and note intents. The multi-star
 * cosmos renderer and glass note card live behind this narrow contract.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'

import { useI18n } from '@/i18n'

import { type AtlasGraph } from '@/api/atlas'
import { AtlasCosmosCanvas } from './cosmos-canvas'
import { type GraphNode } from './graph-model'
import { AtlasNoteCard } from './note-card'
import { buildWikiTitleMap } from './wiki-links'

export interface AtlasGraphViewportProps {
  graph: AtlasGraph | null
  selectedPath: string | null
  explorerCollapsed?: boolean
  birthPaths?: string[]
  guideFocus?: { type: 'node' | 'core' | 'none'; path: string; core: string } | null
  guideHighlights?: string[]
  onCleanViewChange?: (clean: boolean) => void
  onSelectNode: (path: string) => void
  onOpenNote: (path: string) => void
  onFocusCore: (core: string) => void
  onClearSelection?: () => void
  onNoteChanged?: () => void
  /** One-shot camera flight request forwarded to the galaxy canvas. */
  focusRequest?: { path: string; nonce: number } | null
}

export function AtlasGraphViewport({
  graph,
  selectedPath,
  explorerCollapsed = false,
  birthPaths = [],
  guideFocus,
  guideHighlights,
  onCleanViewChange,
  onSelectNode,
  onOpenNote,
  onFocusCore,
  onClearSelection,
  onNoteChanged,
  focusRequest
}: AtlasGraphViewportProps) {
  const { t } = useI18n()
  const copy = t.atlas
  const nodes = graph?.nodes ?? []
  const edges = graph?.edges ?? []
  const cores = graph?.cores ?? []
  const [webglModule, setWebglModule] = useState<typeof import('./cosmos-webgl') | null>(null)

  useEffect(() => {
    let cancelled = false
    import('./cosmos-webgl')
      .then(module => {
        if (!cancelled) {
          setWebglModule(module)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const selectedId = useMemo(() => {
    if (!selectedPath) {
      return null
    }
    return nodes.find(node => node.path === selectedPath)?.id ?? null
  }, [nodes, selectedPath])
  const wikiTitles = useMemo(() => buildWikiTitleMap(nodes), [nodes])

  const handleSelectNode = useCallback(
    (node: GraphNode | null) => {
      if (!node) {
        onClearSelection?.()
        return
      }
      if (node.path) {
        onSelectNode(node.path)
      }
    },
    [onClearSelection, onSelectNode]
  )

  const handleOpen = useCallback(
    (node: GraphNode) => {
      if (node.path) {
        onOpenNote(node.path)
      }
    },
    [onOpenNote]
  )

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
        birthPaths={birthPaths}
        cores={cores}
        edges={edges}
        explorerCollapsed={explorerCollapsed}
        focusRequest={focusRequest}
        guideFocus={guideFocus}
        guideHighlights={guideHighlights}
        nodes={nodes}
        onCleanViewChange={onCleanViewChange}
        onClearSelection={onClearSelection}
        onFocusCore={onFocusCore}
        onOpen={handleOpen}
        onSelectNode={handleSelectNode}
        selectedId={selectedId}
        webglModule={webglModule}
      />
      {selectedPath && (
        <AtlasNoteCard
          onChanged={onNoteChanged}
          onClose={() => onClearSelection?.()}
          onOpenTab={onOpenNote}
          path={selectedPath}
          wikiTitles={wikiTitles}
        />
      )}
    </div>
  )
}

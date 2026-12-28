import { expect, it } from 'vitest'
import { atlasSummaryLabel, atlasToolLabel, isAtlasTool, summarizeAtlasTools } from './atlas-tools'

it('labels atlas tool calls with the key argument', () => {
  expect(isAtlasTool('atlas_read')).toBe(true)
  expect(isAtlasTool('read_file')).toBe(false)
  expect(atlasToolLabel('atlas_search', { query: 'parser cache' })).toBe('Атлас · поиск: parser cache')
  expect(atlasToolLabel('atlas_read', { path: 'cores/demo/wiki/a.md' })).toBe('Атлас · чтение заметки: cores/demo/wiki/a.md')
  expect(atlasToolLabel('atlas_upsert_note', { path: 'cores/demo/wiki/b.md' })).toContain('запись заметки')
})

it('summarizes atlas calls for the worked badge', () => {
  const summary = summarizeAtlasTools([
    { type: 'tool-call', toolName: 'atlas_search' },
    { type: 'tool-call', toolName: 'atlas_read' },
    { type: 'tool-call', toolName: 'atlas_read' },
    { type: 'tool-call', toolName: 'atlas_upsert_note' },
    { type: 'tool-call', toolName: 'terminal' },
    { type: 'text' }
  ])
  expect(summary).toEqual({ reads: 2, writes: 1, searches: 1, total: 4 })
  expect(atlasSummaryLabel(summary)).toBe('Атлас: 1 поиск, 2 чтения, 1 запись')
})

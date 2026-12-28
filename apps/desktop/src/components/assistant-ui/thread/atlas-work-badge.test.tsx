import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { AtlasPrefetchPlaque } from './atlas-prefetch'
import { turnWorkFold, turnWorkRow, TurnWorkSummary } from './turn-work-fold'

it('folds atlas calls and keeps a compact atlas badge on the worked line', () => {
  const row = turnWorkRow('m1', [
    { type: 'tool-call', toolName: 'atlas_search', args: {}, timestamp: 1, completedAt: 2 },
    { type: 'tool-call', toolName: 'atlas_read', args: {}, timestamp: 2, completedAt: 3 },
    { type: 'tool-call', toolName: 'atlas_upsert_note', args: {}, timestamp: 3, completedAt: 4 },
    { type: 'text', text: 'Готово.', timestamp: 4 }
  ], { durationS: 3 })
  const fold = turnWorkFold([row], 1)!
  expect(fold.atlas).toEqual({ reads: 1, writes: 1, searches: 1, total: 3 })
  const { container } = render(
    <TurnWorkSummary durationS={fold.durationS} onToggle={() => {}} open={false} userDevice={false} atlas={fold.atlas} />
  )
  expect(container.textContent).toContain('Атлас: 1 поиск, 1 чтение, 1 запись')
})

it('keeps the prefetch plaque out of the transcript when notes are empty', () => {
  const { container } = render(<AtlasPrefetchPlaque meta={{ core: 'x', core_name: 'X', notes: [] }} />)
  expect(container.textContent).toBe('')
})

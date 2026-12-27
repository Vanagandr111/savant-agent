import { describe, expect, it } from 'vitest'

import { graftRefreshedTailOntoBackfill } from '@/app/chat/transcript-backfill'
import {
  type ChatMessage,
  latestTranscriptRowId,
  preserveLocalAssistantErrors,
  preserveLocalSystemNotices,
  textPart
} from '@/lib/chat-messages'

import { preserveLocalPendingTurnMessages } from './utils'

const stored = (rowId: number, role: ChatMessage['role'], text: string, timestamp: number): ChatMessage => ({
  id: `row-${rowId}-${role}`,
  role,
  parts: [textPart(text)],
  rowId,
  timestamp
})

const local = (
  id: string,
  role: ChatMessage['role'],
  text: string,
  timestamp: number,
  anchorRowId?: number,
  extra: Partial<ChatMessage> = {}
): ChatMessage => ({
  id,
  role,
  parts: [textPart(text)],
  timestamp,
  ...(anchorRowId !== undefined ? { anchorRowId } : {}),
  ...extra
})

const hydrate = (page: ChatMessage[], window: ChatMessage[]): ChatMessage[] =>
  preserveLocalSystemNotices(
    preserveLocalAssistantErrors(
      preserveLocalPendingTurnMessages(graftRefreshedTailOntoBackfill(page, window), window),
      window
    ),
    window
  )

describe('local row chronology across tail hydration', () => {
  it('keeps 0:26 local rows before later stored rows and the new 1:48 review at the bottom', () => {
    const row10 = stored(10, 'user', 'old prompt 0:25', 25)
    const slashStop = local('system-stop', 'system', 'slash:/stop\nStopped the active turn.', 26, 10)
    const slashGoal = local('system-goal', 'system', 'slash:/goal\n⊙ Цель задана', 26, 10)
    const interrupted = local(
      'assistant-interrupted-operation',
      'assistant',
      'Operation interrupted: waiting for model response (20.1s elapsed).',
      26,
      10,
      { pending: false, interrupted: true }
    )
    const reviewOld = local(
      'review-summary-old',
      'system',
      "review:Self-improvement review: Skill 'old' created",
      26,
      10
    )
    const window = [row10, slashStop, slashGoal, interrupted, reviewOld]

    const row11 = stored(11, 'user', 'new prompt 1:47', 7000)
    const row12 = stored(12, 'assistant', 'new answer 1:47', 7040)
    const page = [stored(10, 'user', 'old prompt 0:25', 25), row11, row12]

    const grafted = graftRefreshedTailOntoBackfill(page, window)
    expect(grafted.map(message => message.id)).toEqual([
      row10.id,
      slashStop.id,
      slashGoal.id,
      interrupted.id,
      reviewOld.id,
      row11.id,
      row12.id
    ])

    const hydrated = hydrate(page, window)
    expect(hydrated.map(message => message.id)).toEqual([
      row10.id,
      slashStop.id,
      slashGoal.id,
      interrupted.id,
      reviewOld.id,
      row11.id,
      row12.id
    ])

    const reviewNew = local(
      'review-summary-new',
      'system',
      "review:Self-improvement review: Skill 'new' created",
      7080,
      latestTranscriptRowId(hydrated)
    )
    const final = [...hydrated, reviewNew]

    expect(final.map(message => message.id)).toEqual([
      row10.id,
      slashStop.id,
      slashGoal.id,
      interrupted.id,
      reviewOld.id,
      row11.id,
      row12.id,
      reviewNew.id
    ])
  })

  it('keeps the interrupted reply anchored when reconciliation runs without the graft helper', () => {
    const row10 = stored(10, 'user', 'old prompt 0:25', 25)
    const interrupted = local(
      'assistant-interrupted-operation',
      'assistant',
      'Operation interrupted: waiting for model response (20.1s elapsed).',
      26,
      10,
      { pending: false, interrupted: true }
    )
    const row11 = stored(11, 'user', 'new prompt 1:47', 7000)

    const reconciled = preserveLocalPendingTurnMessages([row10, row11], [row10, interrupted])

    expect(reconciled.map(message => message.id)).toEqual([row10.id, interrupted.id, row11.id])
  })
})

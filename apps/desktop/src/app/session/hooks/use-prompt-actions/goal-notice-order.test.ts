import { describe, expect, it } from 'vitest'

import { type ChatMessage, textPart } from '@/lib/chat-messages'

import { appendNoticeBeforeReply } from './rewind'

const notice = { id: 'notice-1', role: 'system', parts: [textPart('⊙ Цель задана')] } as unknown as ChatMessage
const review = { id: 'review-1', role: 'system', parts: [textPart('review:…')] } as unknown as ChatMessage
const user = (id: string) => ({ id, role: 'user', parts: [] }) as unknown as ChatMessage
const assistant = (id: string) => ({ id, role: 'assistant', parts: [] }) as unknown as ChatMessage

const base = { interimBoundaryPending: false, streamId: null as string | null }
const ids = (state: { messages: ChatMessage[] }) => state.messages.map(message => message.id)

describe('appendNoticeBeforeReply (/goal plaque placement)', () => {
  it('inserts the plaque above the reply it started while that reply streams', () => {
    const state = { ...base, messages: [user('u1'), assistant('live')], streamId: 'live' }
    const next = appendNoticeBeforeReply(state, notice)

    expect(ids(next)).toEqual(['u1', 'notice-1', 'live'])
    // Never seals the stream: the kickoff's deltas keep streaming below the plaque.
    expect(next.streamId).toBe('live')
    expect(next.interimBoundaryPending).toBe(false)
  })

  it('inserts above a reply that already finished when the notice lands late', () => {
    const state = { ...base, messages: [user('u1'), assistant('done')] }

    expect(ids(appendNoticeBeforeReply(state, notice))).toEqual(['u1', 'notice-1', 'done'])
  })

  it('never lands after the review row that follows the reply', () => {
    const state = { ...base, messages: [user('u1'), assistant('reply'), review] }

    // Walking back past system rows keeps the order plaque → reply → review, not the tail.
    expect(ids(appendNoticeBeforeReply(state, notice))).toEqual(['u1', 'notice-1', 'reply', 'review-1'])
  })

  it('appends when there is no reply to precede (goal not started yet)', () => {
    const state = { ...base, messages: [user('u1')] }

    expect(ids(appendNoticeBeforeReply(state, notice))).toEqual(['u1', 'notice-1'])
  })

  it('appends after a newer user turn instead of splicing into the previous one', () => {
    const state = { ...base, messages: [user('u1'), assistant('old'), user('u2')] }

    expect(ids(appendNoticeBeforeReply(state, notice))).toEqual(['u1', 'old', 'u2', 'notice-1'])
  })
})

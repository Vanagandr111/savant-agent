import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'

import { sameAttachmentTurn } from './attachment-turn'

/** A committed stored row: the backend stamped its attachment rewrite markers. */
const stored = (text: string): ChatMessage =>
  ({ id: 'stored-1', role: 'user', parts: [{ type: 'text', text }] }) as unknown as ChatMessage

/** A local optimistic row: an embedded image part (a pasted clipboard image has no path to
 *  ref, so it carries no `attachmentRefs` and its text has no marker). */
const localImage = (text: string): ChatMessage =>
  ({
    id: 'user-sub-1',
    role: 'user',
    parts: [
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' },
      ...(text ? [{ type: 'text', text }] : [])
    ]
  }) as unknown as ChatMessage

const localText = (text: string): ChatMessage =>
  ({ id: 'user-sub-2', role: 'user', parts: [{ type: 'text', text }] }) as unknown as ChatMessage

describe('sameAttachmentTurn (image paste vs its committed twin)', () => {
  it('matches a captioned paste: stored rewrite markers + local embedded image part', () => {
    const committed = stored('look at this\n\n[Image attached at: C:/shot.png]')

    expect(sameAttachmentTurn(committed, localImage('look at this'))).toBe(true)
  })

  it('matches a captionless image paste (both sides attachment evidence, empty captions)', () => {
    const committed = stored('[Image attached at: C:/shot.png]')

    // Empty captions used to fail the match, so the optimistic row was preserved
    // beside its committed copy for the whole turn.
    expect(sameAttachmentTurn(committed, localImage(''))).toBe(true)
  })

  it('never matches a captionless TEXT row against a markers-only stored row', () => {
    const committed = stored('[Image attached at: C:/shot.png]')

    expect(sameAttachmentTurn(committed, localText(''))).toBe(false)
    expect(sameAttachmentTurn(committed, localText('look at this'))).toBe(false)
  })

  it('never matches a plain repeat without attachment markers on the stored side', () => {
    expect(sameAttachmentTurn(stored('look at this'), localImage('look at this'))).toBe(false)
    expect(sameAttachmentTurn(stored('look at this'), localText('look at this'))).toBe(false)
  })

  it('never matches across roles or when one side carries a different caption', () => {
    const committed = stored('first\n\n[Image attached at: C:/a.png]')

    expect(sameAttachmentTurn(committed, localImage('second'))).toBe(false)
    expect(sameAttachmentTurn(localImage('first'), stored('first\n\n[Image attached at: C:/a.png]'))).toBe(false)
  })
})

import type { AtlasGuideFocus, AtlasGuideReference, AtlasGuideResponse } from '@/api/atlas'

export interface GuideChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  references?: AtlasGuideReference[]
  focus?: AtlasGuideFocus
  highlights?: string[]
}

/** Last 6 turns sent to the guide; keeps the local mini-chat lightweight. */
export function buildGuideHistory(messages: readonly GuideChatMessage[]): Array<{ role: string; content: string }> {
  return messages
    .slice(-6)
    .map(message => ({ role: message.role, content: message.text.slice(0, 1200) }))
}

export function messageFromGuide(response: AtlasGuideResponse, id: string): GuideChatMessage {
  return {
    id,
    role: 'assistant',
    text: response.answer,
    references: response.references ?? [],
    focus: response.focus,
    highlights: response.highlights ?? []
  }
}

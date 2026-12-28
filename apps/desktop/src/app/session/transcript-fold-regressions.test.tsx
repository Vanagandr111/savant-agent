import type { ThreadMessage } from '@assistant-ui/react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { stubThreadEnvironment, ThreadRuntime } from '@/components/assistant-ui/test-utils'
import { Thread } from '@/components/assistant-ui/thread'
import { toChatMessages } from '@/lib/chat-messages'
import type { ChatMessage, ChatMessagePart } from '@/lib/chat-messages'
import { toRuntimeMessage } from '@/lib/chat-runtime'
import type { SessionMessage } from '@/types/hermes'

const text = (value: string): ChatMessagePart => ({ type: 'text', text: value, timestamp: 2 } as ChatMessagePart)
const thought = (value: string): ChatMessagePart => ({ type: 'reasoning', text: value, timestamp: 2 } as ChatMessagePart)
const call = (id: string): ChatMessagePart =>
  ({
    type: 'tool-call',
    toolCallId: id,
    toolName: 'terminal',
    args: { command: 'ls' },
    result: 'ok',
    timestamp: 2,
    completedAt: 3
  }) as ChatMessagePart

function assistant(id: string, parts: ChatMessagePart[], custom: Record<string, unknown> = {}): ChatMessage {
  return { id, role: 'assistant', parts, timestamp: 2, completedAt: 3, ...custom } as ChatMessage
}

function system(id: string, body: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: 'system', parts: [text(body)], timestamp: 3, ...extra } as ChatMessage
}

function runtime(messages: ChatMessage[]): ThreadMessage[] {
  return messages.map(toRuntimeMessage)
}

beforeEach(stubThreadEnvironment)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('keeps both final answers outside the fold when a background delivery opens a new logical turn', () => {
  const messages = runtime([
    { id: 'u1', role: 'user', parts: [text('go')], timestamp: 1 } as ChatMessage,
    assistant('a1', [thought('think-one'), text('Первый ответ пользователю.'), call('t1')]),
    system('bg1', 'Background Process Finished: job', {
      asyncResult: 'task report',
      asyncResultKind: 'process'
    }),
    assistant('a2', [thought('think-two'), text('Второй ответ после фона.'), call('t2')])
  ])

  const { container } = render(
    <ThreadRuntime messages={messages}>
      <Thread />
    </ThreadRuntime>
  )

  expect(container.textContent).toContain('Первый ответ пользователю.')
  expect(container.textContent).toContain('Второй ответ после фона.')
  expect(container.querySelectorAll('[data-slot="aui_response-group"]')).toHaveLength(2)
  expect(container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(2)
  expect(container.textContent).not.toContain('think-one')
  expect(container.textContent).not.toContain('think-two')
})

it('keeps visible text of an interrupted live reply and matches hydrated history structure', () => {
  const live = runtime([
    { id: 'u1', role: 'user', parts: [text('work')], timestamp: 1 } as ChatMessage,
    assistant('a1', [thought('live-thought'), text('Видимый частичный ответ.'), call('t1')], {
      durationS: 996,
      interrupted: true,
      timelineTimestamp: 1,
      timelineCompletedAt: 997
    } as never)
  ])

  const liveView = render(
    <ThreadRuntime messages={live}>
      <Thread />
    </ThreadRuntime>
  )

  expect(liveView.container.textContent).toContain('Видимый частичный ответ.')
  expect(liveView.container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(1)
  expect(liveView.container.textContent).not.toContain('live-thought')

  const stored: SessionMessage[] = [
    { role: 'user', content: 'work', timestamp: 1 },
    {
      role: 'assistant',
      content: 'Видимый частичный ответ.',
      reasoning: 'hydrated-thought',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } }],
      timestamp: 2,
      display_metadata: { interrupted: true } as never
    }
  ]
  const hydrated = toChatMessages(stored).map(toRuntimeMessage)
  const hydratedView = render(
    <ThreadRuntime messages={hydrated}>
      <Thread />
    </ThreadRuntime>
  )

  expect(hydratedView.container.textContent).toContain('Видимый частичный ответ.')
  expect(hydratedView.container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(1)
})

it('keeps a slash command plaque as a non-sticky timeline entry and renders newer messages below it', () => {
  const command = runtime([
    { id: 'u1', role: 'user', parts: [text('long task')], timestamp: 1 } as ChatMessage,
    assistant('a1', [text('old reply')]),
    system('cmd1', 'slash:/pause\n⏸️ Hermes is paused.'),
    assistant('a2', [text('new reply after pause')])
  ])

  const { container } = render(
    <ThreadRuntime messages={command}>
      <Thread />
    </ThreadRuntime>
  )

  const order = ['old reply', '/pause', 'new reply after pause'].map(marker => container.textContent!.indexOf(marker))
  expect(order.every(index => index >= 0)).toBe(true)
  expect(order[0]).toBeLessThan(order[1])
  expect(order[1]).toBeLessThan(order[2])

  // A stored human `/pause` command must never pin over newer messages.
  const userCommand = runtime([
    { id: 'u1', role: 'user', parts: [text('/pause')], timestamp: 1 } as ChatMessage,
    assistant('a1', [text('new answer')])
  ])
  const commandView = render(
    <ThreadRuntime messages={userCommand}>
      <Thread />
    </ThreadRuntime>
  )
  const userRow = commandView.container.querySelector<HTMLElement>('[data-slot="aui_user-message-root"]')

  expect(userRow).not.toBeNull()
  expect(userRow!.className).not.toContain('sticky')
})

it('folds a normal thought/tool/thought chain while leaving the final answer visible', () => {
  const messages = runtime([
    { id: 'u1', role: 'user', parts: [text('do it')], timestamp: 1 } as ChatMessage,
    assistant('a1', [thought('first thought'), call('t1'), thought('second thought'), text('Финальный ответ.')])
  ])

  const { container } = render(
    <ThreadRuntime messages={messages}>
      <Thread />
    </ThreadRuntime>
  )

  expect(container.textContent).toContain('Финальный ответ.')
  expect(container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(1)
  expect(container.textContent).not.toContain('first thought')
  expect(container.textContent).not.toContain('second thought')
})

function orderedFoldMarkers(root: HTMLElement, commentary: string[], finalAnswer: string): string[] {
  const relevant = new Set([...commentary, finalAnswer])
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: { marker: string; node: Node }[] = []
  let toolRowCount = 0
  let node = walker.nextNode()

  while (node) {
    const value = node.textContent ?? ''
    const marker = [...relevant].find(marker => value.includes(marker))

    if (marker) {
      nodes.push({ marker, node })
    }

    node = walker.nextNode()
  }

  for (const row of root.querySelectorAll('[data-tool-row]')) {
    toolRowCount += 1
    nodes.push({ marker: `tool_${toolRowCount}`, node: row })
  }

  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      if (nodes[j].node.compareDocumentPosition(nodes[i].node) & Node.DOCUMENT_POSITION_FOLLOWING) {
        ;[nodes[i], nodes[j]] = [nodes[j], nodes[i]]
      }
    }
  }

  return nodes.map(({ marker }) => marker)
}

function expectCommentaryInsideFoldAndFinalBelow(messages: ThreadMessage[]): void {
  const { container } = render(
    <ThreadRuntime messages={messages}>
      <Thread />
    </ThreadRuntime>
  )

  expect(container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(1)
  expect(container.textContent).toContain('final_answer')
  expect(container.textContent).not.toContain('commentary_1')
  expect(container.textContent).not.toContain('commentary_2')
  expect(container.textContent).not.toContain('commentary_3')
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)

  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"]'
  )
  expect(toggle).not.toBeNull()
  fireEvent.click(toggle!)

  expect(orderedFoldMarkers(container, ['commentary_1', 'commentary_2', 'commentary_3'], 'final_answer')).toEqual([
    'commentary_1',
    'tool_1',
    'commentary_2',
    'tool_2',
    'commentary_3',
    'tool_3',
    'final_answer'
  ])
  fireEvent.click(toggle!)
}

it('keeps multi-step commentary inside Работал ... in the live transcript, leaving only final_answer outside', () => {
  const messages = runtime([
    { id: 'u1', role: 'user', parts: [text('do the work')], timestamp: 1 } as ChatMessage,
    assistant(
      'a1',
      [text('commentary_1'), call('t1'), text('commentary_2'), call('t2'), text('commentary_3'), call('t3'), text('final_answer')],
      { durationS: 625 }
    )
  ])

  expectCommentaryInsideFoldAndFinalBelow(messages)
})

it('keeps multi-step commentary inside Работал ... for live interim bubbles', () => {
  const messages = runtime([
    { id: 'u1', role: 'user', parts: [text('do the work')], timestamp: 1 } as ChatMessage,
    assistant('a1', [text('commentary_1'), call('t1')], { durationS: 625, interim: true }),
    assistant('a2', [text('commentary_2'), call('t2')], { durationS: 625, interim: true }),
    assistant('a3', [text('commentary_3'), call('t3')], { durationS: 625, interim: true }),
    assistant('a4', [text('final_answer')], { durationS: 625 })
  ])

  expectCommentaryInsideFoldAndFinalBelow(messages)
})

it('renders a turn that ends on a tool call without leaking commentary or breaking the fold', () => {
  const messages = runtime([
    { id: 'u1', role: 'user', parts: [text('do the work')], timestamp: 1 } as ChatMessage,
    assistant('a1', [
      text('commentary_1'),
      call('t1'),
      text('commentary_2'),
      call('t2'),
      text('commentary_3'),
      call('t3')
    ])
  ])

  const { container } = render(
    <ThreadRuntime messages={messages}>
      <Thread />
    </ThreadRuntime>
  )

  expect(container.querySelectorAll('[data-slot="aui_turn-work-summary"]')).toHaveLength(1)
  expect(container.textContent).not.toContain('commentary_1')
  expect(container.textContent).not.toContain('commentary_2')
  expect(container.textContent).not.toContain('commentary_3')

  const toggle = container.querySelector<HTMLButtonElement>(
    '[data-slot="aui_turn-work-summary"] [data-slot="disclosure-row-toggle"]'
  )
  fireEvent.click(toggle!)

  expect(orderedFoldMarkers(container, ['commentary_1', 'commentary_2', 'commentary_3'], '')).toEqual([
    'commentary_1',
    'tool_1',
    'commentary_2',
    'tool_2',
    'commentary_3',
    'tool_3'
  ])
  fireEvent.click(toggle!)
})

it('keeps multi-step commentary inside Работал ... after hydration from stored history', () => {
  const stored: SessionMessage[] = [
    { role: 'user', content: 'do the work', timestamp: 1 },
    {
      role: 'assistant',
      content: 'commentary_1',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'terminal', arguments: '{"command":"echo 1"}' } }],
      timestamp: 2
    },
    { role: 'tool', tool_call_id: 't1', tool_name: 'terminal', content: 'ok1', timestamp: 3 },
    {
      role: 'assistant',
      content: 'commentary_2',
      tool_calls: [{ id: 't2', type: 'function', function: { name: 'terminal', arguments: '{"command":"echo 2"}' } }],
      timestamp: 4
    },
    { role: 'tool', tool_call_id: 't2', tool_name: 'terminal', content: 'ok2', timestamp: 5 },
    {
      role: 'assistant',
      content: 'commentary_3',
      tool_calls: [{ id: 't3', type: 'function', function: { name: 'terminal', arguments: '{"command":"echo 3"}' } }],
      timestamp: 6
    },
    { role: 'tool', tool_call_id: 't3', tool_name: 'terminal', content: 'ok3', timestamp: 7 },
    { role: 'assistant', content: 'final_answer', timestamp: 8 }
  ]

  expectCommentaryInsideFoldAndFinalBelow(toChatMessages(stored).map(toRuntimeMessage))
})

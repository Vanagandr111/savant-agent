import type { ThreadMessage } from '@assistant-ui/react'
import { cleanup, render } from '@testing-library/react'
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

import {
  AssistantRuntimeProvider,
  type ThreadMessage,
  ThreadPrimitive,
  useExternalStoreRuntime
} from '@assistant-ui/react'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { stubThreadEnvironment } from '../test-utils'

import { goalNoticeCollapsible } from './goal-notice'
import { SystemMessage } from './system-message'

stubThreadEnvironment()

function systemMessage(id: string, text: string): ThreadMessage {
  return {
    id,
    role: 'system',
    content: [{ type: 'text', text }],
    createdAt: new Date('2026-05-01T00:00:00.000Z'),
    metadata: { custom: {} }
  } as unknown as ThreadMessage
}

/** One chat's transcript, rendered through the real SystemMessage. */
function Chat({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({ messages, isRunning: false, onNew: async () => {} })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Messages components={{ Message: SystemMessage }} />
    </AssistantRuntimeProvider>
  )
}

afterEach(cleanup)

const GOAL_LINE =
  '⊙ Цель задана (бюджет 20 ходов): починить вёрстку «Ревью самосовершенствования» и порядок /goal в Desktop UI'
const PLAQUE = [
  GOAL_LINE,
  'Я продолжу работу, пока цель не будет достигнута, вы её не приостановите/очистите, или бюджет не исчерпается.',
  'Управление: /goal status · /goal pause · /goal resume · /goal clear'
].join('\n')

const text = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-slot="goal-notice-text"]')!
const toggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[data-slot="goal-notice-toggle"]')

describe('/goal plaque', () => {
  it('collapses a long notice to a two-line preview and expands on click', () => {
    expect(goalNoticeCollapsible(PLAQUE)).toBe(true)

    const { container } = render(<Chat messages={[systemMessage('goal-1', `slash:/goal\n${PLAQUE}`)]} />)

    expect(text(container).classList.contains('line-clamp-2')).toBe(true)
    expect(toggle(container)!.getAttribute('aria-expanded')).toBe('false')
    // The preview keeps the budget and the goal — the first clamped line.
    expect(text(container).textContent).toContain('бюджет 20 ходов')

    fireEvent.click(toggle(container)!)

    expect(toggle(container)!.getAttribute('aria-expanded')).toBe('true')
    expect(text(container).classList.contains('line-clamp-2')).toBe(false)
    expect(text(container).textContent).toContain('/goal clear')
  })

  it('renders the notice verbatim: one plaque, one control list, no RU+EN duplicate', () => {
    const { container } = render(<Chat messages={[systemMessage('goal-2', `slash:/goal\n${PLAQUE}`)]} />)
    const body = text(container).textContent ?? ''

    expect(body).toBe(PLAQUE)
    expect((body.match(/⊙/g) ?? []).length).toBe(1)
    expect((body.match(/\/goal status/g) ?? []).length).toBe(1)
    // The English judge paragraph the backend used to append must never reappear here.
    expect(body).not.toContain('After each turn')
    expect(body).not.toContain('Hermes keeps working')
  })

  it('shows a short notice expanded, without a toggle', () => {
    const short = '⊙ Цель задана (бюджет 3 ходов): ок'

    expect(goalNoticeCollapsible(short)).toBe(false)

    const { container } = render(<Chat messages={[systemMessage('goal-3', short)]} />)

    expect(toggle(container)).toBeNull()
    expect(text(container).classList.contains('line-clamp-2')).toBe(false)
    expect(text(container).textContent).toBe(short)
  })

  it('keeps the recorded slash header above a bare plaque', () => {
    const { container } = render(<Chat messages={[systemMessage('goal-4', `slash:/goal\n${PLAQUE}`)]} />)

    expect(container.querySelector('[data-slot="goal-notice-command"]')!.textContent).toBe('/goal')
    // A bare plaque (no recorded command) still renders, without a header row.
    const bare = render(<Chat messages={[systemMessage('goal-5', PLAQUE)]} />)
    expect(bare.container.querySelector('[data-slot="goal-notice-command"]')).toBeNull()
    expect(text(bare.container).textContent).toBe(PLAQUE)
  })
})

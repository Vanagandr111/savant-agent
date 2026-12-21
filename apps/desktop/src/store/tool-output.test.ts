import { beforeEach, describe, expect, it } from 'vitest'

import {
  $toolOutput,
  appendToolOutput,
  clearSessionToolOutput,
  clearToolOutput,
  stripAnsi,
  TOOL_OUTPUT_MAX_BYTES,
  TOOL_OUTPUT_MAX_LINES
} from './tool-output'

const entry = (sessionId: string, toolCallId: string) => $toolOutput.get()[`${sessionId}\u0000${toolCallId}`]

beforeEach(() => {
  $toolOutput.set({})
})

describe('tool output store (live console ring)', () => {
  it('appends chunks under (session, call id) so ids reused across chats never mix', () => {
    appendToolOutput('s1', 'call_0', 'alpha\n')
    appendToolOutput('s2', 'call_0', 'beta\n')

    expect(entry('s1', 'call_0')?.text).toBe('alpha\n')
    expect(entry('s2', 'call_0')?.text).toBe('beta\n')
  })

  it('counts lines and keeps the text intact for small output', () => {
    appendToolOutput('s', 'c', 'one\ntwo\n')
    appendToolOutput('s', 'c', 'three\n')

    expect(entry('s', 'c')).toEqual({ lines: 3, text: 'one\ntwo\nthree\n', truncated: false })
  })

  it('strips ANSI colour / OSC sequences and turns CR redraws into lines', () => {
    expect(stripAnsi('\u001b[32mgreen\u001b[0m and \u001b]8;;https://example.com\u0007link\u001b]8;;\u0007')).toBe(
      'green and link'
    )

    appendToolOutput('s', 'c', '\u001b[31mred\u001b[0m\nprogress 10%\rprogress 20%\r')

    const out = entry('s', 'c')
    expect(out?.text).not.toContain('\u001b[')
    expect(out?.text).toContain('red')
    expect(out?.text).toContain('progress 10%\nprogress 20%\n')
  })

  it('keeps only the last 500 lines and flags truncation', () => {
    appendToolOutput('s', 'c', Array.from({ length: 2000 }, (_, i) => `line${i}\n`).join(''))

    const out = entry('s', 'c')
    const lines = (out?.text ?? '').trimEnd().split('\n')

    expect(lines).toHaveLength(TOOL_OUTPUT_MAX_LINES)
    expect(lines[0]).toBe('line1500')
    expect(lines[lines.length - 1]).toBe('line1999')
    expect(out?.lines).toBe(2000)
    expect(out?.truncated).toBe(true)
  })

  it('caps the ring at 64 KiB even for one huge line', () => {
    appendToolOutput('s', 'c', 'x'.repeat(TOOL_OUTPUT_MAX_BYTES * 2))

    const out = entry('s', 'c')
    expect(out?.text.length).toBeLessThanOrEqual(TOOL_OUTPUT_MAX_BYTES)
    expect(out?.truncated).toBe(true)
  })

  it('ignores empty chunks and clears per call / per session', () => {
    appendToolOutput('s', 'c', '')
    expect(entry('s', 'c')).toBeUndefined()

    appendToolOutput('s', 'c1', 'a\n')
    appendToolOutput('s', 'c2', 'b\n')
    clearToolOutput('s', 'c1')
    expect(entry('s', 'c1')).toBeUndefined()
    expect(entry('s', 'c2')?.text).toBe('b\n')

    appendToolOutput('other', 'c', 'z\n')
    clearSessionToolOutput('s')
    expect(entry('s', 'c2')).toBeUndefined()
    expect(entry('other', 'c')?.text).toBe('z\n')
  })
})

import { atom, computed, onStop, type ReadableAtom } from 'nanostores'

/** Live console of a running terminal / execute_code call (`tool.output` events). */
export interface ToolOutput {
  /** Ring text: the last 500 lines / 64 KiB of stdout+stderr, ANSI stripped. */
  text: string
  /** Lines received in total (the console's line counter). */
  lines: number
  /** True once the ring dropped older output. */
  truncated: boolean
}

export const TOOL_OUTPUT_MAX_LINES = 500
export const TOOL_OUTPUT_MAX_BYTES = 64 * 1024

// CSI (colors, cursor), OSC (titles/hyperlinks), and single-char ESC sequences. The console renders
// plain text: a looping script's `\x1b[32m` junk must not reach the DOM.
const ANSI_SEQUENCE =
  // eslint-disable-next-line no-control-regex
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[@-Z\\-_]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_SEQUENCE, '')
}

// Keyed by `<session>\u0000<tool call id>` — call ids repeat across chats (`call_0`), the session is
// part of the identity. Ephemeral by design (never persisted): the log lives for the open view and
// is dropped when the session is cleared.
export const $toolOutput = atom<Record<string, ToolOutput>>({})

const outputKey = (sessionId: string, toolCallId: string) => `${sessionId}\u0000${toolCallId}`

const outputCache = new Map<string, ReadableAtom<ToolOutput | undefined>>()

export function $toolOutputFor(sessionId: string, toolCallId: string): ReadableAtom<ToolOutput | undefined> {
  const key = outputKey(sessionId, toolCallId)
  let cached = outputCache.get(key)

  if (!cached) {
    const callKey = outputKey(sessionId, toolCallId.replace(/:\d+$/, ''))
    const store = computed($toolOutput, rows => rows[key] ?? rows[callKey])
    onStop(store, () => {
      if (outputCache.get(key) === store) {
        outputCache.delete(key)
      }
    })
    outputCache.set(key, store)
    cached = store
  }

  return cached
}

/** Append one streamed chunk to a call's console. Keeps the tail within 500 lines / 64 KiB. */
export function appendToolOutput(sessionId: string, toolCallId: string, chunk: string): void {
  if (!sessionId || !toolCallId || !chunk) {
    return
  }

  // `\r` is how git/uv redraw a progress line in place; keep only the final segment of each line.
  const clean = stripAnsi(chunk).replace(/\r\n/g, '\n').replace(/\r/g, '\n')

  if (!clean) {
    return
  }

  const key = outputKey(sessionId, toolCallId)
  const rows = $toolOutput.get()
  const previous = rows[key]

  const addedLines = (clean.match(/\n/g) ?? []).length
  let text = (previous?.text ?? '') + clean
  let truncated = previous?.truncated ?? false

  if (text.length > TOOL_OUTPUT_MAX_BYTES) {
    text = text.slice(-TOOL_OUTPUT_MAX_BYTES)
    truncated = true
  }

  const lines = text.split('\n')

  if (lines.length > TOOL_OUTPUT_MAX_LINES + 1) {
    text = lines.slice(-(TOOL_OUTPUT_MAX_LINES + 1)).join('\n')
    truncated = true
  }

  const next: ToolOutput = { lines: (previous?.lines ?? 0) + addedLines, text, truncated }

  if (previous && previous.text === next.text && previous.lines === next.lines && previous.truncated === next.truncated) {
    return
  }

  $toolOutput.set({ ...rows, [key]: next })
}

export function clearToolOutput(sessionId: string, toolCallId: string): void {
  const rows = $toolOutput.get()
  const key = outputKey(sessionId, toolCallId)

  if (key in rows) {
    const { [key]: _done, ...rest } = rows
    $toolOutput.set(rest)
  }
}

/** Drop every console a session still holds (session closed / reset). */
export function clearSessionToolOutput(sessionId: string): void {
  const prefix = `${sessionId}\u0000`
  const rows = $toolOutput.get()
  const kept = Object.fromEntries(Object.entries(rows).filter(([key]) => !key.startsWith(prefix)))

  if (Object.keys(kept).length !== Object.keys(rows).length) {
    $toolOutput.set(kept)
  }
}

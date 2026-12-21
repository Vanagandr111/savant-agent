// The `hermes:api` expected-404 seam.
//
// Electron logs "Error occurred in handler for 'hermes:api'" with a full stack
// trace for every rejected `ipcMain.handle` invoke, and offers no way to opt a
// handler out. Desktop's session resolution is a deliberate probe ladder
// (`resolveStoredSession`: cache -> active backend -> each other profile), so a
// 404 there is a normal rung outcome the renderer already handles, but each
// one printed a stack into the launching terminal.
//
// The handler therefore throws this for that one expected case, and the IPC
// envelope (`withCloudSignInSentinel`, apps/shared/src/cloud-signin-ipc.ts)
// resolves it as its `not-found` variant; preload rethrows it as an ordinary
// `Error` carrying the identical `404: <body>` message. The renderer sees
// exactly the rejection it saw before; only Electron's logging is bypassed.
// The variant is main's own envelope, so no response body can pose as one.

export class ExpectedApiNotFound extends Error {
  readonly expectedApiNotFound = true
}

export function isExpectedApiNotFound(error: unknown): error is ExpectedApiNotFound {
  return error instanceof ExpectedApiNotFound
}

const HERMES_API_EXPECTED_404 = '__hermesExpected404__'
const HERMES_API_EXPECTED_SILENT = '__hermesExpectedError__'

// Expected backend timeouts during startup/restart are retried by callers;
// returning this sentinel keeps Electron from printing a scary handler stack.
export function isExpectedBackendTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /^Timed out connecting to Savant backend after \d+ms$/.test(message)
}

// True when `value` is a handler-resolved expected-404 sentinel, not real
// response data. Kept narrow: a plain object whose ONLY key is the sentinel and
// whose value is a string, so a backend payload can't be mistaken for one.
function isExpectedNotFoundSentinel(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }

  const keys = Object.keys(value as Record<string, unknown>)

  return (
    keys.length === 1 &&
    (keys[0] === HERMES_API_EXPECTED_404 || keys[0] === HERMES_API_EXPECTED_SILENT) &&
    typeof (value as Record<string, unknown>)[keys[0] as string] === 'string'
  )
}

// Restore the caller-visible contract: a sentinel becomes the rejection the
// renderer expects; anything else passes through untouched.
function unwrapExpectedNotFound(value: unknown): unknown {
  if (isExpectedNotFoundSentinel(value)) {
    throw new Error(value[HERMES_API_EXPECTED_404] ?? value[HERMES_API_EXPECTED_SILENT] ?? '')
  }

  return value
}

export {
  HERMES_API_EXPECTED_404,
  HERMES_API_EXPECTED_SILENT,
  isExpectedNotFoundSentinel,
  unwrapExpectedNotFound
}

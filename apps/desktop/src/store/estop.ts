import { atom } from 'nanostores'

/**
 * GLOBAL EMERGENCY STOP (`/pause`) — the read-only mirror of the backend's
 * `ESTOP` sentinel. The owner reports it beside the session-control snapshot
 * (`session.control.read` → `estop`); an older backend that omits the field
 * leaves this at "not engaged" so the bar degrades to the plain state matrix.
 */
export interface EstopState {
  engaged: boolean
  reason: null | string
}

export const IDLE_ESTOP: EstopState = { engaged: false, reason: null }

export const $estopState = atom<EstopState>(IDLE_ESTOP)

export function applyEstopSnapshot(value: unknown): EstopState {
  const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  const engaged = record?.engaged === true
  const reason = typeof record?.reason === 'string' && record.reason.trim() ? record.reason.trim() : null
  const current = $estopState.get()

  if (current.engaged === engaged && current.reason === reason) {
    return current
  }

  const next = engaged ? { engaged: true, reason } : IDLE_ESTOP

  $estopState.set(next)

  return next
}

export function clearEstopState(): void {
  $estopState.set(IDLE_ESTOP)
}

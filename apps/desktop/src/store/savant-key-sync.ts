// Keep the gateway's provider key equal to the key the account issues.
//
// The product promise is "an account IS the key": the panel issues one key per
// account, the launcher fetches it, and nobody ever edits a key by hand. That
// only holds while the written config keeps matching what the account hands
// out. It drifts — a stale write, a partial save, a config restored from an
// older backup — and every request then fails with `invalid API key` while the
// account itself is perfectly healthy (verified: the same key answers 200 on
// /v1/models from another machine).
//
// Nothing used to repair that: `ensureKey` ran only on the sign-in card and in
// Settings, and no path re-checked the config afterwards. So this module is the
// missing loop: fetch the account's key, compare it against what the config
// actually carries, and rewrite just that field when they disagree.

import { requestGatewayForProfile } from './gateway'
import { setMainModelAssignment } from './model-assignment'

export interface SavantKeySyncResult {
  /** The sync ran far enough to trust its verdict. */
  ok: boolean
  /** The config key differed from the account's and was rewritten. */
  changed: boolean
  /** What asked for this check (startup, timer, an auth failure). */
  reason: string
  message?: string
}

/** The provider route the gateway is currently configured to use. */
export interface SavantModelRoute {
  provider: string
  model: string
  base_url: string
  api_key: string
}

/**
 * Reconcile the gateway's inline key with the account's.
 *
 * Only a `custom` endpoint route is ours to write: any other provider resolves
 * its own credential elsewhere, and overwriting `api_key` there would pair the
 * account's key with somebody else's endpoint.
 *
 * Never throws — this runs on a timer and behind error handling, so a failed
 * check reports itself instead of becoming an unhandled rejection.
 */
export async function syncSavantKey(reason: string): Promise<SavantKeySyncResult> {
  try {
    const auth = window.hermesDesktop?.savantAuth
    if (!auth?.ensureKey) {
      return { ok: false, changed: false, reason, message: 'Account bridge unavailable.' }
    }

    const provision = await auth.ensureKey()
    if (!provision?.ok || !provision.key) {
      return { ok: false, changed: false, reason, message: provision?.message || 'No key issued.' }
    }
    const accountKey = provision.key

    const route = (await auth.modelRoute?.()) ?? null
    if (!route || !route.model) {
      return { ok: false, changed: false, reason, message: 'Provider route unreadable.' }
    }

    if ((route.provider || '').trim().toLowerCase() !== 'custom') {
      return { ok: false, changed: false, reason, message: `Route "${route.provider}" is not this account's endpoint.` }
    }

    if ((route.api_key || '') === accountKey) {
      return { ok: true, changed: false, reason }
    }

    // Rewrite the credential only: provider, model and base_url come back from
    // the config untouched so a drifted key can never re-route the gateway.
    await setMainModelAssignment({
      provider: route.provider,
      model: route.model,
      base_url: route.base_url,
      api_key: accountKey
    })

    // The runtime caches credentials; without this the rewrite lands on disk
    // and the old key keeps answering until the next restart.
    await requestGatewayForProfile('default', 'reload.env').catch(() => undefined)

    return { ok: true, changed: true, reason }
  } catch (error) {
    return {
      ok: false,
      changed: false,
      reason,
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

/** Minimum gap between two syncs: a rejected key storms retries, and each would re-probe. */
const MIN_SYNC_GAP_MS = 5 * 60_000
/** How often a healthy session re-checks anyway — drift appears with no error at all. */
const CHECK_EVERY_MS = 15 * 60_000
/** Let the first paint settle: a startup sync must not compete with the gateway dial. */
const STARTUP_DELAY_MS = 30_000

let lastSyncAt = 0
let inFlight: Promise<SavantKeySyncResult> | null = null

/** Run one sync, coalescing concurrent callers and honouring the minimum gap. */
export async function syncSavantKeyNow(reason: string, { force = false } = {}): Promise<SavantKeySyncResult> {
  if (inFlight) return inFlight
  if (!force && Date.now() - lastSyncAt < MIN_SYNC_GAP_MS) {
    return { ok: true, changed: false, reason, message: 'Skipped: checked moments ago.' }
  }

  lastSyncAt = Date.now()
  inFlight = syncSavantKey(reason).finally(() => {
    inFlight = null
  })

  return inFlight
}

/**
 * Keep the key reconciled while the app runs: once shortly after startup, then
 * on an interval, and whenever the tab returns to the foreground — a laptop
 * that slept through a key change would otherwise wait a whole interval.
 *
 * Returns the stop so an effect can unmount it cleanly.
 */
export function watchSavantKey(): () => void {
  // DOM timers hand back numbers here, not Node's Timeout handles.
  let startup: number | undefined
  let timer: number | undefined

  const check = () => {
    if (document.visibilityState !== 'visible') return
    void syncSavantKeyNow('interval')
  }

  startup = window.setTimeout(check, STARTUP_DELAY_MS)
  timer = window.setInterval(check, CHECK_EVERY_MS)
  document.addEventListener('visibilitychange', check)

  return () => {
    if (startup) clearTimeout(startup)
    if (timer) window.clearInterval(timer)
    document.removeEventListener('visibilitychange', check)
  }
}

/**
 * A request just failed with the account's key rejected. The account itself may
 * still be healthy — only the local copy went stale — so repair instead of
 * blaming the user, and let the retried request find the rewritten key.
 */
export function syncSavantKeyAfterRejection(): void {
  void syncSavantKeyNow('auth-rejected', { force: true })
}

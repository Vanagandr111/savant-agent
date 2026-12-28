/**
 * update-prompt-gate.ts
 *
 * One owner for "may the update dialog be shown right now?" — the first-launch
 * bootstrap (the 9-step «Настройка Savant» screen) and the startup auto-updater
 * are two independent lifecycles on one UI layer, and without a shared gate the
 * updater's 20s timer drops its modal on top of an in-flight install.ps1/git
 * run: the user either waits out a doomed dependency install or races the
 * installer against the bootstrap's file locks.
 *
 * Rules (main.ts is the only caller):
 *   - while a bootstrap is active no update prompt may appear;
 *   - one prompt per session (an «Отложить» comes back on the next launch);
 *   - a check that STARTED while idle but RESOLVES after the bootstrap began
 *     must not prompt either — hence the second `shouldPrompt()` after awaits;
 *   - before the9-step install runs, the feed is probed with a short timeout so
 *     a newer release is offered BEFORE cloning/downloading, never after;
 *   - accepting an update aborts the active bootstrap and WAITS for it to
 *     settle before any installer is spawned (no locked files left behind).
 *
 * Deliberately free of Electron imports so every rule is unit-testable.
 */

import { compareVersions } from './updater/savant-feed'

export type UpdatePromptGate = {
  /** A first-run setup / reconcile flow owns the screen. */
  beginSetup(): void
  endSetup(): void
  /** A bootstrap started (install.ps1 spawn is imminent). */
  beginBootstrap(): void
  /** The bootstrap settled (success, failure or cancel) — prompt allowed again. */
  endBootstrap(): void
  /** Downloading / applying an update or holding the install lock. */
  beginInstall(): void
  endInstall(): void
  /** The local backend reached backend.ready. Auto checks stay silent before this. */
  setBackendReady(ready: boolean): void
  isSetupActive(): boolean
  isBootstrapActive(): boolean
  isInstallActive(): boolean
  isBackendReady(): boolean
  /** Single source of truth: true while any setup/reconcile/install/boot gate is active. */
  isUpdateUiBlocked(): boolean
  /** Pre-bootstrap offer is deliberate, not an automatic check: allowed before setup starts. */
  shouldOfferPreBootstrap(): boolean
  /** The one question this session may still ask. */
  shouldPrompt(): boolean
  /** The dialog is on screen (or was refused) — closes the gate for the session. */
  notePromptShown(): void
  wasPromptShown(): boolean
}

export function createUpdatePromptGate(): UpdatePromptGate {
  let setupActive = false
  let bootstrapActive = false
  let installActive = false
  let backendReady = false
  let promptShown = false

  const isUpdateUiBlocked = (): boolean =>
    setupActive || bootstrapActive || installActive || !backendReady

  return {
    beginSetup() {
      setupActive = true
    },
    endSetup() {
      setupActive = false
    },
    beginBootstrap() {
      bootstrapActive = true
    },
    endBootstrap() {
      bootstrapActive = false
    },
    beginInstall() {
      installActive = true
    },
    endInstall() {
      installActive = false
    },
    setBackendReady(ready) {
      backendReady = ready
    },
    isSetupActive() {
      return setupActive
    },
    isBootstrapActive() {
      return bootstrapActive
    },
    isInstallActive() {
      return installActive
    },
    isBackendReady() {
      return backendReady
    },
    isUpdateUiBlocked,
    shouldOfferPreBootstrap() {
      return !promptShown && !setupActive && !bootstrapActive && !installActive
    },
    shouldPrompt() {
      return !isUpdateUiBlocked() && !promptShown
    },
    notePromptShown() {
      promptShown = true
    },
    wasPromptShown() {
      return promptShown
    }
  }
}

/** Absolute invariant: only a STRICTLY newer feed version is ever offered. */
export function isNewerVersion(feedVersion: string, currentVersion: string): boolean {
  return compareVersions(feedVersion, currentVersion) > 0
}

/** May an automatic update check even start? */
export function mayCheckForUpdate(gate: UpdatePromptGate): boolean {
  return !gate.isUpdateUiBlocked()
}

/** May a finished check raise a dialog / renderer offer? */
export function mayShowUpdateOffer(
  gate: UpdatePromptGate,
  info: { available: boolean; version?: string },
  currentVersion?: string
): boolean {
  if (!gate.shouldPrompt() || !info.available || !info.version) return false
  if (currentVersion && !isNewerVersion(info.version, currentVersion)) return false
  return true
}

/** Structural shape of a feed response — keeps this module DOM-free for tests. */
export type FeedResponse = { ok: boolean; json(): Promise<unknown> }
export type FeedFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<FeedResponse>

export type PreBootstrapUpdateOffer = { version: string; url: string; notes?: string }

/**
 * Fast pre-bootstrap probe of the update feed.
 *
 * Returns the offer only when the feed names a STRICTLY newer version; every
 * failure mode — offline, timeout, non-200, malformed body — resolves to null
 * so the bootstrap proceeds silently. The probe is bounded by `timeoutMs`
 * (default 3.5s): a slow feed must never hold the9-step install hostage.
 */
export async function probePreBootstrapUpdate(opts: {
  feedUrl: string
  current: string
  timeoutMs?: number
  fetchImpl?: FeedFetch
}): Promise<PreBootstrapUpdateOffer | null> {
  const { feedUrl, current, timeoutMs = 3500 } = opts
  const fetchImpl: FeedFetch = opts.fetchImpl ?? ((url, init) => fetch(url, init))

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(feedUrl, {
      headers: { 'cache-control': 'no-cache' },
      signal: controller.signal
    })
    if (!response.ok) return null
    const feed = (await response.json()) as { version?: string; url?: string; notes?: string }
    if (!feed.version || !feed.url) return null
    // Equal or older feed → nothing to offer before the bootstrap.
    if (!isNewerVersion(feed.version, current)) return null
    return { version: feed.version, url: feed.url, notes: feed.notes }
  } catch {
    // Offline / timeout / bad JSON: silent by design — the install continues.
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Abort an in-flight bootstrap and wait until it has actually settled, so the
 * updater never spawns an installer over a live install.ps1/git/uv tree.
 *
 * Returns false when the bootstrap did not settle within `timeoutMs` — the
 * caller must then NOT start the installer (retry lives on the next launch).
 */
export async function cancelBootstrapForUpdate(opts: {
  /** Invokes the bootstrap's AbortController.abort(). */
  abort: () => void
  /** The settle promise of the running bootstrap; null when none is running. */
  settle: Promise<void> | null
  timeoutMs?: number
  log?: (line: string) => void
}): Promise<boolean> {
  const { abort, settle, timeoutMs = 20_000, log = () => {} } = opts
  if (!settle) return true

  log('[savant] update accepted: aborting the active bootstrap before install')
  abort()

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
  })
  try {
    const outcome = await Promise.race([settle.then(() => 'settled' as const), timeout])
    if (outcome === 'timeout') {
      log(
        `[savant] WARNING: bootstrap did not settle within ${timeoutMs}ms; ` +
          'the installer was NOT started to avoid locked files — retry on next launch'
      )
      return false
    }
    log('[savant] bootstrap stopped; the update installer may start')
    return true
  } finally {
    if (timer) clearTimeout(timer)
  }
}

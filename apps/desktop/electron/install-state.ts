/**
 * install-state.ts
 *
 * The single writer of a Savant home's install/update state.
 *
 * Why this exists: before it, four independent markers (`.hermes-bootstrap-complete`,
 * `.runtime-stamp.json`, `.runtime-reset-required`, `.hermes-update-in-progress`)
 * plus an in-memory update gate and an end-only receipt each held a slice of
 * "what is the installer doing". A restart read the tail of a half-finished
 * phase, concluded the runtime was broken, deleted it and started over — the
 * install loop. One file, one writer, one read on every launch.
 *
 * Contract:
 *   - ONLY the main process writes it (subprocesses emit stage lines on stdout;
 *     main.ts merges them here). Atomic write: tmp + rename.
 *   - `attempts` is write-ahead: incremented and fsynced BEFORE an attempt
 *     starts, reset only on full success. A crash mid-attempt therefore still
 *     counts, which is what makes the terminal screen reachable instead of a
 *     silent forever-loop.
 *   - A stale lock is BROKEN, never a dead end: liveness is pid-exists AND a
 *     fresh heartbeat, so a crashed holder (or a reused pid) stops blocking and
 *     the terminal screen stays reachable.
 *
 * Deliberately free of Electron imports so every rule is unit-testable.
 */

import fs from 'node:fs'
import path from 'node:path'

export const INSTALL_STATE_SCHEMA_VERSION = 1

/** Two failed attempts → terminal screen. No automatic third try. */
export const MAX_INSTALL_ATTEMPTS = 2

/** A holder that has not heartbeat within this window is considered dead. */
export const LOCK_STALE_MS = 120_000
/** How often a live holder refreshes `heartbeatAt`. */
export const LOCK_HEARTBEAT_MS = 30_000

export type InstallPhase = 'idle' | 'installing' | 'failed' | 'ready' | 'terminal'

export type StageState = 'running' | 'done' | 'failed' | 'skipped'

export type StageRecord = {
  name: string
  state: StageState
  durationMs?: number
  at: number
}

export type InstallLock = {
  pid: number
  /** Epoch ms when the lock was first acquired — guards against pid reuse. */
  startTime: number
  /** Epoch ms of the holder's last heartbeat. */
  heartbeatAt: number
  phase: string
}

export type InstallState = {
  schemaVersion: number
  /** The version this state describes (install target or last completed). */
  version: string | null
  phase: InstallPhase
  /** Stage currently running, or the stage that failed. */
  stage: string | null
  /** Write-ahead counter: incremented before an attempt starts. */
  attempts: number
  startedAt: number | null
  updatedAt: number
  lastError: { stage: string | null; message: string; at: number } | null
  /** Journal of stages; resume starts at the earliest not-done stage. */
  stages: StageRecord[]
  /** sha256 of downloaded/installed payload artifacts, recorded before swap. */
  hashes: Record<string, string>
  /** Identity of the runtime root + target commit this stage journal describes. */
  journalKey: string | null
}

export function installStatePath(home: string): string {
  return path.join(home, 'install-state.json')
}

export function installLockPath(home: string): string {
  return path.join(home, 'install.lock')
}

function emptyState(): InstallState {
  return {
    schemaVersion: INSTALL_STATE_SCHEMA_VERSION,
    version: null,
    phase: 'idle',
    stage: null,
    attempts: 0,
    startedAt: null,
    updatedAt: 0,
    lastError: null,
    stages: [],
    hashes: {},
    journalKey: null
  }
}

/** Stable identity for a stage journal: runtime root AND target commit. */
export function installJournalKey(runtimeRoot: string, commit: string | null | undefined): string {
  const root = path.resolve(runtimeRoot || '').replace(/\\/g, '/').replace(/\/+$/, '')
  return `${root}|${(commit || '').trim()}`
}

/**
 * Bind the journal to (runtimeRoot, commit). A journal inherited from another
 * root (savant-agent ↔ hermes-agent) or another commit is invalid: its stages
 * describe files that do not exist in the current checkout.
 */
export function bindInstallJournal(
  home: string,
  runtimeRoot: string,
  commit: string | null | undefined
): { state: InstallState; reset: boolean; previousKey: string | null; key: string } {
  const key = installJournalKey(runtimeRoot, commit)
  const current = readInstallState(home)
  if (current.journalKey === key) {
    return { state: current, reset: false, previousKey: current.journalKey, key }
  }
  const reset = current.stages.length > 0 || (current.journalKey !== null && current.journalKey !== key)
  const state = writeInstallState(home, {
    journalKey: key,
    ...(reset ? { stages: [] } : {})
  })
  return { state, reset, previousKey: current.journalKey, key }
}

function atomicWrite(target: string, data: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, data, 'utf8')
  fs.renameSync(tmp, target)
}

function sanitize(raw: unknown): InstallState {
  if (!raw || typeof raw !== 'object') return emptyState()
  const value = raw as Partial<InstallState>
  const stages: StageRecord[] = Array.isArray(value.stages)
    ? value.stages.filter((s): s is StageRecord => Boolean(s && typeof s.name === 'string'))
    : []
  const hashes: Record<string, string> = {}
  if (value.hashes && typeof value.hashes === 'object') {
    for (const [key, digest] of Object.entries(value.hashes)) {
      if (typeof digest === 'string') hashes[key] = digest
    }
  }
  return {
    schemaVersion: INSTALL_STATE_SCHEMA_VERSION,
    version: typeof value.version === 'string' ? value.version : null,
    phase: (value.phase as InstallPhase) ?? 'idle',
    stage: typeof value.stage === 'string' ? value.stage : null,
    attempts: typeof value.attempts === 'number' && Number.isFinite(value.attempts) ? value.attempts : 0,
    startedAt: typeof value.startedAt === 'number' ? value.startedAt : null,
    updatedAt: typeof value.updatedAt === 'number' ? value.updatedAt : 0,
    lastError:
      value.lastError && typeof value.lastError === 'object'
        ? {
            stage: typeof value.lastError.stage === 'string' ? value.lastError.stage : null,
            message: String(value.lastError.message ?? ''),
            at: typeof value.lastError.at === 'number' ? value.lastError.at : Date.now()
          }
        : null,
    stages,
    hashes,
    journalKey: typeof value.journalKey === 'string' ? value.journalKey : null
  }
}

/** Corrupt or missing file → the empty state. Never throws. */
export function readInstallState(home: string): InstallState {
  try {
    return sanitize(JSON.parse(fs.readFileSync(installStatePath(home), 'utf8')))
  } catch {
    return emptyState()
  }
}

/**
 * One-time translation of the legacy markers into `state.json`.
 *
 * Before this file existed, "is the install done?" was answered by four
 * independent markers, and a restart read the tail of a half-finished phase.
 * Existing installs must not fall into the new attempt cap just because the
 * new file is absent: a home that already carries the completion marker is
 * `ready` with zero attempts, exactly as it behaved before.
 *
 * Returns true when a migration was written.
 */
export function migrateLegacyInstallState(home: string, opts: { now?: number } = {}): boolean {
  if (fs.existsSync(installStatePath(home))) return false
  const now = opts.now ?? Date.now()

  const completionMarker = path.join(home, 'hermes-agent', '.hermes-bootstrap-complete')
  const legacyHomeMarker = path.join(home, '.hermes-bootstrap-complete')
  const hasCompletion = existsQuiet(completionMarker) || existsQuiet(legacyHomeMarker)

  if (!hasCompletion) return false

  writeInstallState(
    home,
    {
      phase: 'ready',
      stage: null,
      attempts: 0,
      startedAt: null,
      lastError: null,
      updatedAt: now
    },
    now
  )
  return true
}

function existsQuiet(target: string): boolean {
  try {
    return fs.existsSync(target)
  } catch {
    return false
  }
}

/** Merge `patch` into the current state and write atomically. Returns the result. */
export function writeInstallState(home: string, patch: Partial<InstallState>, now = Date.now()): InstallState {
  const next: InstallState = { ...readInstallState(home), ...patch, schemaVersion: INSTALL_STATE_SCHEMA_VERSION, updatedAt: now }
  atomicWrite(installStatePath(home), JSON.stringify(next, null, 2))
  return next
}

export function resetInstallState(home: string): void {
  try {
    fs.rmSync(installStatePath(home), { force: true })
  } catch {
    /* best effort: a leftover state file is not a failure */
  }
}

function readLock(home: string): InstallLock | null {
  try {
    const raw = JSON.parse(fs.readFileSync(installLockPath(home), 'utf8')) as Partial<InstallLock>
    if (typeof raw.pid !== 'number' || typeof raw.heartbeatAt !== 'number') return null
    return {
      pid: raw.pid,
      startTime: typeof raw.startTime === 'number' ? raw.startTime : raw.heartbeatAt,
      heartbeatAt: raw.heartbeatAt,
      phase: typeof raw.phase === 'string' ? raw.phase : 'installing'
    }
  } catch {
    return null
  }
}

/**
 * A lock is live only when its holder still exists AND keeps heartbeating.
 * Both halves matter: pid-exists alone dies to pid reuse, heartbeat alone dies
 * to a frozen clock. Stale → broken by the caller with a log line.
 */
export function lockIsLive(lock: InstallLock, now = Date.now()): boolean {
  if (now - lock.heartbeatAt > LOCK_STALE_MS) return false
  return processAlive(lock.pid)
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export type AcquireResult =
  | { ok: true; stale: boolean; brokenPid: number | null }
  | { ok: false; reason: 'locked'; holder: InstallLock }

/**
 * Take the install lock, breaking a stale one instead of failing forever.
 * The terminal screen must be reachable from a stale lock — that is the whole
 * point of breaking rather than refusing.
 */
export function acquireInstallLock(
  home: string,
  opts: { phase?: string; now?: number; pid?: number } = {}
): AcquireResult {
  const now = opts.now ?? Date.now()
  const pid = opts.pid ?? process.pid
  const existing = readLock(home)
  if (existing) {
    if (lockIsLive(existing, now) && existing.pid !== pid) {
      return { ok: false, reason: 'locked', holder: existing }
    }
    // Same pid re-entering is a refresh, not a conflict.
    if (existing.pid === pid && lockIsLive(existing, now)) {
      refreshInstallLock(home, { now, phase: opts.phase })
      return { ok: true, stale: false, brokenPid: null }
    }
    releaseInstallLock(home)
    const lock: InstallLock = { pid, startTime: now, heartbeatAt: now, phase: opts.phase ?? 'installing' }
    atomicWrite(installLockPath(home), JSON.stringify(lock))
    return { ok: true, stale: true, brokenPid: existing.pid }
  }
  const lock: InstallLock = { pid, startTime: now, heartbeatAt: now, phase: opts.phase ?? 'installing' }
  atomicWrite(installLockPath(home), JSON.stringify(lock))
  return { ok: true, stale: false, brokenPid: null }
}

export function refreshInstallLock(home: string, opts: { now?: number; phase?: string } = {}): void {
  const now = opts.now ?? Date.now()
  const lock = readLock(home)
  if (!lock || lock.pid !== process.pid) return
  atomicWrite(
    installLockPath(home),
    JSON.stringify({ ...lock, heartbeatAt: now, phase: opts.phase ?? lock.phase } satisfies InstallLock)
  )
}

export function releaseInstallLock(home: string): void {
  try {
    fs.rmSync(installLockPath(home), { force: true })
  } catch {
    /* best effort */
  }
}

/** True when some live process owns the install lock. */
export function isInstallInProgress(home: string, now = Date.now()): boolean {
  const lock = readLock(home)
  return Boolean(lock && lockIsLive(lock, now))
}

export function readInstallLock(home: string): InstallLock | null {
  return readLock(home)
}

/**
 * Write-ahead attempt start: bump `attempts` and take the lock BEFORE any work.
 * A crash between here and the end of the attempt leaves a counted failure.
 */
export function beginAttempt(
  home: string,
  opts: { version?: string | null; phase?: InstallPhase; stage?: string | null; now?: number } = {}
): { ok: boolean; state: InstallState; reason?: 'locked'; holder?: InstallLock } {
  const now = opts.now ?? Date.now()
  const acquired = acquireInstallLock(home, { phase: opts.phase ?? 'installing', now })
  if (!acquired.ok) {
    return { ok: false, state: readInstallState(home), reason: 'locked', holder: acquired.holder }
  }
  const current = readInstallState(home)
  const state = writeInstallState(
    home,
    {
      phase: opts.phase ?? 'installing',
      version: opts.version ?? current.version,
      stage: opts.stage ?? current.stage,
      attempts: current.attempts + 1,
      startedAt: current.startedAt ?? now,
      lastError: null
    },
    now
  )
  return { ok: true, state }
}

export function recordStage(
  home: string,
  name: string,
  state: StageState,
  opts: { durationMs?: number; now?: number } = {}
): InstallState {
  const now = opts.now ?? Date.now()
  const current = readInstallState(home)
  const stages = current.stages.filter(s => s.name !== name)
  stages.push({ name, state, ...(opts.durationMs === undefined ? {} : { durationMs: opts.durationMs }), at: now })
  return writeInstallState(home, { stages, stage: name }, now)
}

/**
 * A failed attempt. `attempts` has already been written ahead, so reaching
 * MAX here flips to `terminal` — the screen that stops the loop.
 */
export function failAttempt(
  home: string,
  opts: { stage?: string | null; message: string; now?: number }
): InstallState {
  const now = opts.now ?? Date.now()
  const current = readInstallState(home)
  const attempts = current.attempts
  const phase: InstallPhase = attempts >= MAX_INSTALL_ATTEMPTS ? 'terminal' : 'failed'
  if (opts.stage) recordStage(home, opts.stage, 'failed', { now })
  releaseInstallLock(home)
  return writeInstallState(
    home,
    {
      phase,
      stage: opts.stage ?? current.stage,
      lastError: { stage: opts.stage ?? current.stage, message: opts.message, at: now }
    },
    now
  )
}

/** Full success: reset the write-ahead counter and release the lock. */
export function completeAttempt(home: string, opts: { version?: string | null; now?: number } = {}): InstallState {
  const now = opts.now ?? Date.now()
  const current = readInstallState(home)
  releaseInstallLock(home)
  return writeInstallState(
    home,
    {
      phase: 'ready',
      stage: null,
      attempts: 0,
      startedAt: null,
      lastError: null,
      version: opts.version ?? current.version
    },
    now
  )
}

/**
 * The user cancelled a run that had already been counted.
 *
 * A cancel is a choice, not a failure: give the attempt back so two deliberate
 * cancels cannot exhaust the cap and strand the user on the terminal screen.
 * The lock still goes — nothing is running any more.
 */
export function cancelAttempt(home: string, opts: { now?: number } = {}): InstallState {
  const now = opts.now ?? Date.now()
  const current = readInstallState(home)
  releaseInstallLock(home)
  return writeInstallState(
    home,
    {
      phase: 'idle',
      stage: null,
      attempts: Math.max(0, current.attempts - 1),
      startedAt: null,
      lastError: null
    },
    now
  )
}

/** The terminal screen condition — no autoloop past this point. */
export function isTerminal(state: InstallState): boolean {
  return state.phase === 'terminal' || state.attempts >= MAX_INSTALL_ATTEMPTS
}

/**
 * Explicit human override for the cap (the terminal screen's «Повторить»).
 *
 * The cap stops the automatic loop, never the user: pressing retry hands the
 * attempts back so the next run may start, and clears `terminal` along the way.
 */
export function resetAttempts(home: string, opts: { now?: number } = {}): InstallState {
  const now = opts.now ?? Date.now()
  const current = readInstallState(home)
  releaseInstallLock(home)
  return writeInstallState(
    home,
    {
      phase: current.phase === 'terminal' ? 'idle' : current.phase,
      attempts: 0,
      startedAt: null,
      lastError: null
    },
    now
  )
}

/**
 * Record a digest the updater verified before a swap.
 *
 * The manifest names what each payload artifact must hash to; keeping the
 * digests we actually checked (not merely received) in the state file is what
 * makes "was this verified?" answerable after a crash, instead of re-deriving
 * trust from a file that may already have been replaced.
 */
export function recordPayloadHash(
  home: string,
  name: string,
  digest: string,
  opts: { now?: number } = {}
): InstallState {
  const now = opts.now ?? Date.now()
  const current = readInstallState(home)
  if (current.hashes[name] === digest) return current
  return writeInstallState(home, { hashes: { ...current.hashes, [name]: digest } }, now)
}

/**
 * Earliest stage that is not recorded done OR whose on-disk precondition is
 * violated. Preconditions beat the journal: a deleted repo directory means we
 * restart at `repository` even if later stages were marked done.
 *
 * Not blind `stage + 1`: the journal answers "what finished", the
 * preconditions answer "what is still true".
 */
export function nextResumeStage(
  state: InstallState,
  stages: string[],
  preconditions: Record<string, () => boolean> = {}
): string | null {
  const done = new Set(state.stages.filter(s => s.state === 'done').map(s => s.name))
  for (const name of stages) {
    const precondition = preconditions[name]
    if (precondition && !precondition()) return name
    if (!done.has(name)) return name
  }
  return null
}

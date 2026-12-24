/**
 * Transactional runtime replacement.
 *
 * The old flow deleted `hermes-agent` and re-cloned it, so an interruption at
 * any point left the home with either no runtime or half of one -- and the next
 * launch read that as "broken" and started over. The replacement below is a
 * three-file dance where every interruption lands in a state the next launch
 * can resolve:
 *
 *   staging-<ver>  <- unpacked, verified payload (never in the target path)
 *   hermes-agent   <- the live runtime
 *   .old-<ts>      <- the previous runtime, renamed away, deleted last
 *
 * crash points and what `recoverSwap` does about them:
 *   during unpack        staging is junk, live runtime untouched -> drop staging
 *   after old->.old      live path is EMPTY, .old and staging exist
 *                        -> finish the swap (staging is the verified new one)
 *                        -> or, if staging is gone, roll .old back
 *   after staging->live  new runtime is live, .old remains -> delete .old
 *
 * User data is never inside `hermes-agent` (config.yaml, state.db, atlas/,
 * memories/, profiles/ and skills/ all live in the home root), so renaming the
 * tree cannot take it: verified by scanning a live install, 0 user files there.
 */

import fs from 'node:fs'
import path from 'node:path'

export type SwapOutcome =
  | { ok: true; action: 'installed' | 'recovered-rollback' | 'recovered-finished' | 'nothing-to-do'; runtimeDir: string }
  | { ok: false; reason: string }

const STAGING_PREFIX = 'staging-'
const OLD_PREFIX = '.old-'

function exists(target: string): boolean {
  try {
    return fs.existsSync(target)
  } catch {
    return false
  }
}

export function stagingDir(home: string, version: string): string {
  return path.join(home, `${STAGING_PREFIX}${version}`)
}

export function runtimeDir(home: string): string {
  return path.join(home, 'hermes-agent')
}

/**
 * Is this directory a runtime we can hand to the backend?
 *
 * Presence checks only -- a tree can be complete and still be the wrong
 * version, which is the caller's business, not this one's.
 */
export function isRuntimeUsable(dir: string): boolean {
  return (
    exists(path.join(dir, 'hermes_cli', 'main.py')) &&
    exists(path.join(dir, 'plugins', 'model-providers', 'savant', 'plugin.yaml'))
  )
}

/** Timestamped sibling used as the rename target for the outgoing runtime. */
function oldDirFor(home: string, now: number): string {
  return path.join(home, `${OLD_PREFIX}${now}`)
}

function removeTree(target: string): void {
  fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })
}

/**
 * Resolve whatever a previous run left behind, before any new work starts.
 *
 * Never guesses: a missing live runtime is only repaired when the staging tree
 * is complete enough to become one, and only rolled back when `.old` still is.
 */
export function recoverSwap(home: string): SwapOutcome {
  const live = runtimeDir(home)
  const staging = stagingDirs(home)
  const olds = oldDirs(home)

  if (isRuntimeUsable(live)) {
    // The normal case: clean up after a run that died before its last step.
    for (const dir of olds) removeTree(dir)
    for (const dir of staging) removeTree(dir)
    return { ok: true, action: olds.length || staging.length ? 'recovered-finished' : 'nothing-to-do', runtimeDir: live }
  }

  // Live runtime is missing or unusable: prefer the verified staging tree.
  const usableStaging = staging.find(isRuntimeUsable)
  if (usableStaging) {
    if (exists(live)) removeTree(live)
    fs.renameSync(usableStaging, live)
    for (const dir of olds) removeTree(dir)
    for (const dir of staging) if (dir !== usableStaging) removeTree(dir)
    return { ok: true, action: 'recovered-finished', runtimeDir: live }
  }

  // No usable staging: the previous runtime must come back.
  const usableOld = olds.find(isRuntimeUsable)
  if (usableOld) {
    if (exists(live)) removeTree(live)
    fs.renameSync(usableOld, live)
    for (const dir of olds) if (dir !== usableOld) removeTree(dir)
    for (const dir of staging) removeTree(dir)
    return { ok: true, action: 'recovered-rollback', runtimeDir: live }
  }

  // Nothing usable, but also nothing that was ever here: a fresh home. The
  // first-run bootstrap owns that case, so this is a no-op -- reporting a
  // failure would make every brand-new install look like a lost runtime.
  if (!exists(live) && staging.length === 0 && olds.length === 0) {
    return { ok: true, action: 'nothing-to-do', runtimeDir: live }
  }

  for (const dir of staging) removeTree(dir)
  for (const dir of olds) removeTree(dir)
  return { ok: false, reason: 'no usable runtime, staging or previous copy found' }
}

function stagingDirs(home: string): string[] {
  return siblings(home, STAGING_PREFIX)
}

function oldDirs(home: string): string[] {
  return siblings(home, OLD_PREFIX)
}

function siblings(home: string, prefix: string): string[] {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(home, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter(entry => entry.isDirectory() && entry.name.startsWith(prefix))
    .map(entry => path.join(home, entry.name))
    .sort()
}

/**
 * Swap `staging` in as the live runtime, keeping the old one until the end.
 *
 * The old tree is renamed, never deleted first: a crash between the two renames
 * leaves `.old-<ts>` for `recoverSwap` to restore, which is the whole point of
 * the dance.
 */
export function swapRuntime(opts: { home: string; staging: string; now?: number }): SwapOutcome {
  const { home, staging } = opts
  const now = opts.now ?? Date.now()

  if (!isRuntimeUsable(staging)) {
    return { ok: false, reason: `staging tree is not a runtime: ${staging}` }
  }

  const live = runtimeDir(home)
  const outgoing = oldDirFor(home, now)

  try {
    if (exists(live)) fs.renameSync(live, outgoing)
    fs.renameSync(staging, live)
    if (exists(outgoing)) removeTree(outgoing)
  } catch (error) {
    // The rename failed half-way: leave both trees for recoverSwap, which runs
    // before the next attempt and knows how to finish or undo this.
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }

  if (!isRuntimeUsable(live)) return { ok: false, reason: 'swap landed but the runtime is not usable' }
  return { ok: true, action: 'installed', runtimeDir: live }
}

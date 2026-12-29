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
 * Deletion is never by prefix alone. A journal written before the first rename
 * records the exact paths this run created, and only those are ever removed --
 * ported from hermes_cli/update_cmd_zip.py, which proved on the zip self-update
 * path that a sibling wearing the same prefix may be the user's own file. The
 * same module is where the dirty guard and the single-owner rule come from.
 *
 * User data is never inside `hermes-agent` (config.yaml, state.db, atlas/,
 * memories/, profiles/ and skills/ all live in the home root), so renaming the
 * tree cannot take it: verified by scanning a live install, 0 user files there.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export type SwapOutcome =
  | { ok: true; action: 'installed' | 'recovered-rollback' | 'recovered-finished' | 'nothing-to-do'; runtimeDir: string }
  | { ok: false; reason: string }

const STAGING_PREFIX = 'staging-'
const OLD_PREFIX = '.old-'
const JOURNAL_NAME = '.runtime-swap-journal.json'
const JOURNAL_SCHEMA = 1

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

// ─── Journal ────────────────────────────────────────────────────────────────

export type SwapPhase = 'begun' | 'renamed-out' | 'promoted' | 'preserved' | 'done'

/**
 * What this swap created, rewritten before every step.
 *
 * The journal is the only authority on which siblings may be deleted: a path it
 * does not name is not this swap's to remove, whatever prefix it wears.
 */
export interface SwapJournal {
  schemaVersion: number
  live: string
  staging: string
  /** Set once the live tree has been renamed aside; null until then. */
  outgoing: string | null
  phase: SwapPhase
  at: number
}

export function journalPath(home: string): string {
  return path.join(home, JOURNAL_NAME)
}

export function readSwapJournal(home: string): SwapJournal | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(journalPath(home), 'utf8')) as Partial<SwapJournal>
    if (parsed.schemaVersion !== JOURNAL_SCHEMA) return null
    if (typeof parsed.live !== 'string' || typeof parsed.staging !== 'string') return null
    if (typeof parsed.phase !== 'string') return null
    return {
      schemaVersion: JOURNAL_SCHEMA,
      live: parsed.live,
      staging: parsed.staging,
      outgoing: typeof parsed.outgoing === 'string' ? parsed.outgoing : null,
      phase: parsed.phase as SwapPhase,
      at: typeof parsed.at === 'number' ? parsed.at : 0
    }
  } catch {
    // An unreadable journal vouches for nothing: deleting on a guess is how a
    // user's lookalike directory gets removed, so absence means "no authority".
    return null
  }
}

function writeSwapJournal(home: string, journal: SwapJournal): void {
  const target = journalPath(home)
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(journal, null, 2), 'utf8')
  fs.renameSync(tmp, target)
}

function clearSwapJournal(home: string): void {
  try {
    fs.rmSync(journalPath(home), { force: true })
  } catch {
    /* best effort: a leftover journal is re-read harmlessly on the next run */
  }
}

function advanceJournal(home: string, patch: Partial<SwapJournal>): void {
  const current = readSwapJournal(home)
  if (!current) return
  writeSwapJournal(home, { ...current, ...patch, at: Date.now() })
}

// ─── Dirty guard ────────────────────────────────────────────────────────────

export type GitRunner = (args: string[], cwd: string) => string

const runGit: GitRunner = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 })

/**
 * Paths a checkout carries that are not committed: tracked edits, untracked
 * files, renames. Returns null when the directory is not a checkout at all --
 * an install from runtime.zip has no `.git`, and that is not "dirty".
 *
 * This is update_cmd_zip's dirty-tree guard: overwriting a working tree
 * destroys work the payload cannot bring back, so the swap refuses instead. A
 * checkout whose status cannot be read counts as dirty -- refusing to overwrite
 * it is the safe direction.
 */
const RUNTIME_METADATA_NAMES = new Set([
  '.runtime-stamp.json',
  '.hermes-bootstrap-complete',
  'install-stamp.json'
])

export function dirtyCheckoutPaths(dir: string, git: GitRunner = runGit): string[] | null {
  if (!exists(path.join(dir, '.git'))) return null
  try {
    return git(['status', '--porcelain', '--untracked-files=normal'], dir)
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0)
      .filter(line => {
        const relative = line.slice(3).trim().replace(/\\/g, '/')
        return !RUNTIME_METADATA_NAMES.has(relative)
      })
  } catch {
    return ['<unreadable git status>']
  }
}

// ─── Swap ───────────────────────────────────────────────────────────────────

export interface SwapDeps {
  /** Injected so the dirty guard is testable without building a real repo. */
  isDirty?: (dir: string) => string[] | null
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
 * With a journal it settles exactly the paths that swap recorded, according to
 * the phase it died in. Without one it only repairs -- promoting a complete
 * staging tree or restoring the previous runtime -- and deletes nothing,
 * because nothing can be proven to be this code's to delete.
 */
export function recoverSwap(home: string): SwapOutcome {
  const journal = readSwapJournal(home)
  if (journal) return settleFromJournal(home, journal)

  const live = runtimeDir(home)
  const staging = siblings(home, STAGING_PREFIX)
  const olds = siblings(home, OLD_PREFIX)

  if (isRuntimeUsable(live)) {
    // Nothing to repair. Leftovers stay: without a journal a directory named
    // `.old-*` may be the user's own backup, and removing it would be exactly
    // the guess the provenance rule exists to prevent.
    return { ok: true, action: 'nothing-to-do', runtimeDir: live }
  }

  // Live runtime is missing or unusable: prefer the verified staging tree.
  const usableStaging = staging.find(isRuntimeUsable)
  if (usableStaging) {
    if (exists(live)) removeTree(live)
    fs.renameSync(usableStaging, live)
    return { ok: true, action: 'recovered-finished', runtimeDir: live }
  }

  // No usable staging: the previous runtime must come back.
  const usableOld = olds.find(isRuntimeUsable)
  if (usableOld) {
    if (exists(live)) removeTree(live)
    fs.renameSync(usableOld, live)
    return { ok: true, action: 'recovered-rollback', runtimeDir: live }
  }

  // Nothing usable, but also nothing that was ever here: a fresh home. The
  // first-run bootstrap owns that case, so this is a no-op -- reporting a
  // failure would make every brand-new install look like a lost runtime.
  if (!exists(live) && staging.length === 0 && olds.length === 0) {
    return { ok: true, action: 'nothing-to-do', runtimeDir: live }
  }

  return { ok: false, reason: 'no usable runtime, staging or previous copy found' }
}

/** Finish or undo a swap the journal proves was ours. */
function settleFromJournal(home: string, journal: SwapJournal): SwapOutcome {
  const { live, staging, outgoing } = journal

  // Deletion requires provenance: only a path this journal recorded may go.
  const dropIfOurs = (target: string | null): void => {
    if (!target) return
    if (target !== journal.live && target !== journal.staging && target !== journal.outgoing) return
    if (exists(target)) removeTree(target)
  }

  switch (journal.phase) {
    case 'done':
      // Every rename landed; only the backup and any staging leftover remain.
      dropIfOurs(outgoing)
      dropIfOurs(staging)
      clearSwapJournal(home)
      return {
        ok: true,
        action: isRuntimeUsable(live) ? 'recovered-finished' : 'recovered-rollback',
        runtimeDir: live
      }

    case 'preserved':
    case 'promoted':
      // The new runtime is live; the old one is a backup that has served its
      // purpose, and staging was consumed by the promotion.
      dropIfOurs(outgoing)
      dropIfOurs(staging)
      clearSwapJournal(home)
      return { ok: true, action: 'recovered-finished', runtimeDir: live }

    case 'renamed-out': {
      // The live path was renamed aside and staging was never promoted: put the
      // previous runtime back rather than trusting an unpack that may be
      // incomplete.
      if (exists(live)) removeTree(live)
      if (outgoing && exists(outgoing)) {
        fs.renameSync(outgoing, live)
      } else if (exists(staging) && isRuntimeUsable(staging)) {
        fs.renameSync(staging, live)
      } else {
        clearSwapJournal(home)
        return { ok: false, reason: 'swap died after renaming the runtime aside and left nothing usable' }
      }
      if (exists(staging)) removeTree(staging)
      clearSwapJournal(home)
      return { ok: true, action: 'recovered-rollback', runtimeDir: live }
    }

    case 'begun':
    default:
      // Nothing live moved: staging is junk, the live tree is untouched.
      dropIfOurs(staging)
      clearSwapJournal(home)
      return { ok: true, action: isRuntimeUsable(live) ? 'nothing-to-do' : 'recovered-rollback', runtimeDir: live }
  }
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
 * Files the shipped payload never contains but a live checkout may carry.
 *
 * Kept in step with hermes_cli/update_cmd_zip.py's _ZIP_PRESERVED_TOP_LEVEL:
 * that module owns `hermes update` on a Windows box with broken git and already
 * decided these are not the payload's to discard. This list exists so a
 * runtime.zip swap does not silently regress it -- .env is the one that bites,
 * because the backend reads it as the project env (hermes_cli/main.py) and a
 * user who set it by hand would lose it to a rename.
 */
const PRESERVED_TOP_LEVEL = ['.env'] as const

/**
 * Copy the previous runtime's preserved files into the freshly promoted tree.
 *
 * Runs after staging has become `hermes-agent` and BEFORE `.old-<ts>` is
 * removed, so the source still exists. Best effort by design: a file we cannot
 * copy must not fail a swap that already succeeded -- the old tree stays
 * readable until the caller deletes it.
 */
function carryPreservedFiles(from: string, to: string): string[] {
  const carried: string[] = []
  for (const name of PRESERVED_TOP_LEVEL) {
    const source = path.join(from, name)
    if (!exists(source)) continue
    try {
      fs.cpSync(source, path.join(to, name), { recursive: true, force: true })
      carried.push(name)
    } catch (error) {
      console.error(
        `[hermes] could not carry ${name} into the new runtime: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return carried
}

/**
 * Swap `staging` in as the live runtime, keeping the old one until the end.
 *
 * The old tree is renamed, never deleted first: a crash between the two renames
 * leaves `.old-<ts>` for `recoverSwap` to restore, which is the whole point of
 * the dance.
 *
 * Refuses -- rather than half-renaming -- when the staging tree is not a
 * runtime, when the live tree carries local modifications (dirty guard), or
 * when the caller does not hold the install lock (owner lock). It requires the
 * backend to be stopped first: on Windows a rename over a tree a process has
 * open files in fails with EPERM/EBUSY, and the gateway executes code out of
 * `hermes-agent/hermes_cli/main.py`. The caller owns that teardown --
 * main.ts already has teardownPrimaryBackendAndWait.
 */
export function swapRuntime(
  opts: { home: string; staging: string; now?: number; deps?: SwapDeps },
  owner: { held: boolean; reason?: string } = { held: true }
): SwapOutcome {
  const { home, staging } = opts
  const now = opts.now ?? Date.now()

  if (!isRuntimeUsable(staging)) {
    return { ok: false, reason: `staging tree is not a runtime: ${staging}` }
  }

  if (!owner.held) {
    return { ok: false, reason: owner.reason ?? 'another install owns this home' }
  }

  const live = runtimeDir(home)
  const dirty = (opts.deps?.isDirty ?? dirtyCheckoutPaths)(live) ?? []
  if (dirty.length > 0) {
    // Overwriting a working tree would destroy work the payload cannot restore.
    return {
      ok: false,
      reason: `refusing to replace a checkout with local changes: ${dirty.slice(0, 5).join(', ')}${
        dirty.length > 5 ? ` (+${dirty.length - 5} more)` : ''
      }`
    }
  }

  const outgoing = oldDirFor(home, now)

  // Journal first: every path this run is about to touch is on disk before the
  // first rename, so a crash at any point leaves recovery something to prove.
  writeSwapJournal(home, {
    schemaVersion: JOURNAL_SCHEMA,
    live,
    staging,
    outgoing: null,
    phase: 'begun',
    at: now
  })

  try {
    if (exists(live)) {
      fs.renameSync(live, outgoing)
      advanceJournal(home, { outgoing, phase: 'renamed-out' })
    }
    fs.renameSync(staging, live)
    advanceJournal(home, { phase: 'promoted' })

    const carried = exists(outgoing) ? carryPreservedFiles(outgoing, live) : []
    if (carried.length > 0) {
      console.log(`[hermes] carried from the previous runtime: ${carried.join(', ')}`)
    }
    advanceJournal(home, { phase: 'preserved' })

    if (exists(outgoing)) removeTree(outgoing)
    advanceJournal(home, { phase: 'done' })
  } catch (error) {
    // The rename failed half-way: the journal and both trees stay for
    // recoverSwap, which runs before the next attempt and knows how to finish
    // or undo exactly what this run created.
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }

  clearSwapJournal(home)

  if (!isRuntimeUsable(live)) return { ok: false, reason: 'swap landed but the runtime is not usable' }
  return { ok: true, action: 'installed', runtimeDir: live }
}

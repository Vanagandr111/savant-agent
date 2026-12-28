/**
 * What an update actually has to download.
 *
 * The feed historically carried one number and one URL, so every release -- even
 * a two-line fix -- re-served the whole 135 MB installer. The manifest now names
 * a `shellVersion` (the Electron runtime the executable wraps) separately from
 * the payload (app.asar, its unpacked directory, the Python runtime), so a
 * client can tell "my shell is still current" from "my shell is obsolete" and
 * fetch only the parts that changed.
 *
 * `shellVersion` is deliberately NOT the app version: the .exe embeds a file
 * version and, until the asar-integrity fuse is off, an asar digest, so its bytes
 * change every build while the Electron runtime underneath usually does not. The
 * shell identity is therefore `electron-<version>` -- what actually has to be
 * re-downloaded when it moves.
 *
 * Backward compatible by construction: a feed without the split fields parses
 * fine and plans as a shell update, which is exactly what 1.0.64-1.0.66 clients
 * do with it today (they read only version/url/notes).
 *
 * Pure: no fs, no network, no Electron -- the plan is testable on its own.
 */

/** A named artifact the manifest points at. */
import { compareVersions } from './updater/savant-feed'

export interface ArtifactRef {
  url: string
  sha256: string
  size?: number
}

export interface UpdateFeedManifest {
  /** Legacy fields -- read by 1.0.64-1.0.66 clients, never renamed. */
  version: string
  url: string
  notes?: string
  /** Electron runtime the published shell wraps, e.g. `electron-44.10.2`. */
  shellVersion?: string
  payloadVersion?: string
  shell?: ArtifactRef
  payload?: {
    appAsar?: ArtifactRef
    appAsarUnpacked?: ArtifactRef
    runtime?: ArtifactRef
  }
}

/** The three payload parts, in the order they are applied. */
export type PayloadPart = 'appAsar' | 'appAsarUnpacked' | 'runtime'

export const PAYLOAD_PARTS: readonly PayloadPart[] = ['appAsar', 'appAsarUnpacked', 'runtime'] as const

/**
 * The `install-state.json` hash key each part records itself under.
 *
 * The manifest spells them as `appAsar`/`appAsarUnpacked`; the integrity module
 * and recordPayloadHash use file-shaped names. One map keeps the plan, the
 * recorder and the startup check reading the same slots instead of each
 * inventing its own.
 */
export const PAYLOAD_HASH_KEYS: Record<PayloadPart, string> = {
  appAsar: 'app.asar',
  appAsarUnpacked: 'app.asar.unpacked',
  runtime: 'runtime'
}

export type UpdatePlan =
  /** Feed is not newer than the running app: no update may be planned or shown. */
  | { mode: 'none'; reason: 'up-to-date' | 'feed-behind'; feedVersion: string }
  /** Shell is stale: only the full installer can replace it. */
  | { mode: 'shell'; reason: 'no-split-in-feed' | 'shell-changed'; feedVersion: string; url: string; sha256?: string }
  /** Shell is current: fetch the payload parts that are not already applied. */
  | {
      mode: 'payload'
      feedVersion: string
      payloadVersion: string
      fetch: { part: PayloadPart; artifact: ArtifactRef }[]
      skip: { part: PayloadPart; sha256: string }[]
    }

/** The Electron runtime this build wraps. */
export function currentShellVersion(electronVersion: string | undefined = process.versions.electron): string {
  return `electron-${electronVersion ?? 'unknown'}`
}

/**
 * Parse a feed body, tolerating anything.
 *
 * Returns null only when the document cannot name a release at all; a valid
 * legacy document (version/url/notes and nothing else) is a perfectly good
 * manifest whose plan is "download the shell".
 */
export function parseUpdateFeed(raw: unknown): UpdateFeedManifest | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>

  const version = typeof value.version === 'string' ? value.version : null
  const url = typeof value.url === 'string' ? value.url : null
  if (!version || !url) return null

  const manifest: UpdateFeedManifest = { version, url }
  if (typeof value.notes === 'string') manifest.notes = value.notes
  if (typeof value.shellVersion === 'string') manifest.shellVersion = value.shellVersion
  if (typeof value.payloadVersion === 'string') manifest.payloadVersion = value.payloadVersion

  const shell = artifact(value.shell)
  if (shell) manifest.shell = shell

  const payload = value.payload
  if (payload && typeof payload === 'object') {
    const parts = payload as Record<string, unknown>
    const parsed: NonNullable<UpdateFeedManifest['payload']> = {}
    const appAsar = artifact(parts.appAsar)
    const appAsarUnpacked = artifact(parts.appAsarUnpacked)
    const runtime = artifact(parts.runtime)
    if (appAsar) parsed.appAsar = appAsar
    if (appAsarUnpacked) parsed.appAsarUnpacked = appAsarUnpacked
    if (runtime) parsed.runtime = runtime
    if (Object.keys(parsed).length > 0) manifest.payload = parsed
  }

  return manifest
}

function artifact(raw: unknown): ArtifactRef | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const url = typeof value.url === 'string' ? value.url : null
  const sha256 = typeof value.sha256 === 'string' ? value.sha256 : null
  // An artifact without a digest cannot be verified, and an unverifiable
  // payload is not something to swap in: treat it as absent so the plan falls
  // back to the shell rather than trusting bytes nobody checked.
  if (!url || !sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) return null
  const ref: ArtifactRef = { url, sha256: sha256.toLowerCase() }
  if (typeof value.size === 'number' && Number.isFinite(value.size)) ref.size = value.size
  return ref
}

/**
 * Decide what this client must download.
 *
 * `applied` is the digest map from install-state.json: the digest of each
 * payload artifact this install last verified and applied. A part whose digest
 * already equals the feed's is left alone -- that is what stops a minor release
 * from re-fetching a 24 MB unpacked tree it already has.
 */
export function planUpdate(opts: {
  feed: UpdateFeedManifest
  shellVersion: string
  applied?: Record<string, string>
  /** Running app version. When given, equal/older feed never plans any work. */
  currentVersion?: string
}): UpdatePlan {
  const { feed, shellVersion, currentVersion } = opts
  const applied = opts.applied ?? {}

  // Absolute invariant at the top level: no repair/reinstall of the current
  // version is an "update", and an older feed is never a downgrade. Bootstrap
  // and reconcile own missing runtimes; they must not turn into download prompts.
  if (currentVersion !== undefined) {
    const cmp = compareVersions(feed.version, currentVersion)
    if (cmp <= 0) {
      return { mode: 'none', reason: cmp === 0 ? 'up-to-date' : 'feed-behind', feedVersion: feed.version }
    }
  }

  // No split in the feed (a 1.0.64-1.0.66 era document) or an unknown shell:
  // only the installer can change the shell, so that is what gets offered.
  if (!feed.shellVersion || !feed.payloadVersion || !feed.payload || !feed.shell) {
    return { mode: 'shell', reason: 'no-split-in-feed', feedVersion: feed.version, url: feed.url, ...(feed.shell?.sha256 ? { sha256: feed.shell.sha256 } : {}) }
  }

  if (feed.shellVersion !== shellVersion) {
    return { mode: 'shell', reason: 'shell-changed', feedVersion: feed.version, url: feed.url, sha256: feed.shell.sha256 }
  }

  const fetch: { part: PayloadPart; artifact: ArtifactRef }[] = []
  const skip: { part: PayloadPart; sha256: string }[] = []

  for (const part of PAYLOAD_PARTS) {
    const artifactRef = feed.payload[part]
    if (!artifactRef) continue
    // The recorded digest is what this install applied last time; equality
    // means the tree on disk already IS this artifact.
    const key = PAYLOAD_HASH_KEYS[part]
    if (applied[key] && applied[key].toLowerCase() === artifactRef.sha256) {
      skip.push({ part, sha256: artifactRef.sha256 })
    } else {
      fetch.push({ part, artifact: artifactRef })
    }
  }

  // Nothing to do: every part is already applied. The caller treats this as
  // "feed claims an update but there is no work", which is not a shell update.
  if (fetch.length === 0 && skip.length > 0) {
    return {
      mode: 'payload',
      feedVersion: feed.version,
      payloadVersion: feed.payloadVersion,
      fetch: [],
      skip
    }
  }

  return {
    mode: 'payload',
    feedVersion: feed.version,
    payloadVersion: feed.payloadVersion,
    fetch,
    skip
  }
}

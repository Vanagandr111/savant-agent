/**
 * Feed-side version math for the Savant update feed.
 *
 * Kept out of `main.ts` so the decision can be unit-tested without booting
 * Electron: the whole "which version do we offer" question is pure string
 * arithmetic, and the one bug it exists to prevent — offering an OLDER feed
 * version because the packaged bundle happened to be skewed — is exactly the
 * kind of regression a test catches and a manual check does not.
 *
 * Semver, not "numeric segments zipped together":
 *   - a prerelease is OLDER than its release (`1.0.66-dev.1 < 1.0.66`),
 *   - build metadata is ignored (`1.0.66+abc == 1.0.66`),
 *   - prerelease identifiers compare per semver (numeric ids numerically).
 *
 * The old comparator treated `1.0.66-dev.1` as NEWER than `1.0.66`, which let
 * a dev feed offer itself as an update to a release install — one half of the
 * "installer offers to update to the very version it is installing" bug.
 */

export type SavantAvailabilityReason = 'newer' | 'rollback' | 'skew-reinstall' | 'up-to-date' | 'feed-behind'

type ParsedVersion = {
  numbers: number[]
  /** Prerelease identifiers without the leading `-`; empty when this is a release. */
  prerelease: string[]
}

const PARSE_CACHE = new Map<string, ParsedVersion>()

function parseVersion(raw: string): ParsedVersion {
  const cached = PARSE_CACHE.get(raw)
  if (cached) return cached

  // Strip a leading v/V and any build metadata (+…), then split the prerelease off.
  let text = raw.trim()
  if (text.startsWith('v') || text.startsWith('V')) text = text.slice(1)
  const plus = text.indexOf('+')
  if (plus >= 0) text = text.slice(0, plus)
  const dash = text.indexOf('-')
  const release = dash >= 0 ? text.slice(0, dash) : text
  const prerelease = dash >= 0 ? text.slice(dash + 1).split('.') : []

  const numbers = release.split('.').map(segment => {
    const value = Number.parseInt(segment, 10)
    return Number.isFinite(value) ? value : 0
  })

  const parsed: ParsedVersion = { numbers, prerelease }
  PARSE_CACHE.set(raw, parsed)
  return parsed
}

/** True when the version carries a prerelease component (`-dev`, `-rc.1`). */
export function isPrerelease(raw: string): boolean {
  return parseVersion(raw).prerelease.length > 0
}

function comparePrerelease(a: string[], b: string[]): number {
  // A release outranks any of its prereleases.
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1

  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (left === undefined) return -1 // the shorter set sorts first
    if (right === undefined) return 1

    const leftNumeric = /^\d+$/.test(left)
    const rightNumeric = /^\d+$/.test(right)

    if (leftNumeric && rightNumeric) {
      const delta = Number(left) - Number(right)
      if (delta !== 0) return delta > 0 ? 1 : -1
      continue
    }
    // Numeric identifiers always rank below alphanumeric ones.
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

/** Semver ordering: numeric segments first, then prerelease rules. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)

  const length = Math.max(pa.numbers.length, pb.numbers.length)
  for (let i = 0; i < length; i += 1) {
    const delta = (pa.numbers[i] ?? 0) - (pb.numbers[i] ?? 0)
    if (delta !== 0) return delta > 0 ? 1 : -1
  }

  return comparePrerelease(pa.prerelease, pb.prerelease)
}

/** max(a, b) by semver — the `max(installed, target)` half of the offer rule. */
export function maxVersion(a: string, b: string): string {
  return compareVersions(a, b) >= 0 ? a : b
}

/**
 * Whether this install should be offered what the feed names.
 *
 * - newer feed version → offer it.
 * - the offer must be STRICTLY newer than `max(current, target)`: a feed that
 *   merely matches what we already run — or what we are in the middle of
 *   installing — is not an update.
 * - same version while the packaged bundle is provably behind its checkout →
 *   offer a reinstall ONLY on an explicit `manual` request, because the same
 *   automatic branch put an "update available" dialog on top of an install of
 *   that very version (the reported loop).
 * - an OLDER feed version is never offered, skewed or not: `|| skewed` used to
 *   make any feed version "available", so a stale feed offered 57 to a user on
 *   60. Skew argues for reinstalling the current version, not downgrading.
 *   The one exception is an explicit channel switch: a dev build moved to the
 *   stable channel gets the stable feed's release offered as a rollback.
 */
export function savantUpdateAvailability(args: {
  feedVersion: string
  current: string
  skewed: boolean
  /** The version stamped into the running install — participates in max(installed, target). */
  target?: string
  /** The user explicitly asked to repair/reinstall. Only then may skew offer. */
  manual?: boolean
  /** The user chose the stable channel on a dev build: an older feed release is the rollback target. */
  rollback?: boolean
}): { available: boolean; reason: SavantAvailabilityReason } {
  const baseline = args.target ? maxVersion(args.current, args.target) : args.current
  const cmp = compareVersions(args.feedVersion, baseline)

  if (cmp > 0) return { available: true, reason: 'newer' }

  if (cmp === 0) {
    const manualSkew = args.manual === true && args.skewed === true
    return manualSkew
      ? { available: true, reason: 'skew-reinstall' }
      : { available: false, reason: 'up-to-date' }
  }

  if (args.rollback) return { available: true, reason: 'rollback' }

  return { available: false, reason: 'feed-behind' }
}

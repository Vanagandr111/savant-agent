/**
 * Feed-side version math for the Savant update feed.
 *
 * Kept out of `main.ts` so the decision can be unit-tested without booting
 * Electron: the whole "which version do we offer" question is pure string
 * arithmetic, and the one bug it exists to prevent — offering an OLDER feed
 * version because the packaged bundle happened to be skewed — is exactly the
 * kind of regression a test catches and a manual check does not.
 */

export type SavantAvailabilityReason = 'newer' | 'rollback' | 'skew-reinstall' | 'up-to-date' | 'feed-behind'

/** Numeric segment order, not string order: 1.0.9 < 1.0.61. Missing segments count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const pb = b.split('.').map(part => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const delta = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (delta !== 0) return delta > 0 ? 1 : -1
  }
  return 0
}

/**
 * Whether this install should be offered what the feed names.
 *
 * - newer feed version → offer it.
 * - same version while the packaged bundle is provably behind its checkout →
 *   offer a reinstall, because only an installer carrying the matching stamp
 *   clears the "app build out of date" banner.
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
  /** The user chose the stable channel on a dev build: an older feed release is the rollback target. */
  rollback?: boolean
}): { available: boolean; reason: SavantAvailabilityReason } {
  const cmp = compareVersions(args.feedVersion, args.current)

  if (cmp > 0) return { available: true, reason: 'newer' }

  if (cmp === 0) {
    return args.skewed
      ? { available: true, reason: 'skew-reinstall' }
      : { available: false, reason: 'up-to-date' }
  }

  if (args.rollback) return { available: true, reason: 'rollback' }

  return { available: false, reason: 'feed-behind' }
}

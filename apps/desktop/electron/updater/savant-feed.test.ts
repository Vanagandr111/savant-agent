import { describe, expect, it } from 'vitest'

import { compareVersions, savantUpdateAvailability } from './savant-feed'

describe('compareVersions', () => {
  it('orders numeric segments, not strings', () => {
    expect(compareVersions('1.0.61', '1.0.9')).toBe(1)
    expect(compareVersions('1.0.9', '1.0.61')).toBe(-1)
    expect(compareVersions('1.0.61', '1.0.61')).toBe(0)
  })

  it('treats a missing segment as zero', () => {
    expect(compareVersions('1.0.61', '1.0')).toBe(1)
    expect(compareVersions('1.0', '1.0.0')).toBe(0)
  })
})

describe('savantUpdateAvailability', () => {
  it('offers a strictly newer feed version', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.61', current: '1.0.60', skewed: false })).toEqual({
      available: true,
      reason: 'newer'
    })
  })

  // Skew on the SAME version is no longer an automatic offer: that branch is
  // what put an "update available" dialog on top of an install of that very
  // version. It survives only as an explicit repair/reinstall request.
  it('does not auto-reinstall the same version when the packaged bundle is skewed', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.60', skewed: true })).toEqual({
      available: false,
      reason: 'up-to-date'
    })
  })

  it('never offers the same version for reinstall, even manually or skewed', () => {
    for (const manual of [true, false]) {
      expect(
        savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.60', skewed: true, manual })
      ).toEqual({ available: false, reason: 'up-to-date' })
    }
  })

  it('reports up-to-date when the feed matches and nothing is skewed', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.60', skewed: false })).toEqual({
      available: false,
      reason: 'up-to-date'
    })
  })

  // The downgrade guard: `|| skewed` used to make an OLDER feed version
  // "available", so a stale or cached feed offered57 to a user on 60.
  it('never offers an older feed version, even while skewed', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.57', current: '1.0.60', skewed: true })).toEqual({
      available: false,
      reason: 'feed-behind'
    })
  })

  it('reports feed-behind when the feed is older and nothing is skewed', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.57', current: '1.0.60', skewed: false })).toEqual({
      available: false,
      reason: 'feed-behind'
    })
  })

  // Switching channels never turns an older feed into an update offer.
  it('never offers an older feed release as a rollback', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.61', skewed: false, rollback: true })
    ).toEqual({ available: false, reason: 'feed-behind' })
  })

  it('keeps the downgrade guard for a newer build without the rollback switch', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.61', skewed: false, rollback: false })
    ).toEqual({ available: false, reason: 'feed-behind' })
  })
})

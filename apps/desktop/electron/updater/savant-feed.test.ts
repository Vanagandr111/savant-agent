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

  it('reinstalls the same version only when the user explicitly asks', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.60', skewed: true, manual: true })
    ).toEqual({ available: true, reason: 'skew-reinstall' })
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

  // Switching a dev build to the stable channel: the stable feed's release is
  // older than the running build and installing it is the rollback the switch asked for.
  it('offers an older feed release as a rollback when the user switched a dev build to stable', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.61', skewed: false, rollback: true })
    ).toEqual({ available: true, reason: 'rollback' })
  })

  it('keeps the downgrade guard for a newer build without the rollback switch', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.60', current: '1.0.61', skewed: false, rollback: false })
    ).toEqual({ available: false, reason: 'feed-behind' })
  })
})

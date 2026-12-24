import { describe, expect, test } from 'vitest'

import { compareVersions, isPrerelease, savantUpdateAvailability } from './savant-feed'

describe('compareVersions — honest semver, not numeric-segment zip', () => {
  test('numeric order beats string order', () => {
    expect(compareVersions('1.0.9', '1.0.61')).toBeLessThan(0)
    expect(compareVersions('1.0.61', '1.0.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0.66', '1.0.66')).toBe(0)
  })

  test('a prerelease is OLDER than its release (1.0.66-dev.1 < 1.0.66)', () => {
    expect(compareVersions('1.0.66-dev.1', '1.0.66')).toBeLessThan(0)
    expect(compareVersions('1.0.66-dev', '1.0.66')).toBeLessThan(0)
    expect(compareVersions('1.0.66-alpha', '1.0.66-beta')).toBeLessThan(0)
  })

  test('a release is NEWER than any of its prereleases', () => {
    expect(compareVersions('1.0.66', '1.0.66-dev.9')).toBeGreaterThan(0)
    expect(compareVersions('1.0.67', '1.0.66-rc.2')).toBeGreaterThan(0)
  })

  test('build metadata is ignored (1.0.66+abc == 1.0.66)', () => {
    expect(compareVersions('1.0.66+abc123', '1.0.66')).toBe(0)
    expect(compareVersions('1.0.66', '1.0.66+deadbeef')).toBe(0)
  })

  test('missing segments count as zero, non-numeric junk as zero', () => {
    expect(compareVersions('1.0', '1.0.0')).toBe(0)
    expect(compareVersions('1.0.66', '1.0.66.0')).toBe(0)
    expect(compareVersions('1.0.x', '1.0.0')).toBe(0)
  })

  test('prerelease identifier ordering: numeric ids compare numerically', () => {
    expect(compareVersions('1.0.66-dev.2', '1.0.66-dev.10')).toBeLessThan(0)
    expect(compareVersions('1.0.66-dev.10', '1.0.66-dev.2')).toBeGreaterThan(0)
  })

  test('isPrerelease classifies the common shapes', () => {
    expect(isPrerelease('1.0.66-dev.1')).toBe(true)
    expect(isPrerelease('1.0.66-rc.1')).toBe(true)
    expect(isPrerelease('1.0.66')).toBe(false)
    expect(isPrerelease('1.0.66+build')).toBe(false)
  })
})

describe('savantUpdateAvailability — remote > max(installed, target)', () => {
  test('equal versions never offer an update', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.66', current: '1.0.66', skewed: false })).toEqual({
      available: false,
      reason: 'up-to-date'
    })
    // Even a skewed bundle on the SAME version is not an auto-update offer.
    expect(savantUpdateAvailability({ feedVersion: '1.0.66', current: '1.0.66', skewed: true })).toEqual({
      available: false,
      reason: 'up-to-date'
    })
  })

  test('a prerelease feed is not newer than the installed release', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.66-dev.1', current: '1.0.66', skewed: false })).toEqual({
      available: false,
      reason: 'feed-behind'
    })
  })

  test('only a strictly newer release is offered', () => {
    expect(savantUpdateAvailability({ feedVersion: '1.0.67', current: '1.0.66', skewed: false })).toEqual({
      available: true,
      reason: 'newer'
    })
    expect(savantUpdateAvailability({ feedVersion: '1.0.66', current: '1.0.67', skewed: false })).toEqual({
      available: false,
      reason: 'feed-behind'
    })
  })

  test('the target (installStamp) version participates in max(installed, target)', () => {
    // Feed sits between the installed build and the stamp we are installing:
    // still not newer than the target → no offer.
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.66', current: '1.0.65', target: '1.0.66', skewed: false })
    ).toEqual({ available: false, reason: 'up-to-date' })
    // Feed beyond the target → offer.
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.67', current: '1.0.65', target: '1.0.66', skewed: false })
    ).toEqual({ available: true, reason: 'newer' })
  })

  test('skew-reinstall is opt-in: only a manual request may set it', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.66', current: '1.0.66', skewed: true, manual: true })
    ).toEqual({ available: true, reason: 'skew-reinstall' })
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.66', current: '1.0.66', skewed: true, manual: false })
    ).toEqual({ available: false, reason: 'up-to-date' })
  })

  test('an explicit channel switch keeps offering a rollback', () => {
    expect(
      savantUpdateAvailability({ feedVersion: '1.0.65', current: '1.0.67', skewed: false, rollback: true })
    ).toEqual({ available: true, reason: 'rollback' })
    // Without the explicit switch an older feed is never offered.
    expect(savantUpdateAvailability({ feedVersion: '1.0.65', current: '1.0.67', skewed: false })).toEqual({
      available: false,
      reason: 'feed-behind'
    })
  })
})

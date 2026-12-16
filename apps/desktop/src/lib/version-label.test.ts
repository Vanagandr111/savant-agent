import { describe, expect, it } from 'vitest'

import { devBuildSuffix, sameVersionLine, shortVersion, shortVersionLabel } from './version-label'

describe('shortVersion', () => {
  it('keeps the distance past the release and drops the commit', (): void => {
    expect(shortVersion('0.21.5+1913.gf83a9e9')).toBe('0.21.5+1913')
    expect(shortVersion('v0.21.5+1913.gf83a9e9.dirty')).toBe('0.21.5+1913')
    expect(shortVersion('0.21.5+1913')).toBe('0.21.5+1913')
    expect(shortVersion('0.21.5')).toBe('0.21.5')
  })
})

describe('sameVersionLine', () => {
  it('recognises build and channel metadata for the same release', (): void => {
    expect(sameVersionLine('0.22.0', '0.22.0+19.gabcdef12')).toBe(true)
    expect(sameVersionLine('0.22.0 (stable #4, abcdef12)', '0.22.0+19.gabcdef12')).toBe(true)
    expect(sameVersionLine('v0.22.0', '0.22.0')).toBe(true)
  })

  it('tells different releases and missing values apart', (): void => {
    expect(sameVersionLine('0.22.0', '0.25.0')).toBe(false)
    expect(sameVersionLine(undefined, '0.22.0')).toBe(false)
    expect(sameVersionLine('0.22.0', '')).toBe(false)
  })
})

describe('devBuildSuffix', () => {
  it('names a dev-branch build and leaves every release branch alone', (): void => {
    expect(devBuildSuffix('dev')).toBe(' Dev')
    expect(devBuildSuffix('savant-release')).toBe('')
    expect(devBuildSuffix('main')).toBe('')
    expect(devBuildSuffix(null)).toBe('')
    expect(devBuildSuffix(undefined)).toBe('')
  })

  it('counts a dev channel-build stamp that carries no branch', (): void => {
    expect(devBuildSuffix(null, 'dev')).toBe(' Dev')
    expect(devBuildSuffix(undefined, 'dev')).toBe(' Dev')
    expect(devBuildSuffix('', 'dev')).toBe(' Dev')
    expect(devBuildSuffix(null, 'stable')).toBe('')
    expect(devBuildSuffix(null, null)).toBe('')
  })
})

describe('shortVersionLabel', () => {
  it('appends to the short version without changing what it strips', (): void => {
    expect(shortVersionLabel('v1.0.62+3.gabcdef12', 'dev')).toBe('1.0.62+3 Dev')
    expect(shortVersionLabel('1.0.62+3.gabcdef12.dirty', 'dev')).toBe('1.0.62+3 Dev')
    expect(shortVersionLabel('v1.0.62+3.gabcdef12', 'savant-release')).toBe('1.0.62+3')
  })
})

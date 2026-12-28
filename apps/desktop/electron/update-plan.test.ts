/**
 * Planning an update: shell vs payload, and which payload parts are already on
 * disk.
 *
 * The regression this protects against is the one the split exists for: a
 * two-line release re-serving 135 MB. The plan is where "my shell is current"
 * and "I already applied that digest" turn into a shorter download list.
 */

import { describe, expect, test } from 'vitest'

import { currentShellVersion, parseUpdateFeed, planUpdate } from './update-plan'

const SHELL = 'electron-44.10.2'
const ASAR_SHA = 'a'.repeat(64)
const UNPACKED_SHA = 'b'.repeat(64)
const RUNTIME_SHA = 'c'.repeat(64)
const EXE_SHA = 'd'.repeat(64)

function splitFeed() {
  return {
    version: '1.0.67',
    url: 'https://example.test/Savant-1.0.67-win-x64.exe',
    notes: 'Savant 1.0.67',
    shellVersion: SHELL,
    payloadVersion: '1.0.67',
    shell: { url: 'https://example.test/Savant-1.0.67-win-x64.exe', sha256: EXE_SHA, size: 135_201_420 },
    payload: {
      appAsar: { url: 'https://example.test/app.asar', sha256: ASAR_SHA, size: 189_188 },
      appAsarUnpacked: { url: 'https://example.test/app-asar-unpacked-1.0.67.zip', sha256: UNPACKED_SHA, size: 25_423_062 },
      runtime: { url: 'https://example.test/runtime-1.0.67.zip', sha256: RUNTIME_SHA, size: 45_764_574 }
    }
  }
}

describe('parseUpdateFeed', () => {
  test('a legacy feed parses and keeps its three fields', () => {
    const manifest = parseUpdateFeed({
      version: '1.0.66',
      url: 'https://example.test/Savant-1.0.66-win-x64.exe',
      notes: 'Savant 1.0.66'
    })

    expect(manifest).not.toBeNull()
    expect(manifest).toMatchObject({ version: '1.0.66', url: 'https://example.test/Savant-1.0.66-win-x64.exe' })
    expect(manifest?.shellVersion).toBeUndefined()
    expect(manifest?.payload).toBeUndefined()
  })

  test('a document without a version or url is not a feed', () => {
    expect(parseUpdateFeed({ notes: 'x' })).toBeNull()
    expect(parseUpdateFeed({ version: '1.0.67' })).toBeNull()
    expect(parseUpdateFeed(null)).toBeNull()
    expect(parseUpdateFeed('nope')).toBeNull()
  })

  test('an artifact without a usable digest is dropped, not trusted', () => {
    const manifest = parseUpdateFeed({
      ...splitFeed(),
      payload: {
        appAsar: { url: 'https://example.test/app.asar', sha256: 'not-a-digest' },
        runtime: { url: 'https://example.test/runtime.zip', sha256: RUNTIME_SHA }
      }
    })

    expect(manifest?.payload?.appAsar).toBeUndefined()
    expect(manifest?.payload?.runtime?.sha256).toBe(RUNTIME_SHA)
  })

  test('a sha256 is normalised to lowercase', () => {
    const manifest = parseUpdateFeed({
      ...splitFeed(),
      payload: { appAsar: { url: 'x', sha256: 'A'.repeat(64) } }
    })
    expect(manifest?.payload?.appAsar?.sha256).toBe('a'.repeat(64))
  })
})

describe('planUpdate — nothing is planned for equal or older feeds', () => {
  test('equal version with broken/empty runtime state plans nothing', () => {
    const plan = planUpdate({
      feed: parseUpdateFeed(splitFeed())!,
      shellVersion: SHELL,
      applied: {},
      currentVersion: '1.0.67'
    })
    expect(plan).toEqual({ mode: 'none', reason: 'up-to-date', feedVersion: '1.0.67' })
  })

  test('older version is never a downgrade plan', () => {
    const feed = parseUpdateFeed({ ...splitFeed(), version: '1.0.66' })!
    const plan = planUpdate({ feed, shellVersion: SHELL, currentVersion: '1.0.67' })
    expect(plan).toEqual({ mode: 'none', reason: 'feed-behind', feedVersion: '1.0.66' })
  })

  test('strictly newer version still gets a payload plan after backend.ready', () => {
    const plan = planUpdate({
      feed: parseUpdateFeed(splitFeed())!,
      shellVersion: SHELL,
      applied: {},
      currentVersion: '1.0.66'
    })
    expect(plan.mode).toBe('payload')
  })
})

describe('planUpdate — when the shell must be replaced', () => {
  test('a legacy feed plans as a shell update', () => {
    const feed = parseUpdateFeed({ version: '1.0.67', url: 'https://example.test/x.exe' })!
    const plan = planUpdate({ feed, shellVersion: SHELL })

    expect(plan.mode).toBe('shell')
    if (plan.mode !== 'shell') throw new Error('unreachable')
    expect(plan.reason).toBe('no-split-in-feed')
    expect(plan.url).toBe('https://example.test/x.exe')
    // No digest in a legacy feed: nothing to verify against, and that is fine
    // because such a feed never offered one.
    expect(plan.sha256).toBeUndefined()
  })

  test('a different Electron runtime means the full installer', () => {
    const plan = planUpdate({ feed: parseUpdateFeed(splitFeed())!, shellVersion: 'electron-43.0.0' })

    expect(plan.mode).toBe('shell')
    if (plan.mode !== 'shell') throw new Error('unreachable')
    expect(plan.reason).toBe('shell-changed')
    expect(plan.sha256).toBe(EXE_SHA)
  })

  test('a feed with a shell but no payload parts still plans as shell', () => {
    const feed = parseUpdateFeed({ ...splitFeed(), payload: undefined })!
    const plan = planUpdate({ feed, shellVersion: SHELL })
    expect(plan.mode).toBe('shell')
    if (plan.mode !== 'shell') throw new Error('unreachable')
    expect(plan.reason).toBe('no-split-in-feed')
  })
})

describe('planUpdate — payload-only when the shell is current', () => {
  test('nothing applied yet: fetch all three parts, never the .exe', () => {
    const plan = planUpdate({ feed: parseUpdateFeed(splitFeed())!, shellVersion: SHELL })

    expect(plan.mode).toBe('payload')
    if (plan.mode !== 'payload') throw new Error('unreachable')
    expect(plan.fetch.map(entry => entry.part)).toEqual(['appAsar', 'appAsarUnpacked', 'runtime'])
    expect(plan.skip).toEqual([])
    // The plan never mentions the installer: that is the whole point.
    expect(JSON.stringify(plan)).not.toContain('Savant-1.0.67-win-x64.exe')
  })

  test('an already-applied unpacked digest is skipped, the rest fetched', () => {
    const plan = planUpdate({
      feed: parseUpdateFeed(splitFeed())!,
      shellVersion: SHELL,
      applied: { 'app.asar.unpacked': UNPACKED_SHA }
    })

    expect(plan.mode).toBe('payload')
    if (plan.mode !== 'payload') throw new Error('unreachable')
    expect(plan.fetch.map(entry => entry.part)).toEqual(['appAsar', 'runtime'])
    expect(plan.skip.map(entry => entry.part)).toEqual(['appAsarUnpacked'])
  })

  test('digest comparison is case-insensitive', () => {
    const plan = planUpdate({
      feed: parseUpdateFeed(splitFeed())!,
      shellVersion: SHELL,
      applied: { 'app.asar.unpacked': UNPACKED_SHA.toUpperCase() }
    })

    if (plan.mode !== 'payload') throw new Error('unreachable')
    expect(plan.skip.map(entry => entry.part)).toEqual(['appAsarUnpacked'])
  })

  test('every part applied leaves nothing to fetch', () => {
    const plan = planUpdate({
      feed: parseUpdateFeed(splitFeed())!,
      shellVersion: SHELL,
      applied: { 'app.asar': ASAR_SHA, 'app.asar.unpacked': UNPACKED_SHA, runtime: RUNTIME_SHA }
    })

    expect(plan.mode).toBe('payload')
    if (plan.mode !== 'payload') throw new Error('unreachable')
    expect(plan.fetch).toEqual([])
    expect(plan.skip).toHaveLength(3)
  })

  test('a stale recorded digest for one part does not suppress the others', () => {
    // Last release's digests: only the part that actually changed is fetched.
    const plan = planUpdate({
      feed: parseUpdateFeed(splitFeed())!,
      shellVersion: SHELL,
      applied: {
        'app.asar': 'e'.repeat(64),
        'app.asar.unpacked': UNPACKED_SHA,
        runtime: 'f'.repeat(64)
      }
    })

    if (plan.mode !== 'payload') throw new Error('unreachable')
    expect(plan.fetch.map(entry => entry.part)).toEqual(['appAsar', 'runtime'])
    expect(plan.skip.map(entry => entry.part)).toEqual(['appAsarUnpacked'])
  })
})

describe('currentShellVersion', () => {
  test('is the Electron runtime, not the app version', () => {
    expect(currentShellVersion('44.10.2')).toBe('electron-44.10.2')
  })

  test('an unknown runtime is still a stable identity', () => {
    expect(currentShellVersion(undefined)).toBe('electron-unknown')
  })
})

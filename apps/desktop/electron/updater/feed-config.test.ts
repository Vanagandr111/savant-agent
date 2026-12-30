import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it } from 'vitest'

import {
  readSavedUpdateChannel,
  readUpdatesFeedBaseFromConfig,
  resolveFeedBaseUrl,
  updateFeedForChannel,
  writeConfigFileWithFallback,
  writeSavedUpdateChannel
} from './feed-config'

it('reads only the updates feed across equivalent YAML representations', (): void => {
  const home: string = mkdtempSync(join(tmpdir(), 'hermes-feed-config-'))
  const config: string = join(home, 'config.yaml')
  const expected: string = 'https://mirror.example/updates'

  const documents: string[] = [
    `updates:\n  desktop_feed_base_url: ${expected} # mirror\n`,
    `updates: {desktop_feed_base_url: '${expected}'}\n`,
    `other:\n  desktop_feed_base_url: https://other.example\nupdates:\n  desktop_feed_base_url: "${expected}"\n`,
    `updates:\n  desktop_feed_base_url: >-\n    ${expected}\n`,
    `\uFEFFupdates:\n  desktop_feed_base_url: ${expected}\n`
  ]

  try {
    for (const document of documents) {
      writeFileSync(config, document)
      expect(readUpdatesFeedBaseFromConfig(config)).toBe(expected)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('leaves fallback selection available for missing, invalid or non-string config', (): void => {
  const home: string = mkdtempSync(join(tmpdir(), 'hermes-feed-config-'))
  const config: string = join(home, 'config.yaml')

  const documents: string[] = [
    '',
    'updates: [',
    'null',
    'updates: null',
    'updates: []',
    'other: {desktop_feed_base_url: https://other.example}',
    'updates: {desktop_feed_base_url: false}',
    'updates: {desktop_feed_base_url: 123}',
    'updates: {desktop_feed_base_url: [https://mirror.example]}'
  ]

  try {
    expect(readUpdatesFeedBaseFromConfig(config)).toBe('')

    for (const document of documents) {
      writeFileSync(config, document)
      expect(readUpdatesFeedBaseFromConfig(config)).toBe('')
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('holds a configured feed base to the update-origin rule and refuses the rest', (): void => {
  expect(resolveFeedBaseUrl('')).toBe('')
  expect(resolveFeedBaseUrl('  ')).toBe('')
  expect(resolveFeedBaseUrl('https://mirror.example/updates')).toBe('https://mirror.example/updates')
  expect(resolveFeedBaseUrl('http://127.0.0.1:8443/feed')).toBe('http://127.0.0.1:8443/feed')

  for (const bad of [
    'http://evil.example/feed',
    'https://user:pw@mirror.example/feed',
    'https://mirror.example/../feed'
  ]) {
    expect((): string => resolveFeedBaseUrl(bad)).toThrow()
  }
})

it('reads the About selector channel from update.installs, not from the sibling updates block', (): void => {
  const home: string = mkdtempSync(join(tmpdir(), 'hermes-feed-config-'))
  const config: string = join(home, 'config.yaml')

  const documents: [string, 'stable' | 'main'][] = [
    // The real nesting: update.installs.<sha16>.channel, indent 6 under a top-level update:.
    ['update:\n  installs:\n    ca2e6a6c2fbd12ee:\n      path: C:\\home\\hermes-agent\n      channel: stable\n', 'stable'],
    ['update:\n  installs:\n    ca2e6a6c2fbd12ee:\n      path: C:\\home\\hermes-agent\n      channel: main\n', 'main'],
    // The `updates:` feed block is a DIFFERENT key: reading it must not opt anyone into dev.
    ['updates:\n  desktop_feed_base_url: https://mirror.example/updates\n', 'stable'],
    ['updates:\n  desktop_feed_base_url: https://mirror.example/updates\nupdate:\n  installs:\n    abc:\n      channel: stable\n', 'stable'],
    // One 'main' entry opts in even when another checkout stays stable.
    ['update:\n  installs:\n    aaa:\n      channel: stable\n    bbb:\n      channel: main\n', 'main'],
    // Only 'main' opts in: any other channel value is the stable default.
    ['update:\n  installs:\n    aaa:\n      channel: canary\n', 'stable'],
    ['update:\n  installs:\n    aaa:\n      channel: 123\n', 'stable'],
    // Malformed shapes must never resolve to dev.
    ['', 'stable'],
    ['update: null\n', 'stable'],
    ['update:\n  installs: []\n', 'stable'],
    ['update:\n  installs: {a: main}\n', 'stable'],
    ['update:\n  installs:\n    aaa: main\n', 'stable'],
    ['update:\n  installs:\n    - channel: main\n', 'stable'],
    ['update: [\n', 'stable']
  ]

  try {
    for (const [document, expected] of documents) {
      writeFileSync(config, document)
      expect(readSavedUpdateChannel(config)).toBe(expected)
    }

    // An absent config file is the fresh-install case: stable, never dev.
    rmSync(config, { force: true })
    expect(readSavedUpdateChannel(config)).toBe('stable')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('falls back to in-place write when Windows keeps config.yaml open and rename fails EPERM', (): void => {
  const home: string = mkdtempSync(join(tmpdir(), 'hermes-feed-eperm-'))
  const config: string = join(home, 'config.yaml')
  const temp = `${config}.tmp`
  try {
    writeConfigFileWithFallback(config, 'first\n', {
      writeFileSync: ((p: string, data: string) => writeFileSync(p, data)) as typeof writeFileSync,
      renameSync: ((_from: string, to: string) => {
        writeFileSync(to, 'first\n')
      }) as typeof renameSync
    })
    expect(readFileSync(config, 'utf8')).toBe('first\n')

    let directWritten = false
    writeConfigFileWithFallback(config, 'fallback-content\n', {
      writeFileSync: ((p: string, data: string) => {
        if (p === config) directWritten = true
        writeFileSync(p, data)
      }) as typeof writeFileSync,
      rmSync: rmSync,
      renameSync: (() => {
        const err = new Error('EPERM: operation not permitted, rename') as NodeJS.ErrnoException
        err.code = 'EPERM'
        throw err
      }) as typeof renameSync
    })
    expect(directWritten).toBe(true)
    expect(readFileSync(config, 'utf8')).toBe('fallback-content\n')
    expect(temp).not.toBe('')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('persists stable ↔ dev per install and selects the matching feed URL', (): void => {
  const home: string = mkdtempSync(join(tmpdir(), 'hermes-feed-channel-'))
  const config: string = join(home, 'config.yaml')
  const stable = 'https://savant.subagent.bond/updates/latest.json'
  const dev = 'https://savant.subagent.bond/updates/dev/latest.json'

  try {
    writeFileSync(config, 'model: keep-me\nupdate:\n  installs:\n    other:\n      channel: stable\n')
    writeSavedUpdateChannel(config, 'install-a', 'main', 'C:\\home\\hermes-agent')
    expect(readSavedUpdateChannel(config, 'install-a')).toBe('main')
    expect(readSavedUpdateChannel(config, 'other')).toBe('stable')
    expect(updateFeedForChannel(readSavedUpdateChannel(config, 'install-a'), stable, dev)).toBe(dev)

    writeSavedUpdateChannel(config, 'install-a', 'stable', 'C:\\home\\hermes-agent')
    expect(readSavedUpdateChannel(config, 'install-a')).toBe('stable')
    expect(updateFeedForChannel(readSavedUpdateChannel(config, 'install-a'), stable, dev)).toBe(stable)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

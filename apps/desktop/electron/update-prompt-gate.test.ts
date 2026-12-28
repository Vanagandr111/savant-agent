import { describe, expect, test } from 'vitest'

import { planUpdate, parseUpdateFeed } from './update-plan'
import {
  cancelBootstrapForUpdate,
  createUpdatePromptGate,
  isNewerVersion,
  mayCheckForUpdate,
  mayShowUpdateOffer,
  probePreBootstrapUpdate,
  type FeedFetch
} from './update-prompt-gate'
import { savantUpdateAvailability } from './updater/savant-feed'

const readyGate = () => {
  const gate = createUpdatePromptGate()
  gate.setBackendReady(true)
  return gate
}

describe('update prompt gate (global setup/bootstrap/install/boot exclusion)', () => {
  test('all background triggers are silent during setup and bootstrap', () => {
    const gate = createUpdatePromptGate()
    // Before backend.ready nothing may even check the feed.
    expect(gate.isUpdateUiBlocked()).toBe(true)
    expect(mayCheckForUpdate(gate)).toBe(false)
    expect(gate.shouldPrompt()).toBe(false)

    gate.setBackendReady(true)
    expect(mayCheckForUpdate(gate)).toBe(true)

    gate.beginSetup() // reconcile / «Настройка Savant»
    expect(gate.isUpdateUiBlocked()).toBe(true)
    expect(mayCheckForUpdate(gate)).toBe(false)
    expect(gate.shouldPrompt()).toBe(false)
    gate.endSetup()

    gate.beginBootstrap() // install.ps1 owns the screen
    expect(gate.isUpdateUiBlocked()).toBe(true)
    expect(mayCheckForUpdate(gate)).toBe(false)
    expect(gate.shouldPrompt()).toBe(false)
    gate.endBootstrap()

    gate.beginInstall() // download/apply or install lock
    expect(gate.isUpdateUiBlocked()).toBe(true)
    expect(mayCheckForUpdate(gate)).toBe(false)
    expect(gate.shouldPrompt()).toBe(false)
    gate.endInstall()

    gate.setBackendReady(false)
    expect(mayCheckForUpdate(gate)).toBe(false)
    gate.setBackendReady(true)
    expect(mayCheckForUpdate(gate)).toBe(true)
  })

  test('pre-bootstrap probe is allowed before setup starts, not while setup is active', () => {
    const gate = createUpdatePromptGate()
    expect(gate.shouldOfferPreBootstrap()).toBe(true)
    gate.beginSetup()
    expect(gate.shouldOfferPreBootstrap()).toBe(false)
    gate.endSetup()
    gate.beginBootstrap()
    expect(gate.shouldOfferPreBootstrap()).toBe(false)
    gate.endBootstrap()
    expect(gate.shouldOfferPreBootstrap()).toBe(true)
  })

  test('one prompt per session: an «Отложить» closes the gate for the launch', () => {
    const gate = readyGate()
    expect(gate.shouldPrompt()).toBe(true)
    gate.notePromptShown()
    expect(gate.wasPromptShown()).toBe(true)
    expect(gate.shouldPrompt()).toBe(false)

    // A bootstrap starting and finishing later must not reopen the question.
    gate.beginBootstrap()
    gate.endBootstrap()
    expect(gate.shouldPrompt()).toBe(false)
  })

  test('in-flight check that resolves AFTER the bootstrap began must not prompt', () => {
    // The exact race from the field: savantCheckUpdate() starts while idle,
    // the bootstrap begins during the await, the response arrives afterwards.
    const gate = readyGate()
    expect(mayCheckForUpdate(gate)).toBe(true)

    let resolveFetch: (value: { ok: boolean; json(): Promise<unknown> }) => void
    const pending = new Promise<{ ok: boolean; json(): Promise<unknown> }>(resolve => {
      resolveFetch = resolve
    })
    const fetchImpl: FeedFetch = () => pending as never

    const check = probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.63',
      fetchImpl
    })

    // Check started while idle…
    expect(gate.shouldPrompt()).toBe(true)
    // …bootstrap begins while the feed is in flight…
    gate.beginBootstrap()
    // …and only now does the feed answer "newer version available".
    resolveFetch!({ ok: true, json: async () => ({ version: '1.0.64', url: 'https://example.test/x.exe' }) })

    return check.then(offer => {
      expect(offer).toEqual({ version: '1.0.64', url: 'https://example.test/x.exe', notes: undefined })
      // The offer exists, but the second gate check after the await forbids the dialog.
      expect(mayShowUpdateOffer(gate, { available: true, version: offer?.version }, '1.0.63')).toBe(false)
      expect(gate.shouldPrompt()).toBe(false)
    })
  })

  test('same version with broken/empty runtime never offers the same version', () => {
    const gate = readyGate()
    const verdict = savantUpdateAvailability({
      feedVersion: '1.0.72',
      current: '1.0.72',
      skewed: true,
      manual: true
    })
    expect(verdict).toEqual({ available: false, reason: 'up-to-date' })

    const feed = parseUpdateFeed({
      version: '1.0.72',
      url: 'https://example.test/Savant-1.0.72-win-x64.exe'
    })!
    const plan = planUpdate({ feed, shellVersion: 'electron-44.10.2', applied: {}, currentVersion: '1.0.72' })
    expect(plan).toEqual({ mode: 'none', reason: 'up-to-date', feedVersion: '1.0.72' })

    expect(gate.shouldPrompt()).toBe(true)
    expect(mayShowUpdateOffer(gate, { available: true, version: '1.0.72' }, '1.0.72')).toBe(false)
  })

  test('a genuinely newer version works after backend.ready and gate release', () => {
    const gate = createUpdatePromptGate()
    expect(mayCheckForUpdate(gate)).toBe(false)
    gate.setBackendReady(true)
    expect(mayCheckForUpdate(gate)).toBe(true)
    expect(isNewerVersion('1.0.73', '1.0.72')).toBe(true)
    expect(mayShowUpdateOffer(gate, { available: true, version: '1.0.73' }, '1.0.72')).toBe(true)
    expect(savantUpdateAvailability({ feedVersion: '1.0.73', current: '1.0.72', skewed: false })).toEqual({
      available: true,
      reason: 'newer'
    })
  })
})

describe('probePreBootstrapUpdate', () => {
  const feed = (version: string, url = 'https://example.test/Savant.exe'): FeedFetch =>
    async () => ({ ok: true, json: async () => ({ version, url, notes: 'n' }) })

  test('strictly newer feed version is offered', async () => {
    const offer = await probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.63',
      fetchImpl: feed('1.0.64')
    })
    expect(offer).toEqual({ version: '1.0.64', url: 'https://example.test/Savant.exe', notes: 'n' })
  })

  test('equal and older feed versions are not offered (bootstrap proceeds)', async () => {
    for (const version of ['1.0.63', '1.0.60']) {
      const offer = await probePreBootstrapUpdate({
        feedUrl: 'https://example.test/latest.json',
        current: '1.0.63',
        fetchImpl: feed(version)
      })
      expect(offer).toBeNull()
    }
  })

  test('numeric, not lexicographic version order: 1.0.9 < 1.0.61', async () => {
    const offer = await probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.9',
      fetchImpl: feed('1.0.61')
    })
    expect(offer?.version).toBe('1.0.61')
  })

  test('offline (rejected fetch) is silent: null, no throw', async () => {
    const offer = await probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.63',
      fetchImpl: async () => {
        throw new Error('ENOTFOUND')
      }
    })
    expect(offer).toBeNull()
  })

  test('non-200 and malformed bodies are silent: null', async () => {
    const notFound = await probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.63',
      fetchImpl: async () => ({ ok: false, json: async () => ({}) })
    })
    const broken = await probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.63',
      fetchImpl: async () => ({ ok: true, json: async () => ({}) })
    })
    expect(notFound).toBeNull()
    expect(broken).toBeNull()
  })

  test('a hanging feed is cut off by the timeout and stays silent', async () => {
    const started = Date.now()
    const offer = await probePreBootstrapUpdate({
      feedUrl: 'https://example.test/latest.json',
      current: '1.0.63',
      timeoutMs: 40,
      // Never resolves: models a stalled network.
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
    })
    expect(offer).toBeNull()
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('cancelBootstrapForUpdate (clean cancel before the installer)', () => {
  test('no running bootstrap → nothing to wait for, installer may start', async () => {
    let aborted = false
    const ok = await cancelBootstrapForUpdate({
      abort: () => {
        aborted = true
      },
      settle: null
    })
    expect(ok).toBe(true)
    expect(aborted).toBe(false)
  })

  test('abort is invoked and the caller waits for the real settle', async () => {
    let aborted = false
    let settle!: () => void
    const settlePromise = new Promise<void>(resolve => {
      settle = resolve
    })
    const logs: string[] = []

    const pending = cancelBootstrapForUpdate({
      abort: () => {
        aborted = true
      },
      settle: settlePromise,
      log: line => logs.push(line)
    })

    // The installer must not be considered safe before the bootstrap exited.
    expect(aborted).toBe(true)
    settle()

    await expect(pending).resolves.toBe(true)
    expect(logs.join('\n')).toContain('aborting the active bootstrap')
  })

  test('a bootstrap that never settles blocks the installer (false, no hang)', async () => {
    const ok = await cancelBootstrapForUpdate({
      abort: () => {},
      settle: new Promise<void>(() => {}),
      timeoutMs: 30
    })
    expect(ok).toBe(false)
  })
})

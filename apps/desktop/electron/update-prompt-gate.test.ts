import { describe, expect, test } from 'vitest'

import {
  cancelBootstrapForUpdate,
  createUpdatePromptGate,
  probePreBootstrapUpdate,
  type FeedFetch
} from './update-prompt-gate'

describe('update prompt gate (bootstrap vs auto-updater exclusion)', () => {
  test('no update prompt may appear while a bootstrap is active', () => {
    const gate = createUpdatePromptGate()
    expect(gate.shouldPrompt()).toBe(true)

    gate.beginBootstrap()
    expect(gate.isBootstrapActive()).toBe(true)
    expect(gate.shouldPrompt()).toBe(false)

    gate.endBootstrap()
    expect(gate.isBootstrapActive()).toBe(false)
    expect(gate.shouldPrompt()).toBe(true)
  })

  test('one prompt per session: an «Отложить» closes the gate for the launch', () => {
    const gate = createUpdatePromptGate()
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
    // The caller re-checks shouldPrompt() after every await — model that here.
    const gate = createUpdatePromptGate()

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
      expect(gate.shouldPrompt()).toBe(false)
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

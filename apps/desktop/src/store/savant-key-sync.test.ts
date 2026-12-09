import { beforeEach, expect, it, vi } from 'vitest'

import { syncSavantKey } from './savant-key-sync'

const SERVER_KEY = 'sk-server-abcdef123456'
const CONFIG_KEY = 'sk-config-stale99999'

type Route = { provider: string; model: string; base_url: string; api_key: string }

const route = (api_key: string): Route => ({
  provider: 'custom',
  model: 'pulsar-v0.2',
  base_url: 'https://client.subagent.bond/v1',
  api_key
})

const setAssignment = vi.fn()
const reloadEnv = vi.fn()

vi.mock('./model-assignment', () => ({
  setMainModelAssignment: (...args: unknown[]) => setAssignment(...args)
}))

vi.mock('./gateway', () => ({
  requestGatewayForProfile: (...args: unknown[]) => reloadEnv(...args)
}))

const installBridge = (overrides: {
  ensureKey?: () => Promise<unknown>
  modelRoute?: () => Promise<unknown>
}) => {
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: {
      savantAuth: {
        ensureKey: overrides.ensureKey ?? vi.fn().mockResolvedValue({ ok: true, key: SERVER_KEY }),
        modelRoute: overrides.modelRoute ?? vi.fn().mockResolvedValue(route(CONFIG_KEY))
      },
      api: vi.fn()
    }
  })
}

beforeEach(() => {
  setAssignment.mockReset().mockResolvedValue({ ok: true })
  reloadEnv.mockReset().mockResolvedValue(undefined)
})

it('rewrites the config key when it drifted from the key the account issues', async () => {
  installBridge({})

  const result = await syncSavantKey('startup')

  expect(result).toMatchObject({ ok: true, changed: true })
  expect(setAssignment).toHaveBeenCalledExactlyOnceWith({
    provider: 'custom',
    model: 'pulsar-v0.2',
    base_url: 'https://client.subagent.bond/v1',
    api_key: SERVER_KEY
  })
  expect(reloadEnv).toHaveBeenCalled()
})

it('leaves the config alone when it already carries the account key', async () => {
  installBridge({ modelRoute: async () => route(SERVER_KEY) })

  const result = await syncSavantKey('startup')

  expect(result).toMatchObject({ ok: true, changed: false })
  expect(setAssignment).not.toHaveBeenCalled()
  expect(reloadEnv).not.toHaveBeenCalled()
})

it('never touches the config when the account hands out no key', async () => {
  installBridge({ ensureKey: async () => ({ ok: false, message: 'Сначала войдите в аккаунт.' }) })

  const result = await syncSavantKey('startup')

  expect(result).toMatchObject({ ok: false, changed: false })
  expect(setAssignment).not.toHaveBeenCalled()
})

it('fails soft when the config cannot be read', async () => {
  installBridge({ modelRoute: async () => null })

  const result = await syncSavantKey('startup')

  expect(result).toMatchObject({ ok: false, changed: false })
  expect(setAssignment).not.toHaveBeenCalled()
})

it('fails soft instead of throwing when the rewrite itself fails', async () => {
  installBridge({})
  setAssignment.mockRejectedValue(new Error('gateway refused'))

  const result = await syncSavantKey('error:invalid-key')

  expect(result).toMatchObject({ ok: false, changed: false })
  expect(result.message).toContain('gateway refused')
})

it('only ever rewrites a custom endpoint route, never another provider', async () => {
  installBridge({
    modelRoute: async () => ({ ...route(CONFIG_KEY), provider: 'openrouter', model: 'z-ai/glm-5.3' })
  })

  const result = await syncSavantKey('startup')

  expect(result).toMatchObject({ ok: false, changed: false })
  expect(setAssignment).not.toHaveBeenCalled()
})

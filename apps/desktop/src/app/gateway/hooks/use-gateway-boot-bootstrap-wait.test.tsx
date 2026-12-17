import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  BACKEND_BOOT_CEILING_TIMEOUT_MS,
  BACKEND_BOOT_STALL_TIMEOUT_MS,
  BACKEND_BOOT_WAIT_TIMEOUT_MS
} from '@/lib/with-timeout'
import { $desktopBoot } from '@/store/boot'
import { closeSecondaryGateways } from '@/store/gateway'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection, $gatewayState } from '@/store/session'

import { FakeWebSocket } from '../../../test/fake-gateway-socket'

import { takeGatewaySurvivor } from './gateway-hmr-survivor'
import { useGatewayBoot } from './use-gateway-boot'

vi.mock(import('@/store/notifications'), async importOriginal => ({
  ...(await importOriginal()),
  notifyError: vi.fn()
}))

vi.mock(import('@/store/terminal-backend-warning'), () => ({
  warnIfTerminalBackendUnavailable: vi.fn(async () => false)
}))

const primaryConn = {
  authMode: 'token' as const,
  baseUrl: 'http://127.0.0.1:8642',
  connectionId: 'local',
  mode: 'local' as const,
  profile: 'default',
  token: 't',
  wsUrl: 'ws://127.0.0.1:8642/api/ws?token=t'
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void

  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })

  return { promise, reject, resolve }
}

function fakeDesktop(getConnection: () => Promise<typeof primaryConn>) {
  let bootProgressHandler: ((payload: Record<string, unknown>) => void) | null = null
  const unsubscribe = () => () => undefined

  return {
    getConnection: vi.fn(getConnection),
    getGatewayWsUrl: vi.fn(async (conn?: { wsUrl?: string }) => conn?.wsUrl ?? primaryConn.wsUrl),
    getBootProgress: vi.fn(async () => ({
      error: null,
      fakeMode: false,
      message: '',
      phase: 'init',
      progress: 0,
      retryable: false,
      running: true,
      timestamp: Date.now()
    })),
    onBootProgress: vi.fn(callback => {
      bootProgressHandler = callback

      return () => {
        bootProgressHandler = null
      }
    }),
    emitBootProgress(payload: Record<string, unknown>) {
      bootProgressHandler?.(payload)
    },
    onBackendExit: vi.fn(unsubscribe),
    onConnectionApplied: vi.fn(unsubscribe),
    onPowerResume: vi.fn(unsubscribe),
    revalidateConnection: vi.fn(async () => ({ ok: true, rebuilt: false })),
    onWindowStateChanged: vi.fn(unsubscribe),
    profile: { get: vi.fn(async () => ({ profile: 'default' })) }
  }
}

function Harness() {
  useGatewayBoot({
    beforeConnectionSwitch: () => undefined,
    handleGatewayEvent: () => undefined,
    handleServerRequest: () => false,
    onConnectionReady: () => undefined,
    onGatewayReady: () => undefined,
    refreshSavantConfig: async () => undefined,
    refreshSessions: async () => undefined
  })

  return null
}

function closeSurvivor() {
  try {
    takeGatewaySurvivor()?.gateway.close()
  } catch {
    // ignore
  }
}

async function flushAsync() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0)
  })
}

function bootstrapProgress(phase: string, message: string) {
  return {
    error: null,
    fakeMode: false,
    message,
    phase,
    progress: 30,
    running: true,
    timestamp: Date.now()
  }
}

const originalWebSocket = globalThis.WebSocket

beforeEach(() => {
  closeSurvivor()
  closeSecondaryGateways()
  $activeGatewayProfile.set('default')
  $connection.set(null)
  vi.useFakeTimers()
  FakeWebSocket.mode = 'open'
  FakeWebSocket.instances = []
  FakeWebSocket.pingMode = 'pong'
  ;(globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket
  $gatewayState.set('idle')
  $desktopBoot.set({
    error: null,
    fakeMode: false,
    message: '',
    phase: 'init',
    progress: 0,
    running: true,
    timestamp: Date.now(),
    visible: true
  })
})

afterEach(() => {
  cleanup()
  closeSurvivor()
  closeSecondaryGateways()
  vi.useRealTimers()
  ;(globalThis as { WebSocket: unknown }).WebSocket = originalWebSocket
  delete (window as { hermesDesktop?: unknown }).hermesDesktop
})

it('pauses the boot wait during bootstrap.* phases and connects once the install finishes', async () => {
  const pending = deferred<typeof primaryConn>()
  const desktop = fakeDesktop(() => pending.promise)

  ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

  render(<Harness />)
  await flushAsync()

  // Consume part of the budget before the installer phase starts.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(10_000)
  })

  act(() => {
    desktop.emitBootProgress(bootstrapProgress('bootstrap.repository', 'Загрузка Savant'))
  })

  // Several minutes pass (past BACKEND_BOOT_WAIT_TIMEOUT_MS) with installer progress
  // arriving every 60s: the paused wait must neither use the connect budget nor trip
  // the stall guard.
  for (let i = 0; i < 8; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    act(() => {
      desktop.emitBootProgress(bootstrapProgress('bootstrap.repository', 'Загрузка Savant'))
    })
  }

  expect($desktopBoot.get().error).toBeNull()
  expect($desktopBoot.get().phase).toBe('bootstrap.repository')

  await act(async () => {
    pending.resolve(primaryConn)
    await vi.advanceTimersByTimeAsync(0)
  })

  expect($desktopBoot.get().error).toBeNull()
  expect($connection.get()?.connectionId).toBe(primaryConn.connectionId)
})

it('fails the boot wait with the install stage when bootstrap goes silent for the stall window', async () => {
  const pending = deferred<typeof primaryConn>()
  const desktop = fakeDesktop(() => pending.promise)

  ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

  render(<Harness />)
  await flushAsync()

  act(() => {
    desktop.emitBootProgress(bootstrapProgress('bootstrap.python-deps', 'Зависимости Python'))
  })

  // Keep the stage alive for a while, then go silent for the whole stall window.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(BACKEND_BOOT_STALL_TIMEOUT_MS - 1_000)
  })

  act(() => {
    desktop.emitBootProgress(bootstrapProgress('bootstrap.python-deps', 'Зависимости Python'))
  })

  await act(async () => {
    await vi.advanceTimersByTimeAsync(BACKEND_BOOT_STALL_TIMEOUT_MS - 1)
  })

  expect($desktopBoot.get().error).toBeNull()

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })

  const error = $desktopBoot.get().error ?? ''
  expect(error).toContain('Зависимости Python')
  expect(error).not.toContain("background service didn't answer in time")
})

it('fails after the absolute ceiling even while the installer keeps reporting progress', async () => {
  const pending = deferred<typeof primaryConn>()
  const desktop = fakeDesktop(() => pending.promise)

  ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

  render(<Harness />)
  await flushAsync()

  act(() => {
    desktop.emitBootProgress(bootstrapProgress('bootstrap.repository', 'Загрузка Savant'))
  })

  // Progress every minute, for longer than the 30 min ceiling.
  const steps = Math.ceil(BACKEND_BOOT_CEILING_TIMEOUT_MS / 60_000) + 1

  for (let i = 0; i < steps && !$desktopBoot.get().error; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    if (!$desktopBoot.get().error) {
      act(() => {
        desktop.emitBootProgress(bootstrapProgress('bootstrap.repository', 'Загрузка Savant'))
      })
    }
  }

  const error = $desktopBoot.get().error ?? ''
  expect(error).toContain('Загрузка Savant')
  expect(error).not.toContain('Timed out connecting to Savant backend')
})

it('still times out normally on a cold boot without a bootstrap phase', async () => {
  const pending = deferred<typeof primaryConn>()
  const desktop = fakeDesktop(() => pending.promise)

  ;(window as { hermesDesktop?: unknown }).hermesDesktop = desktop

  render(<Harness />)
  await flushAsync()

  await act(async () => {
    await vi.advanceTimersByTimeAsync(BACKEND_BOOT_WAIT_TIMEOUT_MS - 1)
  })
  expect($desktopBoot.get().error).toBeNull()

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1)
  })
  expect($desktopBoot.get().error).toBe('Timed out connecting to Savant backend')
})

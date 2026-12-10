import { vi } from 'vitest'

import type { SavantApiRequest } from '@/global'

/** Install a fake `window.hermesDesktop.api`, the preload bridge every REST helper sends through. */
export function installRestBridge(answer: (request: SavantApiRequest) => object) {
  const api = vi.fn(async (request: SavantApiRequest) => answer(request))

  Object.defineProperty(window, 'hermesDesktop', { configurable: true, value: { api }, writable: true })

  return api
}

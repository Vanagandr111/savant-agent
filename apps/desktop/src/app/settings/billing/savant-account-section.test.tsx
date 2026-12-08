import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { $shellChoice } from '@/store/shell-variant'

import { SavantAccountSection } from './savant-account-section'

const bridge = vi.hoisted(() => ({
  account: vi.fn(),
  ensureKey: vi.fn(),
  logout: vi.fn()
}))

function installBridge() {
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: { savantAuth: bridge }
  })
}

function renderSection(variant: 'classic' | 'redesign' = 'redesign') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  render(
    <QueryClientProvider client={client}>
      <SavantAccountSection variant={variant} />
    </QueryClientProvider>
  )

  return client
}

beforeEach(() => {
  $shellChoice.set(true)
  bridge.account.mockResolvedValue({ ok: true, user: { email: 'ada@savant.dev', name: 'Ada' } })
  bridge.ensureKey.mockResolvedValue({ hint: 'sk_...1234', ok: true, reused: true, saved: true })
  bridge.logout.mockResolvedValue({ ok: true })
  installBridge()
})

afterEach(() => {
  cleanup()
  $shellChoice.set(null)
  vi.clearAllMocks()
})

describe('SavantAccountSection', () => {
  it('shows the signed-in account with both account actions', async () => {
    renderSection()

    expect(await screen.findByText('ada@savant.dev')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Выйти' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Синхронизировать ключ' })).toBeTruthy()
  })

  it('re-syncs the key through the account bridge and refreshes billing', async () => {
    const client = renderSection('classic')
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    fireEvent.click(await screen.findByRole('button', { name: 'Синхронизировать ключ' }))

    await waitFor(() => expect(bridge.ensureKey).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Ключ синхронизирован.')).toBeTruthy()
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['billing', 'state'] }))
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['billing', 'subscription'] })
    // The issued key is a secret: the panel shows it once, the UI must never print it.
    expect(screen.queryByText(/sk_\.\.\.1234/)).toBeNull()
  })

  it('surfaces a failed key sync without clearing the account', async () => {
    bridge.ensureKey.mockResolvedValue({ message: 'Нет связи с сервером.', ok: false })

    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'Синхронизировать ключ' }))

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Нет связи с сервером.')
    expect(screen.getByText('ada@savant.dev')).toBeTruthy()
  })

  it('asks for confirmation before signing out and then drops the stored account', async () => {
    const client = renderSection()
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }))

    expect(bridge.logout).not.toHaveBeenCalled()
    expect(screen.getByText('Выйти из аккаунта?')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Да, выйти' }))

    await waitFor(() => expect(bridge.logout).toHaveBeenCalledWith({ forget: true }))
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['billing', 'state'] }))
    // Signed out → the account block disappears instead of showing a session that no longer exists.
    await waitFor(() => expect(screen.queryByText('ada@savant.dev')).toBeNull())
  })

  it('keeps the account when the sign-out is cancelled', async () => {
    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }))
    fireEvent.click(screen.getByRole('button', { name: 'Отмена' }))

    expect(bridge.logout).not.toHaveBeenCalled()
    expect(screen.getByText('ada@savant.dev')).toBeTruthy()
  })

  it('reports a failed sign-out instead of pretending the account is gone', async () => {
    bridge.logout.mockResolvedValue({ ok: false })

    renderSection()

    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }))
    fireEvent.click(screen.getByRole('button', { name: 'Да, выйти' }))

    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Не удалось выйти из аккаунта.')
    expect(screen.getByText('ada@savant.dev')).toBeTruthy()
  })
})

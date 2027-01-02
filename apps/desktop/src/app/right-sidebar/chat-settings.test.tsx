import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  setSessionAtlasEnabled: vi.fn(),
  setSessionCustomPrompt: vi.fn(),
}))
const notify = vi.hoisted(() => ({ notifyError: vi.fn() }))
vi.mock('@/api/sessions', () => api)
vi.mock('@/store/notifications', () => notify)

vi.mock('@/app/chat/session-view', async () => {
  const { atom } = await import('nanostores')
  const stored = atom<string | null>('s1')
  const runtime = atom<string | null>(null)
  return { useSessionView: () => ({ $storedId: stored, $runtimeId: runtime }) }
})

import { ChatSettingsPane } from './chat-settings'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('toggles atlas false then true on consecutive clicks with visible switch state', async () => {
  api.getSession.mockResolvedValue({ id: 's1', atlas_enabled: true, custom_system_prompt: '' })
  api.setSessionAtlasEnabled
    .mockResolvedValueOnce({ ok: true, atlas_enabled: false })
    .mockResolvedValueOnce({ ok: true, atlas_enabled: true })

  render(<ChatSettingsPane />)
  const toggle = await screen.findByRole('switch', { name: /Атлас знаний: вкл/i })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(toggle.getAttribute('data-state')).toBe('checked')
  expect(toggle.querySelector('[data-slot="switch-thumb"]')?.getAttribute('data-state')).toBe('checked')

  fireEvent.click(toggle)
  await waitFor(() => expect(api.setSessionAtlasEnabled).toHaveBeenNthCalledWith(1, 's1', false, 'default'))
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'))
  expect(toggle.getAttribute('data-state')).toBe('unchecked')
  expect(toggle.querySelector('[data-slot="switch-thumb"]')?.getAttribute('data-state')).toBe('unchecked')
  expect(toggle.hasAttribute('disabled')).toBe(false)

  fireEvent.click(toggle)
  await waitFor(() => expect(api.setSessionAtlasEnabled).toHaveBeenNthCalledWith(2, 's1', true, 'default'))
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'))
  expect(toggle.getAttribute('data-state')).toBe('checked')
  expect(toggle.querySelector('[data-slot="switch-thumb"]')?.getAttribute('data-state')).toBe('checked')
})

it('rolls back and reports a failed atlas PATCH without leaving the switch disabled', async () => {
  api.getSession.mockResolvedValue({ id: 's1', atlas_enabled: true, custom_system_prompt: '' })
  api.setSessionAtlasEnabled.mockRejectedValueOnce(new Error('PATCH 500'))

  render(<ChatSettingsPane />)
  const toggle = await screen.findByRole('switch', { name: /Атлас знаний: вкл/i })

  fireEvent.click(toggle)
  await waitFor(() => expect(api.setSessionAtlasEnabled).toHaveBeenCalledWith('s1', false, 'default'))
  await waitFor(() => expect(notify.notifyError).toHaveBeenCalled())
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  expect(toggle.getAttribute('data-state')).toBe('checked')
  expect(toggle.hasAttribute('disabled')).toBe(false)
})

it('loads chat atlas flag and saves/clears the local prompt for the active chat', async () => {
  api.getSession.mockResolvedValue({ id: 's1', atlas_enabled: true, custom_system_prompt: 'old rule' })
  api.setSessionAtlasEnabled.mockResolvedValue({ ok: true, atlas_enabled: false })
  api.setSessionCustomPrompt.mockImplementation(async (_id: string, text: string) => ({ ok: true, custom_system_prompt: text.trim() }))

  const { container } = render(<ChatSettingsPane />)
  const toggle = await screen.findByRole('switch', { name: /Атлас знаний: вкл/i })
  const textarea = screen.getByLabelText('Локальный системный промпт чата') as HTMLTextAreaElement
  expect(textarea.value).toBe('old rule')

  fireEvent.click(toggle)
  await waitFor(() => expect(api.setSessionAtlasEnabled).toHaveBeenCalledWith('s1', false, 'default'))

  fireEvent.change(textarea, { target: { value: 'new rule' } })
  fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }))
  await waitFor(() => expect(api.setSessionCustomPrompt).toHaveBeenCalledWith('s1', 'new rule', 'default'))
  await waitFor(() => expect(container.textContent).toContain('Сохранено'))

  fireEvent.click(screen.getByRole('button', { name: 'Очистить' }))
  await waitFor(() => expect(api.setSessionCustomPrompt).toHaveBeenLastCalledWith('s1', '', 'default'))
})

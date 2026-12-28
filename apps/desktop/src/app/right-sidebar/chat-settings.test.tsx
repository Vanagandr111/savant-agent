import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const api = vi.hoisted(() => ({
  getSession: vi.fn(),
  setSessionAtlasEnabled: vi.fn(),
  setSessionCustomPrompt: vi.fn(),
}))
vi.mock('@/api/sessions', () => api)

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

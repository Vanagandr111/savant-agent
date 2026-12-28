import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const { getSession, setSessionAtlasEnabled } = vi.hoisted(() => ({ getSession: vi.fn(), setSessionAtlasEnabled: vi.fn() }))

vi.mock('@/api/sessions', () => ({ getSession, setSessionAtlasEnabled }))

import { AtlasToggle } from './atlas-toggle'

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('loads the per-chat atlas flag and toggles it through the session API', async () => {
  getSession.mockResolvedValue({ id: 'sess-1', atlas_enabled: true })
  setSessionAtlasEnabled.mockResolvedValue({ ok: true, atlas_enabled: false })
  render(<AtlasToggle sessionId="sess-1" profile="default" />)
  const btn = await screen.findByRole('switch', { name: /Атлас: вкл/i })
  expect(btn.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(btn)
  await waitFor(() => expect(setSessionAtlasEnabled).toHaveBeenCalledWith('sess-1', false, 'default'))
  await waitFor(() => expect(screen.getByRole('switch', { name: /Атлас: выкл/i })).toBeTruthy())
})

it('treats a legacy session without the field as enabled', async () => {
  getSession.mockResolvedValue({ id: 'old', pinned: false })
  render(<AtlasToggle sessionId="old" />)
  expect(await screen.findByRole('switch', { name: /Атлас: вкл/i })).toBeTruthy()
})

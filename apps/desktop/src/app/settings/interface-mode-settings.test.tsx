// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { en } from '@/i18n/en'

import { InterfaceModeSettings } from './interface-mode-settings'
import { settingSearchTargets } from './settings-manifest'

afterEach(() => {
  cleanup()
  vi.resetModules()
})

describe('InterfaceModeSettings', () => {
  it('mounts outside its feedback provider without throwing', () => {
    expect(() => render(<InterfaceModeSettings />)).not.toThrow()
    expect(window.document.getElementById('setting-field-appearance.interface-mode')).not.toBeNull()
  })

  // Classic is gone from the user-facing UI: no switch that turns the redesign off, and no search
  // result pointing at one.
  it('offers no way back to the classic interface', () => {
    render(<InterfaceModeSettings />)

    expect(window.document.getElementById('setting-field-appearance.simplified-agents')).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(settingSearchTargets(en, true).map(target => target.id)).not.toContain('appearance.simplified-agents')
  })
})

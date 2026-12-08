import { describe, expect, it } from 'vitest'

import { pluginActive } from '@/contrib/plugins-store'

import plugin from './plugin'

/**
 * The board is part of the product, not an optional extra: a fresh home must
 * land on it without a detour through Capabilities ▸ Plugins. Only an explicit
 * user decision may turn it off.
 */
describe('kanban ships enabled for a new user', () => {
  it('defaults to on, so an untouched profile activates it', () => {
    expect(plugin.defaultEnabled).toBe(true)

    // No decision in localStorage (fresh profile) => the plugin's own default decides.
    expect(pluginActive(plugin.id, plugin.defaultEnabled ?? true)).toBe(true)
  })
})

import { readFileSync } from 'node:fs'

import { load } from 'js-yaml'

import { channelPublicBase } from './channel-protocol'

/**
 * The feed base a bundled install downloads its update descriptor from:
 * config.yaml's `updates.desktop_feed_base_url`, else '' (the OS-registered
 * App Installer source / no feed). Config is the one override: a second env
 * source would let a stray variable silently redirect updates. A configured
 * value is held to the same rule as every other update origin
 * (channelPublicBase: HTTPS or loopback, no credentials/traversal) — the
 * descriptor is fetched and opened unverified, so a plain-http base would
 * hand a network attacker the update source. Throws on a bad value rather
 * than silently falling back, so the misconfiguration is named.
 */
export function resolveFeedBaseUrl(configured: string): string {
  const value: string = configured.trim()

  if (!value) {
    return ''
  }

  channelPublicBase(value)

  return value
}

export function readUpdatesFeedBaseFromConfig(configPath: string): string {
  try {
    // YAML permits scalar and sequence roots; validate the nested string at this I/O boundary.
    const config: unknown = load(readFileSync(configPath, 'utf8'))

    if (!config || typeof config !== 'object' || !('updates' in config)) {
      return ''
    }

    const updates: unknown = config.updates

    if (!updates || typeof updates !== 'object' || !('desktop_feed_base_url' in updates)) {
      return ''
    }

    const value: unknown = updates.desktop_feed_base_url

    return typeof value === 'string' ? value.trim() : ''
  } catch {
    // An absent/unreadable override leaves the registered feed eligible.
    return ''
  }
}

/**
 * The channel the About selector persisted for this install: `update.installs.<sha16>.channel`,
 * written by `hermes update --set-channel` through `hermes:updates:channel:set`. Note the nesting —
 * the sibling top-level `updates:` block holds the feed override, and reading `config.channel` would
 * silently answer nothing. Every entry is scanned because the home can carry more than one checkout,
 * and ONE 'main' opts in: a user who switched a checkout to dev asked for dev builds there.
 *
 * Absent, unreadable or malformed config resolves to 'stable' — the default must never be the
 * channel that hands a user an untested build.
 */
export function readSavedUpdateChannel(configPath: string): 'stable' | 'main' {
  try {
    const config: unknown = load(readFileSync(configPath, 'utf8'))

    if (!config || typeof config !== 'object' || !('update' in config)) {
      return 'stable'
    }

    const update: unknown = (config as { update?: unknown }).update

    if (!update || typeof update !== 'object' || !('installs' in update)) {
      return 'stable'
    }

    const installs: unknown = (update as { installs?: unknown }).installs

    if (!installs || typeof installs !== 'object' || Array.isArray(installs)) {
      return 'stable'
    }

    for (const entry of Object.values(installs as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      if ((entry as { channel?: unknown }).channel === 'main') return 'main'
    }

    return 'stable'
  } catch {
    return 'stable'
  }
}

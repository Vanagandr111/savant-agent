import { rmSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { dump, load } from 'js-yaml'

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
export function readSavedUpdateChannel(configPath: string, installId?: string): 'stable' | 'main' {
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

    const entries = Object.entries(installs as Record<string, unknown>)
    const selected = installId
      ? entries.filter(([id]) => id === installId)
      : entries

    for (const [, entry] of selected) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      if ((entry as { channel?: unknown }).channel === 'main') return 'main'
    }

    return 'stable'
  } catch {
    return 'stable'
  }
}

/** Pick the feed URL for the saved channel (single wiring point for tests). */
export function updateFeedForChannel(
  channel: 'stable' | 'main',
  stableUrl: string,
  devUrl: string
): string {
  return channel === 'main' ? devUrl : stableUrl
}

/**
 * Write a config file atomically when Windows allows it, with an in-place
 * fallback for the common case where config.yaml is held open for reading by
 * the running gateway/AV without delete sharing (rename then fails EPERM).
 */
export function writeConfigFileWithFallback(
  configPath: string,
  text: string,
  ops: {
    renameSync?: typeof renameSync
    writeFileSync?: typeof writeFileSync
    rmSync?: typeof rmSync
  } = {}
): void {
  const doRename = ops.renameSync ?? renameSync
  const doWrite = ops.writeFileSync ?? writeFileSync
  const doRm = ops.rmSync ?? rmSync
  mkdirSync(path.dirname(configPath), { recursive: true })
  const temp = `${configPath}.tmp-${process.pid}-${Date.now()}`
  doWrite(temp, text, 'utf8')
  try {
    doRename(temp, configPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') {
      try {
        doRm(temp, { force: true })
      } catch {
        void 0
      }
      throw error
    }
    // The target can be read by another process without delete sharing; the
    // file itself is still writable. Overwrite in place and clean the temp.
    try {
      doWrite(configPath, text, 'utf8')
    } finally {
      try {
        doRm(temp, { force: true })
      } catch {
        void 0
      }
    }
  }
}

/** Persist one install's channel in config.yaml (the About selector's save path). */
export function writeSavedUpdateChannel(
  configPath: string,
  installId: string,
  channel: 'stable' | 'main',
  installRoot?: string
): void {
  let config: Record<string, unknown> = {}

  try {
    const parsed: unknown = load(readFileSync(configPath, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      config = parsed as Record<string, unknown>
    }
  } catch {
    config = {}
  }

  const update = config.update && typeof config.update === 'object' && !Array.isArray(config.update)
    ? (config.update as Record<string, unknown>)
    : {}
  const installs = update.installs && typeof update.installs === 'object' && !Array.isArray(update.installs)
    ? (update.installs as Record<string, unknown>)
    : {}
  const previous = installs[installId] && typeof installs[installId] === 'object' && !Array.isArray(installs[installId])
    ? (installs[installId] as Record<string, unknown>)
    : {}

  installs[installId] = {
    ...previous,
    ...(installRoot ? { path: installRoot } : {}),
    channel
  }
  update.installs = installs
  config.update = update

  mkdirSync(path.dirname(configPath), { recursive: true })
  writeConfigFileWithFallback(configPath, dump(config, { lineWidth: -1 }))
}

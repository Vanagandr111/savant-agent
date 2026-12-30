import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, test } from 'vitest'

import { readSavedUpdateChannel, updateFeedForChannel, writeSavedUpdateChannel } from './updater/feed-config'

const MAIN = fs.readFileSync(path.join(__dirname, 'main.ts'), 'utf8')

function functionBody(name: string): string {
  const start = MAIN.indexOf(`function ${name}(`)
  expect(start, `function ${name} not found`).toBeGreaterThanOrEqual(0)
  const rest = MAIN.slice(start)
  const next = rest.slice(1).search(/\n(async function |function |const [A-Za-z_$][\w$]* = )/)
  return next === -1 ? rest : rest.slice(0, next + 1)
}

describe('packaged Savant self updates use the HTTP feed, never source_channel/git ls-remote', () => {
  test('checkUpdates routes packaged self before any checkout strategy', () => {
    const body = functionBody('checkUpdates')
    const selfGate = body.indexOf('isSavantSelfPackaged()')
    const checkout = body.indexOf('resolveCheckoutUpdateStrategy()')
    expect(selfGate).toBeGreaterThanOrEqual(0)
    expect(body.slice(selfGate)).toContain('savantSelfUpdateStatus()')
    expect(checkout === -1 || selfGate < checkout).toBe(true)
  })

  test('savantSelfUpdateStatus reads only savantCheckUpdate and feed channel', () => {
    const body = functionBody('savantSelfUpdateStatus')
    expect(body).toContain('savantCheckUpdate()')
    expect(body).toContain('readSavedUpdateChannel')
    expect(body).not.toContain('ls-remote')
    expect(body).not.toContain('resolveCheckoutUpdateStrategy')
  })

  test('hermes:updates:check and channel:set are feed-only in packaged self mode', () => {
    const check = MAIN.slice(MAIN.indexOf("'hermes:updates:check'"), MAIN.indexOf("'hermes:updates:apply'"))
    expect(check.indexOf('isSavantSelfPackaged()')).toBeGreaterThanOrEqual(0)
    expect(check.indexOf('isSavantSelfPackaged()')).toBeLessThan(check.indexOf('checkUpdates({'))

    const channelStart = MAIN.indexOf("'hermes:updates:channel:set'")
    const channelBlock = MAIN.slice(channelStart, channelStart + 1400)
    const selfBranch = channelBlock.slice(
      channelBlock.indexOf("INSTALL_STAMP?.updateMechanism === 'self'"),
      channelBlock.indexOf('const status = await resolveCheckoutUpdateStrategy()')
    )
    expect(selfBranch).toContain('writeSavedUpdateChannel')
    expect(selfBranch).toContain('return checkUpdates({ force: true })')
    expect(selfBranch).not.toContain('resolveCheckoutUpdateStrategy')
  })

  test('applyUpdates delegates packaged self to Savant install before checkout strategy', () => {
    const body = functionBody('applyUpdates')
    const selfGate = body.indexOf('isSavantSelfPackaged()')
    const packaged = body.indexOf('resolvePackagedUpdateStrategy()')
    expect(selfGate).toBeGreaterThanOrEqual(0)
    expect(selfGate).toBeLessThan(packaged)
    expect(body.slice(selfGate, packaged)).toContain('applySavantSelfUpdate()')
  })

  test('applySavantSelfUpdate bypasses its own updateInFlight latch when fetching the feed', () => {
    const body = functionBody('applySavantSelfUpdate')
    expect(body).toContain('savantCheckUpdate({ manual: true, fromApply: true })')
    const check = functionBody('savantCheckUpdate')
    expect(check).toContain('isUpdateUiBlocked(opts.fromApply === true)')
  })

  test('stable/dev feed URLs switch by persisted channel in a runtime without .git', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'packaged-self-feed-'))
    const config = path.join(home, 'config.yaml')
    const stable = 'https://savant.subagent.bond/updates/latest.json'
    const dev = 'https://savant.subagent.bond/updates/dev/latest.json'
    try {
      // No runtime checkout / .git exists at all; the channel save must still work.
      writeSavedUpdateChannel(config, 'install-1', 'main', path.join(home, 'hermes-agent'))
      expect(readSavedUpdateChannel(config, 'install-1')).toBe('main')
      expect(updateFeedForChannel(readSavedUpdateChannel(config, 'install-1'), stable, dev)).toBe(dev)

      writeSavedUpdateChannel(config, 'install-1', 'stable', path.join(home, 'hermes-agent'))
      expect(readSavedUpdateChannel(config, 'install-1')).toBe('stable')
      expect(updateFeedForChannel(readSavedUpdateChannel(config, 'install-1'), stable, dev)).toBe(stable)
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })
})

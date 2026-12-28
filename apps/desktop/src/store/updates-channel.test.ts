import { describe, expect, it } from 'vitest'

import type { DesktopUpdateStatus } from '@/global'

import { sourceUpdateChannel, sourceUpdateTrack } from './updates'

const status = (fields: Partial<DesktopUpdateStatus>): DesktopUpdateStatus => ({
  supported: true,
  mechanism: 'posix-handoff',
  channelSelectable: true,
  ...fields
})

describe('sourceUpdateChannel', () => {
  it('offers the selector only where the choice is stable or main and can be saved', () => {
    expect(sourceUpdateChannel(status({ channel: 'stable' }))).toBe('stable')
    expect(sourceUpdateChannel(status({ mechanism: 'windows-handoff', branch: 'main' }))).toBe('main')

    // Packages bake their channel; a preview channel is not the user's to flip here.
    for (const mechanism of ['electron-updater', 'app-installer', 'microsoft-store', 'external'] as const) {
      expect(sourceUpdateChannel(status({ mechanism, channel: 'stable' }))).toBeNull()
    }

    expect(sourceUpdateChannel(status({ channel: 'pm-preview' }))).toBeNull()
    expect(sourceUpdateChannel(status({ supported: false, channel: 'stable' }))).toBeNull()
    expect(sourceUpdateChannel(null)).toBeNull()
    // The installed app keeps the selector even when an old probe omits channelSelectable.
    expect(sourceUpdateChannel(status({ channel: 'stable', channelSelectable: undefined }))).toBe('stable')
    // A custom branch still has the selector: stable is the safe default.
    expect(sourceUpdateChannel(status({ branch: 'savant-release' }))).toBe('stable')
    expect(sourceUpdateChannel(status({ channel: 'main', branch: 'savant-release' }))).toBe('main')
  })
})

describe('sourceUpdateTrack', () => {
  it('names what a source checkout follows, including a custom branch and older runtimes', () => {
    expect(sourceUpdateTrack(status({ channel: 'stable', channelSelectable: undefined }))).toEqual({ kind: 'stable' })
    expect(sourceUpdateTrack(status({ branch: 'main' }))).toEqual({ kind: 'main' })
    expect(sourceUpdateTrack(status({ branch: 'feature/gui' }))).toEqual({ kind: 'branch', name: 'feature/gui' })
    // Packages own their channel; preview channels are not a source track.
    expect(sourceUpdateTrack(status({ mechanism: 'electron-updater', channel: 'stable' }))).toBeNull()
    expect(sourceUpdateTrack(status({ channel: 'pm-preview' }))).toBeNull()
  })
})

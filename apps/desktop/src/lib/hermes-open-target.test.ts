import { describe, expect, it } from 'vitest'

import {
  normalizeSavantOpenString,
  pathFromSavantDeepLink,
  pathFromOpenDeepLink,
  resolveSavantOpenPath
} from './hermes-open-target'

describe('normalizeSavantOpenString', () => {
  it('accepts hash-router paths and strips a leading hash', () => {
    expect(normalizeSavantOpenString('/index-network/intent/1')).toBe('/index-network/intent/1')
    expect(normalizeSavantOpenString('#/index-network/intent/1')).toBe('/index-network/intent/1')
  })

  it('maps plugin-scoped hermes:// deep links to the same path', () => {
    expect(normalizeSavantOpenString('hermes://index-network/intent/1')).toBe('/index-network/intent/1')
    expect(normalizeSavantOpenString('hermes://index-network/intent/1?focus=true')).toBe(
      '/index-network/intent/1?focus=true'
    )
  })

  it('maps hermes://open/… deep links by stripping the open host', () => {
    expect(normalizeSavantOpenString('hermes://open/index-network/intent/1')).toBe('/index-network/intent/1')
    expect(normalizeSavantOpenString('hermes://open/settings/plugins')).toBe('/settings/plugins')
  })

  it('rejects reserved hermes kinds and unsafe paths', () => {
    expect(normalizeSavantOpenString('hermes://blueprint/morning-brief')).toBeNull()
    expect(normalizeSavantOpenString('hermes://plugin/install')).toBeNull()
    expect(normalizeSavantOpenString('https://example.com/x')).toBeNull()
    expect(normalizeSavantOpenString('/../etc/passwd')).toBeNull()
    expect(normalizeSavantOpenString('index-network')).toBeNull()
  })
})

describe('resolveSavantOpenPath', () => {
  it('merges structured path + params', () => {
    expect(resolveSavantOpenPath({ path: '/index-network/intent/1', params: { focus: 'true' } })).toBe(
      '/index-network/intent/1?focus=true'
    )
  })

  it('resolves href the same as a bare string', () => {
    expect(resolveSavantOpenPath({ href: 'hermes://index-network/intent/1' })).toBe('/index-network/intent/1')
  })
})

describe('pathFromSavantDeepLink', () => {
  it('builds the navigate path from a plugin-scoped deep-link payload', () => {
    expect(pathFromSavantDeepLink('index-network', 'intent/1')).toBe('/index-network/intent/1')
  })

  it('builds the navigate path from hermes://open/… payloads', () => {
    expect(pathFromOpenDeepLink('index-network/intent/1')).toBe('/index-network/intent/1')
    expect(pathFromSavantDeepLink('open', 'agent/42')).toBe('/agent/42')
  })

  it('ignores reserved kinds', () => {
    expect(pathFromSavantDeepLink('blueprint', 'morning-brief')).toBeNull()
    expect(pathFromSavantDeepLink('plugin', 'install')).toBeNull()
  })
})

import { describe, expect, it } from 'vitest'

import { isSavantCloudUrl } from './hermes-cloud'

describe('isSavantCloudUrl', () => {
  it('recognises production and staging agent hosts, nothing else', () => {
    expect(isSavantCloudUrl('https://ares-3009.agents.nousresearch.com')).toBe(true)
    expect(isSavantCloudUrl('https://ares--app.agents.staging-nousresearch.com/')).toBe(true)
    expect(isSavantCloudUrl('https://agents.nousresearch.com.evil.example')).toBe(false)
    expect(isSavantCloudUrl('https://my-box.tailnet.ts.net')).toBe(false)
    expect(isSavantCloudUrl('not a url')).toBe(false)
    expect(isSavantCloudUrl(undefined)).toBe(false)
  })
})

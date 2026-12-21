import { describe, expect, it } from 'vitest'

import { starSizeMultiplier } from './star-size'

describe('star size by note volume', () => {
  it('keeps the multiplier inside [1.00, 1.10]', () => {
    expect(starSizeMultiplier(0)).toBe(1)
    expect(starSizeMultiplier(600)).toBe(1)
    expect(starSizeMultiplier(1200)).toBeGreaterThan(1)
    expect(starSizeMultiplier(1200)).toBeLessThanOrEqual(1.1)
    expect(starSizeMultiplier(120000)).toBeCloseTo(1.1, 5)
    expect(starSizeMultiplier(9999999)).toBeLessThanOrEqual(1.1)
    expect(starSizeMultiplier(Number.NaN)).toBe(1)
    expect(starSizeMultiplier(-50)).toBe(1)
  })
})

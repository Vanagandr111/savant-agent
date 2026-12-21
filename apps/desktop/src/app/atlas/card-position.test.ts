import { describe, expect, it } from 'vitest'

import { clampCardPosition, dragCardPosition } from './card-position'

describe('draggable note card bounds', () => {
  it('keeps the card inside the viewport when dragged and on resize', () => {
    const bounds = { parentWidth: 1000, parentHeight: 700, cardWidth: 400, cardHeight: 300 }
    expect(clampCardPosition({ left: -50, top: -20 }, bounds)).toEqual({ left: 0, top: 0 })
    expect(clampCardPosition({ left: 900, top: 650 }, bounds)).toEqual({ left: 600, top: 400 })
    expect(dragCardPosition({ left: 100, top: 100 }, 250, -60, bounds)).toEqual({ left: 350, top: 40 })
    expect(dragCardPosition({ left: 100, top: 100 }, 9999, 9999, bounds)).toEqual({ left: 600, top: 400 })
  })
})

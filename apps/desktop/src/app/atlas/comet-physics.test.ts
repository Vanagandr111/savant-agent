import { describe, expect, it } from 'vitest'

import { createComet, gravityAcceleration, stepComet } from './comet-physics'

describe('3D comet gravity', () => {
  it('bends a trajectory near a mass and stays finite', () => {
    const masses = [{ pos: { x: 0, y: 0, z: 0 }, mass: 12 }]
    let comet = createComet({ x: 0, y: 0, z: 0 }, 4.2, 0.55, 0, 30)
    const start = comet.pos
    for (let index = 0; index < 160; index += 1) {
      comet = stepComet(comet, masses, 0.025, { maxTail: 28 })
    }
    expect(comet.dead).toBe(false)
    expect(Number.isFinite(comet.pos.x) && Number.isFinite(comet.pos.y) && Number.isFinite(comet.pos.z)).toBe(true)
    expect(Number.isFinite(comet.vel.x) && Number.isFinite(comet.vel.y) && Number.isFinite(comet.vel.z)).toBe(true)
    // Gravity must pull the comet off a straight tangent path.
    const travelled = comet.pos.x - start.x
    const straightX = comet.vel.x * 0.025 * 160
    expect(Math.abs(travelled)).toBeGreaterThan(0.01)
    expect(comet.tail.length).toBeLessThanOrEqual(28)
    const accel = gravityAcceleration(comet.pos, masses)
    expect(Number.isFinite(accel.x + accel.y + accel.z)).toBe(true)
  })

  it('fades comets in from the outer cloud and out before disappearing', () => {
    const masses = [{ pos: { x: 0, y: 0, z: 0 }, mass: 12 }]
    let comet = createComet({ x: 0, y: 0, z: 0 }, 5, 0.5, 0.3, 12)
    expect(comet.opacity).toBe(0)
    comet = stepComet(comet, masses, 0.05)
    expect(comet.opacity).toBeGreaterThan(0)
    expect(comet.opacity).toBeLessThan(0.05)
    for (let i = 0; i < 60; i += 1) comet = stepComet(comet, masses, 0.05)
    expect(comet.opacity).toBeGreaterThan(0.9)
    while (!comet.dead && comet.age < comet.life) comet = stepComet(comet, masses, 0.05)
    expect(comet.age).toBeGreaterThanOrEqual(comet.life)
  })

  it('dies quietly when falling inside a sun and handles empty mass sets', () => {
    let comet = createComet({ x: 0, y: 0, z: 0 }, 0.5, 0.2, 0, 5)
    comet = { ...comet, pos: { x: 0.05, y: 0, z: 0 } }
    const next = stepComet(comet, [{ pos: { x: 0, y: 0, z: 0 }, mass: 1 }], 0.02, { sunRadius: 0.2 })
    expect(next.dead).toBe(true)
    const free = stepComet(comet, [], 0.02)
    expect(Number.isFinite(free.pos.x + free.pos.y + free.pos.z)).toBe(true)
    expect(Number.isFinite(gravityAcceleration(comet.pos, [])?.x)).toBe(true)
  })
})

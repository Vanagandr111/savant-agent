import { describe, expect, it } from 'vitest'

import type { AtlasCoreMeta } from '@/api/atlas'

import {
  buildGalaxy,
  GALAXY_SPREAD,
  LOCAL_ORBIT_SPREAD,
  solarTooltip,
  spectralClassForNotes
} from './cosmos-model'
import type { GraphNode } from './graph-model'

function note(id: string, core: string): GraphNode {
  return {
    id,
    path: `${id}.md`,
    title: id,
    core,
    category: 'concepts',
    reviewed: false,
    auto_generated: true,
    degree: 2,
    is_core_hub: false,
    unresolved: false
  }
}

describe('spectral classification', () => {
  it('maps node count to the exact class boundaries', () => {
    const cases: Array<[number, string, string, number]> = [
      [0, 'M', 'Красный карлик', 0.72],
      [5, 'M', 'Красный карлик', 0.72],
      [6, 'K', 'Оранжевый карлик', 0.86],
      [20, 'K', 'Оранжевый карлик', 0.86],
      [21, 'G', 'Жёлтый карлик', 1.0],
      [55, 'G', 'Жёлтый карлик', 1.0],
      [56, 'F/A', 'Белый гигант', 1.15],
      [115, 'F/A', 'Белый гигант', 1.15],
      [116, 'B', 'Голубой гигант', 1.3],
      [500, 'B', 'Голубой гигант', 1.3]
    ]
    let previousMass = 0
    for (const [count, code, className, radiusScale] of cases) {
      const spectral = spectralClassForNotes(count)
      expect(spectral.code).toBe(code)
      expect(spectral.className).toBe(className)
      expect(spectral.radiusScale).toBe(radiusScale)
      expect(spectral.mass).toBeGreaterThanOrEqual(previousMass)
      if (code === 'M') {
        expect(spectral.color).toBe('#d97862')
      }
      if (code === 'K') {
        expect(spectral.color).toBe('#e8a368')
      }
      if (code === 'G') {
        expect(spectral.color).toBe('#edd28a')
      }
      if (code === 'F/A') {
        expect(spectral.color).toBe('#eef0f6')
      }
      if (code === 'B') {
        expect(spectral.color).toBe('#9cc8ff')
      }
      previousMass = spectral.mass
    }
    expect(spectralClassForNotes(116).gravity).toBeGreaterThan(spectralClassForNotes(5).gravity)
  })

  it('drives sun tint, size, orbit radius and gravity from the core node count', () => {
    const counts: Array<[string, number]> = [
      ['_core', 6],
      ['red', 3],
      ['orange', 12],
      ['yellow', 40],
      ['white', 80],
      ['blue', 186]
    ]
    const cores = counts.map(([slug, notes]) => ({
      slug,
      name: slug,
      root: '',
      project_id: '',
      notes,
      links: 0,
      color: '#888',
      is_main: slug === '_core',
      is_core_hub: slug === '_core'
    })) as unknown as AtlasCoreMeta[]
    const nodes: GraphNode[] = []
    for (const [slug, notes] of counts) {
      for (let index = 0; index < notes; index += 1) {
        nodes.push(note(`${slug}/n${index}`, slug))
      }
    }
    const layout = buildGalaxy(nodes, [], cores)
    const bySlug = new Map(layout.systems.map(system => [system.slug, system]))
    const red = bySlug.get('red')!
    const orange = bySlug.get('orange')!
    const yellow = bySlug.get('yellow')!
    const white = bySlug.get('white')!
    const blue = bySlug.get('blue')!
    expect(red.spectral.code).toBe('M')
    expect(orange.spectral.code).toBe('K')
    expect(yellow.spectral.code).toBe('G')
    expect(white.spectral.code).toBe('F/A')
    expect(blue.spectral.code).toBe('B')
    expect(red.tint).toBe('#d97862')
    expect(orange.tint).toBe('#e8a368')
    expect(yellow.tint).toBe('#edd28a')
    expect(white.tint).toBe('#eef0f6')
    expect(blue.tint).toBe('#9cc8ff')
    expect(red.nodeCount).toBe(3)
    expect(blue.nodeCount).toBe(186)
    expect(blue.sunRadius).toBeGreaterThan(yellow.sunRadius)
    expect(yellow.sunRadius).toBeGreaterThan(red.sunRadius)
    expect(blue.mass).toBeGreaterThan(yellow.mass)
    expect(yellow.mass).toBeGreaterThan(red.mass)
    expect(blue.gravity).toBeGreaterThan(red.gravity)
    const blueRing = blue.rings[0]!
    const redRing = red.rings[0]!
    expect(blueRing.radius).toBeGreaterThan(redRing.radius)
    expect(blueRing.radius / redRing.radius).toBeCloseTo(1.3 / 0.72, 2)
    expect(white.rings[0]!.radius / yellow.rings[0]!.radius).toBeCloseTo(1.15, 2)
    expect(solarTooltip(blue)).toBe('BLUE\nГолубой гигант (B) · 186 заметок')
    expect(solarTooltip(white)).toBe('WHITE\nБелый гигант (F/A) · 80 заметок')
    expect(solarTooltip(orange)).toBe('ORANGE\nОранжевый карлик (K) · 12 заметок')
    expect(solarTooltip(red)).toBe('RED\nКрасный карлик (M) · 3 заметки')
    expect(solarTooltip(bySlug.get('_core')!)).toBe('MAIN CORE\nЯдро галактики · 6 заметок')
  })

  it('keeps each local system compact inside the expanded disk', () => {
    expect(LOCAL_ORBIT_SPREAD).toBeLessThanOrEqual(0.95)
    expect(GALAXY_SPREAD).toBeGreaterThanOrEqual(2.7)
    const cores = [
      { slug: '_core', name: 'Main core', notes: 6 },
      { slug: 'skills', name: 'Skills', notes: 186 },
      { slug: 'dwarf', name: 'Dwarf', notes: 3 }
    ].map(item => ({
      ...item,
      root: '',
      project_id: '',
      links: 0,
      color: '#888',
      is_main: item.slug === '_core',
      is_core_hub: item.slug === '_core'
    })) as unknown as AtlasCoreMeta[]
    const nodes: GraphNode[] = []
    for (const core of cores) {
      for (let index = 0; index < core.notes; index += 1) {
        nodes.push(note(`${core.slug}/n${index}`, core.slug))
      }
    }
    const layout = buildGalaxy(nodes, [], cores)
    for (const system of layout.systems.filter(item => !item.isMain)) {
      const ratio = system.extent / layout.galaxyRadius
      expect(ratio).toBeLessThan(0.1)
      // Even the largest local system covers < 5% of the disk area.
      expect(ratio * ratio).toBeLessThan(0.05)
    }
  })
})

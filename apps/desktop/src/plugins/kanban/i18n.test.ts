/**
 * The Russian bundle. The app's default language is Russian, so a kanban
 * string missing from `ru` used to surface as English chrome inside a Russian
 * window (and, before the bundle existed, as raw keys on the board).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

// Test harness supplies the host's locale registration, as plugin loading does.
// eslint-disable-next-line no-restricted-imports
import { registerPluginLocales, translatePlugin } from '@/i18n/plugin-i18n'

import { en, KANBAN_LOCALES } from './i18n'

let disposeLocales: () => void

const leaves = (node: object, prefix = ''): string[] =>
  Object.entries(node).flatMap(([key, value]) =>
    value && typeof value === 'object' ? leaves(value as object, `${prefix}${key}.`) : [`${prefix}${key}`]
  )

/** Bundled ids autocomplete on `PluginLocaleBundles`; look them up untyped. */
const bundles = KANBAN_LOCALES as Record<string, object | undefined>

beforeEach(() => {
  disposeLocales = registerPluginLocales('kanban', KANBAN_LOCALES)
})

afterEach(() => {
  disposeLocales()
})

describe('kanban Russian bundle', () => {
  it('registers a Russian bundle', () => {
    expect(bundles.ru).toBeTruthy()
  })

  it('carries exactly the English message shape', () => {
    expect(leaves(bundles.ru as object).sort()).toEqual(leaves(en).sort())
  })

  it('resolves every string in Russian instead of falling back to English', () => {
    const untranslated = leaves(en)
      .filter(path => translatePlugin('kanban', 'ru', path, [1]) === translatePlugin('kanban', 'en', path, [1]))
      .sort()

    // Language-neutral on purpose: the command name, the example skills list
    // and the `slug: …` echo an operator typed/reads verbatim.
    expect(untranslated).toEqual(['projectHintCmd', 'skillsPlaceholder', 'slug'])
  })

  it('keeps the column vocabulary the backend statuses map onto', () => {
    expect(translatePlugin('kanban', 'ru', 'col.ready.label', [])).toBe('Готово к запуску')
    expect(translatePlugin('kanban', 'ru', 'col.running.label', [])).toBe('В работе')
    expect(translatePlugin('kanban', 'ru', 'col.done.label', [])).toBe('Готово')
    expect(translatePlugin('kanban', 'ru', 'col.blocked.label', [])).toBe('Заблокировано')
  })

  it('pluralizes artifact counts like Russian does', () => {
    const artifacts = (n: number) => translatePlugin('kanban', 'ru', 'notify.artifacts', [n])

    expect([1, 2, 5, 11, 21, 22].map(artifacts)).toEqual([
      '1 артефакт',
      '2 артефакта',
      '5 артефактов',
      '11 артефактов',
      '21 артефакт',
      '22 артефакта'
    ])
  })
})

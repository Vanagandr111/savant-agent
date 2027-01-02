import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { I18nProvider, TRANSLATIONS } from '@/i18n'

import { AtlasPrefetchPlaque } from './atlas-prefetch'

afterEach(cleanup)

it('renders a collapsed atlas prefetch plaque and reveals note links on click', () => {
  const { container } = render(
    <I18nProvider configClient={null} initialLocale="ru">
      <AtlasPrefetchPlaque meta={{ core: 'demo', core_name: 'Demo core', notes: [
        { path: 'cores/demo/wiki/a.md', title: 'Note A' },
        { path: 'cores/demo/wiki/b.md', title: 'Note B' }
      ] }} />
    </I18nProvider>
  )
  const button = container.querySelector('button')!
  expect(button.textContent).toContain('Атлас · подтянуто 2 ссылки (Demo core)')
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(container.textContent).not.toContain('[cores/demo/wiki/a.md]')
  fireEvent.click(button)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  expect(container.textContent).toContain('[[cores/demo/wiki/a.md]] — Note A')
  expect(container.textContent).toContain('[[cores/demo/wiki/b.md]] — Note B')
  expect(TRANSLATIONS.ru.atlas.prefetched(1, '')).toBe('Атлас · подтянуто 1 ссылка')
  expect(TRANSLATIONS.ru.atlas.prefetched(2, '')).toBe('Атлас · подтянуто 2 ссылки')
  expect(TRANSLATIONS.ru.atlas.prefetched(5, '')).toBe('Атлас · подтянуто 5 ссылок')
})

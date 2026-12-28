import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { AtlasPrefetchPlaque } from './atlas-prefetch'

afterEach(cleanup)

it('renders a collapsed atlas prefetch plaque and reveals note links on click', () => {
  const { container } = render(
    <AtlasPrefetchPlaque meta={{ core: 'demo', core_name: 'Demo core', notes: [
      { path: 'cores/demo/wiki/a.md', title: 'Note A' },
      { path: 'cores/demo/wiki/b.md', title: 'Note B' }
    ] }} />
  )
  const button = container.querySelector('button')!
  expect(button.textContent).toContain('Атлас · подтянуто 2 ссылок (Demo core)')
  expect(button.getAttribute('aria-expanded')).toBe('false')
  expect(container.textContent).not.toContain('[cores/demo/wiki/a.md]')
  fireEvent.click(button)
  expect(button.getAttribute('aria-expanded')).toBe('true')
  expect(container.textContent).toContain('[[cores/demo/wiki/a.md]] — Note A')
  expect(container.textContent).toContain('[[cores/demo/wiki/b.md]] — Note B')
})

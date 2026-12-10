// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

// Cold launches must re-evaluate persisted state; a static import would reuse
// the first launch's singleton and cannot exercise this module-loading boundary.

vi.mock('./desktop-metrics', () => ({
  DESKTOP_BUTTON_ACTIONS: { sidebarEnableSettings: 'enable', sidebarDisable: 'disable' },
  recordAction: vi.fn(),
  recordFeatureToggle: vi.fn()
}))

const shellKey = 'hermes.desktop.agentShell.v1'
const paintedShell = () => document.documentElement.getAttribute('data-shell')

let uninstall: (() => void) | undefined

async function launch(search = '') {
  uninstall?.()
  vi.resetModules()
  window.history.replaceState(null, '', `/${search}`)
  const shell = await import('./shell-variant')
  uninstall = shell.installShellAttribute()

  return shell
}

afterEach(() => {
  uninstall?.()
  uninstall = undefined
  localStorage.removeItem(shellKey)
  window.history.replaceState(null, '', '/')
  delete document.documentElement.dataset.shell
  vi.resetModules()
})

it('boots the portal shell when no choice is stored', async () => {
  const { $portalPreferred, $portalShell } = await launch()
  expect($portalPreferred.get()).toBe(true)
  expect($portalShell.get()).toBe(true)
})

// Classic is no longer offered: a rollback stored by an earlier build must not survive a launch.
it('migrates a stored classic rollback to the portal shell on the next launch', async () => {
  const first = await launch()
  first.setPortalPreferred(false)
  expect(localStorage.getItem(shellKey)).toBe('false')

  const next = await launch()
  expect(next.$portalPreferred.get()).toBe(true)
  expect(next.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')
})

it('marks <html> on load and keeps it painted through a rollback attempt', async () => {
  localStorage.setItem(shellKey, 'false')
  const shell = await launch()
  expect(shell.$portalPreferred.get()).toBe(true)
  expect(paintedShell()).toBe('portal')

  // The stored value moves, the shell does not: nothing can select classic any more.
  shell.setPortalPreferred(false)
  expect(localStorage.getItem(shellKey)).toBe('false')
  expect(shell.$portalPreferred.get()).toBe(true)
  expect(paintedShell()).toBe('portal')

  shell.setPortalPreferred(true)
  expect(paintedShell()).toBe('portal')

  localStorage.removeItem(shellKey)
  await launch()
  expect(paintedShell()).toBe('portal')
})

it('keeps the popped-out Browser window classic without changing the preference', async () => {
  const browser = await launch('?win=browser&tab=t1')
  expect(browser.$portalPreferred.get()).toBe(true)
  expect(browser.$portalShell.get()).toBe(false)
  expect(paintedShell()).toBeNull()
})

it('ignores ?shell=classic without overwriting the stored choice', async () => {
  localStorage.setItem(shellKey, 'true')
  const forced = await launch('?shell=classic')
  expect(forced.$portalPreferred.get()).toBe(true)
  expect(forced.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')
  expect(localStorage.getItem(shellKey)).toBe('true')

  // An explicit click still persists; the load it lands on is the portal either way.
  forced.setPortalPreferred(false)
  expect(localStorage.getItem(shellKey)).toBe('false')

  const next = await launch()
  expect(next.$portalPreferred.get()).toBe(true)
})

it('forces the redesign with ?shell=redesign without overwriting a stored rollback', async () => {
  localStorage.setItem(shellKey, 'false')
  const forced = await launch('?shell=redesign')
  expect(forced.$portalPreferred.get()).toBe(true)
  expect(forced.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')
  expect(localStorage.getItem(shellKey)).toBe('false')
})

it('keeps a forced classic load on the portal, and a Settings flip with it', async () => {
  localStorage.setItem(shellKey, 'true')
  const forced = await launch('?shell=classic')
  expect(forced.$portalPreferred.get()).toBe(true)

  forced.setPortalPreferred(true)
  expect(forced.$portalPreferred.get()).toBe(true)
  expect(forced.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')
  expect(localStorage.getItem(shellKey)).toBe('true')
})

it('does not let a Settings flip turn the redesign off', async () => {
  localStorage.setItem(shellKey, 'false')
  const forced = await launch('?shell=redesign')
  expect(forced.$portalPreferred.get()).toBe(true)

  forced.setPortalPreferred(false)
  expect(forced.$portalPreferred.get()).toBe(true)
  expect(forced.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')
  expect(localStorage.getItem(shellKey)).toBe('false')
})

it('renders the redesign in the chromeless HUD window, and keeps it there after a rollback attempt', async () => {
  const hud = await launch('?win=hud')
  expect(hud.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')

  hud.setPortalPreferred(false)
  expect(hud.$portalShell.get()).toBe(true)
  expect(paintedShell()).toBe('portal')
})

// The kill switch used to be the release rollback: with classic gone it can no longer select it,
// so every combination resolves to the portal.
it('resolves every combination to the portal regardless of the kill switch', async () => {
  const { resolvePortalPreferred, rendersPortalShell } = await launch()

  expect(resolvePortalPreferred(null, null, false)).toBe(true)
  expect(resolvePortalPreferred(true, null, false)).toBe(true)
  expect(resolvePortalPreferred(false, null, false)).toBe(true)
  expect(resolvePortalPreferred(null, true, false)).toBe(true)
  expect(rendersPortalShell(null, false)).toBe(true)
  expect(rendersPortalShell(true, false)).toBe(true)

  const preview = await launch('?shell=redesign')

  expect(preview.rendersPortalShell(null, false)).toBe(true)
})

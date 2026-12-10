// @vitest-environment jsdom
import type { Mock } from 'vitest'
import { afterEach, expect, it, vi } from 'vitest'

vi.mock('../store/desktop-metrics', () => ({
  DESKTOP_BUTTON_ACTIONS: { sidebarEnableSettings: 'enable', sidebarDisable: 'disable' },
  recordAction: vi.fn(),
  recordFeatureToggle: vi.fn()
}))
vi.mock('../app/redesign/artwork', () => ({ installArtworkAttributes: vi.fn() }))
vi.mock('../app/redesign/browser-chrome', () => ({ installPortalBrowserChrome: vi.fn() }))
vi.mock('../app/redesign/layout-scale', () => ({ installLayoutScale: vi.fn() }))
vi.mock('../app/shell/shell-sheet', () => ({ installShellSheetAttribute: vi.fn() }))
vi.mock('../store/portal-accent', () => ({ installPortalAccentAttribute: vi.fn() }))
vi.mock('../store/portal-density', () => ({ installPortalDensityAttribute: vi.fn() }))
vi.mock('../store/portal-reading-width', () => ({ installPortalReadingWidthAttribute: vi.fn() }))

const shellKey = 'hermes.desktop.agentShell.v1'
const cleanups: (() => void)[] = []

type Installers = Record<'accent' | 'density' | 'readingWidth' | 'artwork' | 'scale' | 'sheet' | 'chrome', Mock>

async function importInstallers(): Promise<Installers> {
  const [accent, density, readingWidth, artwork, scale, sheet, chrome] = await Promise.all([
    import('../store/portal-accent'),
    import('../store/portal-density'),
    import('../store/portal-reading-width'),
    import('../app/redesign/artwork'),
    import('../app/redesign/layout-scale'),
    import('../app/shell/shell-sheet'),
    import('../app/redesign/browser-chrome')
  ])

  return {
    accent: accent.installPortalAccentAttribute as Mock,
    density: density.installPortalDensityAttribute as Mock,
    readingWidth: readingWidth.installPortalReadingWidthAttribute as Mock,
    artwork: artwork.installArtworkAttributes as Mock,
    scale: scale.installLayoutScale as Mock,
    sheet: sheet.installShellSheetAttribute as Mock,
    chrome: chrome.installPortalBrowserChrome as Mock
  }
}

// Cold launches must re-evaluate persisted state, exactly as a real restart would.
async function launch(search = '', configure?: (installers: Installers) => void) {
  vi.resetModules()
  window.history.replaceState(null, '', `/${search}`)
  const shell = await import('../store/shell-variant')
  const installers = await importInstallers()

  configure?.(installers)

  const { installPortalBootAttributes } = await import('./portal-boot')
  const uninstall = installPortalBootAttributes()
  cleanups.push(uninstall)

  return { shell, installers }
}

const expectInstalled = (installers: Installers) => {
  for (const installer of Object.values(installers)) {
    expect(installer).toHaveBeenCalledTimes(1)
  }
}

const expectSkipped = (installers: Installers) => {
  for (const installer of Object.values(installers)) {
    expect(installer).not.toHaveBeenCalled()
  }
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }

  vi.resetAllMocks()
  localStorage.removeItem(shellKey)
  window.history.replaceState(null, '', '/')
  vi.resetModules()
})

it('runs every redesign installer for a stored classic rollback — the rollback no longer selects classic', async () => {
  localStorage.setItem(shellKey, 'false')

  // A stored `"false"` used to gate boot exactly like `?shell=classic` did, keeping the installers
  // off a shell they would crash. Classic is gone, so the portal installs: the mock that would
  // throw under a classic shell proves the branch is unreachable now.
  const { installers } = await launch('')

  expectInstalled(installers)
})

it('installs immediately for a stored redesign choice', async () => {
  localStorage.setItem(shellKey, 'true')

  const { installers } = await launch()

  expectInstalled(installers)
})

it('installs immediately when no choice is stored (redesign is the default)', async () => {
  const { installers } = await launch()

  expectInstalled(installers)
})

it('installs for ?shell=classic too — the query no longer selects classic', async () => {
  localStorage.setItem(shellKey, 'true')

  const { installers } = await launch('?shell=classic')

  expectInstalled(installers)
})

it('installs immediately for ?shell=redesign even when the stored choice is classic', async () => {
  localStorage.setItem(shellKey, 'false')

  const { installers } = await launch('?shell=redesign')

  expectInstalled(installers)
})

it('installs once per launch even when the stored choice flips afterwards', async () => {
  localStorage.setItem(shellKey, 'false')

  const { shell, installers } = await launch()
  // A stored rollback no longer holds the installers off: the portal boots on every launch.
  expectInstalled(installers)

  // Later toggles must not reinstall: the boot installers run at most once per launch.
  shell.setPortalPreferred(false)
  shell.setPortalPreferred(true)
  expectInstalled(installers)
})

it('skips every redesign installer in a popped-out classic Browser window even when redesign is preferred', async () => {
  localStorage.setItem(shellKey, 'true')

  const { installers } = await launch('?win=browser')

  expectSkipped(installers)
})

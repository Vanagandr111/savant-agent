import { atom } from 'nanostores'

export interface UpdateNotice {
  version: string
  notes: string
  url?: string
}

/** A dismissed VERSION, not a flag: a later release must show again, a re-offer of the same one must not. */
const DISMISSED_KEY = 'hermes.updates.dismissed-version'

export const $updateNotice = atom<UpdateNotice | null>(null)

function dismissedVersion(): string {
  try {
    return localStorage.getItem(DISMISSED_KEY) ?? ''
  } catch {
    // Storage can be denied (private mode): the in-memory clear still applies.
    return ''
  }
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const pb = b.split('.').map(part => Number.parseInt(part, 10) || 0)

  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }

  return 0
}

/**
 * One source for the rail notice: the same feed the startup dialog reads, so the
 * badge and the dialog can never offer different versions. The notice lives only
 * while `available` holds — once the running app reaches the released version
 * (current >= version) it clears itself, which is the "it disappeared after the
 * update" case. A failed check keeps whatever is already on screen rather than
 * wiping a notice the user has not dismissed.
 */
export async function refreshUpdateNotice(): Promise<void> {
  const bridge = window.hermesDesktop?.savantUpdate

  if (!bridge?.check) {
    return
  }

  try {
    const info = await bridge.check()

    if (!info?.available || !info.version) {
      $updateNotice.set(null)
      return
    }

    if (compareVersions(info.current ?? '', info.version) >= 0) {
      $updateNotice.set(null)
      return
    }

    if (dismissedVersion() === info.version) {
      $updateNotice.set(null)
      return
    }

    $updateNotice.set({ version: info.version, notes: info.notes ?? '', url: info.url })
  } catch {
    // Keep the current notice on a transient feed failure.
  }
}

/** Closing the notice records the version, so the same release stays quiet across launches. */
export function dismissUpdateNotice(version: string): void {
  try {
    localStorage.setItem(DISMISSED_KEY, version)
  } catch {
    // No storage: the atom clear still hides it for this session.
  }

  $updateNotice.set(null)
}

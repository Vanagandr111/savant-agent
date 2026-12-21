import { atom } from 'nanostores'

import { getAtlasUnseen, postAtlasMarkSeen } from '@/api/atlas'

/** Number of agent-changed Atlas notes newer than last_seen_at. */
export const $atlasUnseen = atom<number>(0)

export async function refreshAtlasUnseen(): Promise<number> {
  try {
    const result = await getAtlasUnseen()
    const count = Math.max(0, Number(result.count) || 0)
    $atlasUnseen.set(count)
    return count
  } catch {
    return $atlasUnseen.get()
  }
}

export async function markAtlasSeen(): Promise<void> {
  try {
    await postAtlasMarkSeen()
    $atlasUnseen.set(0)
  } catch {
    // best effort — the badge refresh will retry later
  }
}

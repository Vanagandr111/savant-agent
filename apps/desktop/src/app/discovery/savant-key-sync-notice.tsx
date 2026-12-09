import { useEffect } from 'react'

import { watchSavantKey } from '@/store/savant-key-sync'

/**
 * Renders nothing. Keeps the gateway's inline provider key equal to the key the
 * account issues: once shortly after startup, every 15 minutes, and whenever the
 * window returns to the foreground, so a config whose key went stale is repaired
 * without the person ever seeing an `invalid API key`.
 */
export function SavantKeySyncNotice() {
  useEffect(() => watchSavantKey(), [])

  return null
}

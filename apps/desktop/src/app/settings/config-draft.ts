import { createContext, type RefObject } from 'react'

import type { ProfileScope } from '@/hermes'
import type { SavantConfigRecord } from '@/types/hermes'

export interface ConfigSettingsDraft {
  config: SavantConfigRecord
  baseline: SavantConfigRecord
  writeScope: ProfileScope | undefined
  version: number
  savedVersion: number
  queue: Promise<void>
}

/** The owner route retains one editor draft when its presentation changes. */
export const ConfigSettingsDraftContext = createContext<RefObject<ConfigSettingsDraft | null> | null>(null)

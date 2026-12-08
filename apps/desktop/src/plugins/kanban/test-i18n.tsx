/**
 * Test-only: the kanban specs quote the English copy, while the app's default
 * language is Russian and `usePluginI18n` reads the `I18nProvider` context (not
 * the runtime locale). Mounting this around a render pins the locale the
 * assertions were written against, now that a `ru` bundle exists.
 */
import type { ReactNode } from 'react'

// eslint-disable-next-line no-restricted-imports
import { I18nProvider } from '@/i18n'

export const inEnglish = (ui: ReactNode) => (
  <I18nProvider configClient={null} initialLocale="en">
    {ui}
  </I18nProvider>
)

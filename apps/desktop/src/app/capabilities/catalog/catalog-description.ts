import type { CatalogEntry } from './catalog-data'
import { $requestedLocale } from '@/i18n/runtime'

/** The catalog's optional Russian copy wins under the ru locale; everything else stays as shipped. */
export const localizedDescription = (entry: CatalogEntry): string => {
  const requested = $requestedLocale.get()
  const lang = requested ?? (typeof navigator === 'undefined' ? 'en' : navigator.language)
  return lang.startsWith('ru') && entry.description_ru ? entry.description_ru : entry.description
}

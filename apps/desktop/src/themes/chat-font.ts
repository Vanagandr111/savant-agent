import { atom } from 'nanostores'

/** The face we bundle (`src/fonts/FastSans.ttf`, registered as `Savant Sans` in styles.css) — the
 *  app's own default. It is a real entry in the list below, not an absent value, so a person who
 *  changed the font has something to pick to come back to. */
export const DEFAULT_CHAT_FONT_FAMILY = 'Savant Sans'

/** Families users ask for by name; our own face leads so it reads as the default. Bundled
   families render everywhere (styles.css @font-face). A system family only belongs in the
   list where it exists: naming an absent family falls back to the system font, so two
   different picks render the same thing — which reads as "the setting does nothing". */
const platform = typeof navigator === 'undefined' ? '' : navigator.userAgent
const systemFontSuggestions = [
  ...(platform.includes('Windows') ? ['Segoe UI'] : []),
  ...(platform.includes('Mac') ? ['SF Pro Text'] : []),
]

export const CHAT_FONT_SUGGESTIONS = [
  DEFAULT_CHAT_FONT_FAMILY,
  'OpenDyslexic',
  'Atkinson Hyperlegible',
  'Lexend',
  'Inter',
  'IBM Plex Sans',
  'Source Sans 3',
  'Noto Sans',
  ...systemFontSuggestions,
] as const

/** The profile-backed value as written in config.yaml. Empty means the theme's face. */
export const $chatFontFamily = atom('')

/** The configured family, or our own face while the key is unset — an unset key must resolve to the
 *  same thing the list shows as picked, so the picker and the app never disagree. */
export function chatFontFamilyOrDefault(value: unknown): string {
  return normalizeChatFontFamily(value) || DEFAULT_CHAT_FONT_FAMILY
}

export function normalizeChatFontFamily(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function quoteSingleFamily(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/**
 * Accept a friendly single family name or an authored CSS font stack; the
 * theme's own stack stays behind it so missing glyphs (CJK, emoji) still resolve.
 */
export function resolveChatFontFamily(value: unknown, themeFontSans: string): string {
  const chosen = chosenChatFontFamily(value)

  return chosen ? `${chosen}, ${themeFontSans}` : themeFontSans
}

/** The person's own choice as a CSS family list, or null while they use the theme's face. For a
 *  shell that names its own faces ahead of the theme's (the redesign): the choice leads those too. */
export function chosenChatFontFamily(value: unknown): null | string {
  const configured = normalizeChatFontFamily(value)

  if (!configured) {
    return null
  }

  return configured.includes(',') || /['"]/.test(configured) ? configured : quoteSingleFamily(configured)
}

/** Publishes the live family. An unset (or cleared) key means our own face — the atom never carries
 *  an empty value, so the theme paint always has a family to lead with and the app never falls back
 *  to a state the picker does not show. */
export function setChatFontFamilyFromConfig(value: unknown): void {
  $chatFontFamily.set(chatFontFamilyOrDefault(value))
}

/**
 * Fine-grained Shiki (shiki 4 core). The renderer used to pull `shiki`'s full
 * bundle — all ~360 TextMate grammars and every theme (~19 MB of
 * dist/assets/shiki-*.js). This module loads only the grammars listed in
 * SHIKI_LANG_LOADERS through `shiki/langs/<id>.mjs` and the three themes the UI
 * uses; grammars load on first need and stay in the singleton highlighter.
 * Unknown languages resolve to `text` (plain), like the full bundle did.
 */
import { createHighlighterCore } from 'shiki/core'
import type { HighlighterCore, LanguageInput, ShikiTransformer, ThemeInput, ThemedToken } from 'shiki/core'
import { createOnigurumaEngine } from 'shiki/engine/oniguruma'

type ShikiLanguageLoader = () => Promise<LanguageInput>
type ShikiThemeLoader = () => Promise<ThemeInput>

/** Every grammar the renderer ships. Each entry becomes its own lazily-loaded chunk. */
const SHIKI_LANG_LOADERS = {
  bash: () => import('shiki/langs/bash.mjs'),
  c: () => import('shiki/langs/c.mjs'),
  cpp: () => import('shiki/langs/cpp.mjs'),
  csharp: () => import('shiki/langs/csharp.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  dockerfile: () => import('shiki/langs/dockerfile.mjs'),
  go: () => import('shiki/langs/go.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  ini: () => import('shiki/langs/ini.mjs'),
  java: () => import('shiki/langs/java.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  powershell: () => import('shiki/langs/powershell.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  rust: () => import('shiki/langs/rust.mjs'),
  shellscript: () => import('shiki/langs/shellscript.mjs'),
  sql: () => import('shiki/langs/sql.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  xml: () => import('shiki/langs/xml.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs')
} as const satisfies Record<string, ShikiLanguageLoader>

export type ShikiShippedLanguage = keyof typeof SHIKI_LANG_LOADERS

/** Fence labels / file extensions that resolve onto a shipped grammar. */
const SHIKI_LANG_ALIASES: Record<string, ShikiShippedLanguage> = {
  'c#': 'csharp',
  'c++': 'cpp',
  cjs: 'javascript',
  cc: 'cpp',
  cfg: 'ini',
  conf: 'ini',
  console: 'bash',
  cs: 'csharp',
  cts: 'typescript',
  cxx: 'cpp',
  docker: 'dockerfile',
  golang: 'go',
  h: 'c',
  hpp: 'cpp',
  htm: 'html',
  js: 'javascript',
  json5: 'json',
  jsonc: 'json',
  less: 'css',
  md: 'markdown',
  mdx: 'markdown',
  mjs: 'javascript',
  mts: 'typescript',
  patch: 'diff',
  properties: 'ini',
  ps1: 'powershell',
  pwsh: 'powershell',
  py: 'python',
  python3: 'python',
  rs: 'rust',
  scss: 'css',
  sh: 'bash',
  shell: 'bash',
  svg: 'xml',
  ts: 'typescript',
  xhtml: 'html',
  xsl: 'xml',
  yml: 'yaml',
  zsh: 'bash'
}

const SHIKI_THEME_LOADERS = {
  'github-dark-default': () => import('shiki/themes/github-dark-default.mjs'),
  'github-dark-dimmed': () => import('shiki/themes/github-dark-dimmed.mjs'),
  'github-light-default': () => import('shiki/themes/github-light-default.mjs')
} as const satisfies Record<string, ShikiThemeLoader>

const SHIKI_PLAIN_LANGUAGES = new Set(['', 'plain', 'plaintext', 'text', 'txt'])

/** Requested fence language -> shipped grammar id, or `text` for plain output. */
export function resolveShikiLanguage(language: string): ShikiShippedLanguage | 'text' {
  const key = language.trim().toLowerCase()

  if (SHIKI_PLAIN_LANGUAGES.has(key)) {
    return 'text'
  }

  if (key in SHIKI_LANG_LOADERS) {
    return key as ShikiShippedLanguage
  }

  return SHIKI_LANG_ALIASES[key] ?? 'text'
}

let corePromise: Promise<HighlighterCore> | null = null

/** Lazily-created singleton core highlighter (wasm oniguruma engine, no grammars upfront). */
export function getShikiCore(): Promise<HighlighterCore> {
  corePromise ??= createHighlighterCore({
    langs: [],
    themes: [],
    engine: createOnigurumaEngine(import('shiki/wasm'))
  })

  return corePromise
}

/** Load the grammar for `language` when it is shipped; returns the id to pass as `lang`. */
export async function loadShikiLanguage(language: string): Promise<string> {
  const id = resolveShikiLanguage(language)

  if (id === 'text') {
    return 'text'
  }

  const core = await getShikiCore()

  if (!core.getLoadedLanguages().includes(id)) {
    await core.loadLanguage(SHIKI_LANG_LOADERS[id])
  }

  return id
}

async function loadShikiTheme(core: HighlighterCore, name: string): Promise<void> {
  if (!(name in SHIKI_THEME_LOADERS) || core.getLoadedThemes().includes(name)) {
    return
  }

  await core.loadTheme(SHIKI_THEME_LOADERS[name as keyof typeof SHIKI_THEME_LOADERS])
}

export interface ShikiHighlightOptions {
  colorReplacements?: Record<string, Record<string, string>>
  language: string
  themes: { dark: string; light: string }
  transformers?: ShikiTransformer[]
}

/** Highlight `code` to themed `<pre class="shiki">` HTML; unknown languages render as plain text. */
export async function codeToShikiHtml(code: string, options: ShikiHighlightOptions): Promise<string> {
  const core = await getShikiCore()

  await loadShikiTheme(core, options.themes.dark)
  await loadShikiTheme(core, options.themes.light)

  const lang = await loadShikiLanguage(options.language)

  return core.codeToHtml(code, {
    lang,
    themes: options.themes,
    defaultColor: 'light-dark()',
    colorReplacements: options.colorReplacements,
    transformers: options.transformers
  })
}

/** Token rows for one file language under a single theme (diff line rendering). */
export async function codeToShikiTokens(code: string, language: string, theme: string): Promise<ThemedToken[][]> {
  const core = await getShikiCore()

  await loadShikiTheme(core, theme)

  const lang = await loadShikiLanguage(language)

  return core.codeToTokens(code, { lang, theme }).tokens
}

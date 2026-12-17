'use client'

/**
 * The ONLY static importer of shiki (and through it the multi-MB shiki
 * language/theme/wasm bundle). Every consumer reaches this module through
 * `React.lazy(() => import('./shiki-block'))` — see `LazyShiki` in
 * shiki-highlighter.tsx — so the shiki chunk stays entirely off the
 * cold-start path and loads on the first highlighted code block instead.
 *
 * Do NOT import this module statically from anything the entry graph
 * reaches, or the chunk moves back into boot.
 *
 * Unlike the previous pass-through of `react-shiki`'s component, this module
 * is cache-aware: highlighted output is stored in a module-level LRU cache
 * keyed by (theme scope, language, code), so a REMOUNT of an unchanged code
 * block (the warm-session-switch path of #95595) paints the cached HTML
 * synchronously and never re-tokenizes. Only cache misses run shiki, and
 * misses are debounced so a streaming block settles before the heavy work
 * starts.
 */
import { useEffect, useMemo, useState } from 'react'

import { highlightScope, SHIKI_NO_COLOR_REPLACEMENTS, SHIKI_THEME } from '@/components/chat/shiki-config'
import { codeToShikiHtml } from '@/components/chat/shiki-engine'
import { highlightCache, highlightCacheKey } from '@/components/chat/shiki-highlight-cache'

import { PlainShiki } from './shiki-plain'

/** Same debounce react-shiki's `delay` used to throttle highlight work with. */
const HIGHLIGHT_DELAY_MS = 120

export interface CachedShikiBlockProps {
  language: string
  code: string
  /** Theme override; defaults to the shared SHIKI_THEME. */
  theme?: { dark: string; light: string }
  /** Color replacements; defaults to none (the chat passes its own). */
  colorReplacements?: Record<string, Record<string, string>>
}

/**
 * Fine-grained shiki lives in shiki-engine: only the grammars it lists load
 * (the full bundle was ~19 MB), on demand, into one singleton highlighter.
 * Unknown languages resolve to plain text there, as with the full bundle.
 */
function highlightToHtml(
  language: string,
  code: string,
  theme: { dark: string; light: string },
  colorReplacements: Record<string, Record<string, string>>
): Promise<string> {
  return codeToShikiHtml(code, { language, themes: { dark: theme.dark, light: theme.light }, colorReplacements })
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Never let a highlight failure blank a block — degrade to escaped plain text. */
function plainTextHtml(code: string): string {
  return `<pre class="shiki" style="background-color:transparent;margin:0"><code>${escapeHtml(code)}</code></pre>`
}

export default function CachedShikiBlock({ language, code, theme, colorReplacements }: CachedShikiBlockProps) {
  const themeConfig = theme ?? SHIKI_THEME
  const replacements = colorReplacements ?? SHIKI_NO_COLOR_REPLACEMENTS

  const cacheKey = useMemo(
    () => highlightCacheKey(highlightScope(themeConfig, replacements), language, code),
    [language, code, replacements, themeConfig]
  )

  const [html, setHtml] = useState<string | null>(() => highlightCache.get(cacheKey) ?? null)

  useEffect(() => {
    let cancelled = false

    // Cache hit — no highlighter work at all. This is the warm-switch path:
    // the previous visit already rendered this block, so paint it again.
    const cached = highlightCache.get(cacheKey)

    if (cached !== undefined) {
      setHtml(cached)

      return
    }

    const timer = window.setTimeout(() => {
      highlightToHtml(language, code, themeConfig, replacements)
        .then(result => {
          if (cancelled) {
            return
          }

          highlightCache.set(cacheKey, result)
          setHtml(result)
        })
        .catch(error => {
          if (cancelled) {
            return
          }

          console.error('shiki highlight failed; rendering plain code', error)
          setHtml(plainTextHtml(code))
        })
    }, HIGHLIGHT_DELAY_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [cacheKey, code, language, replacements, themeConfig])

  if (html === null) {
    // Keep the same pre/code geometry during the debounce. An empty render
    // collapses every cold code card, then shifts the transcript when color
    // arrives. React escapes the payload; only highlighting uses cached HTML.
    return <PlainShiki code={code} />
  }

  return <div className="rs-root not-prose" dangerouslySetInnerHTML={{ __html: html }} data-testid="shiki-container" />
}

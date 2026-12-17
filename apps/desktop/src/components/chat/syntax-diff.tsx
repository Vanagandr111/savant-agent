'use client'

/**
 * The Shiki-highlighted compact diff body, split out of diff-lines.tsx so the
 * highlighter (shiki-engine and its grammar chunks) loads lazily on first use
 * instead of on the cold-start path. diff-lines.tsx reaches this through
 * `React.lazy` with a plain `DiffBody` fallback.
 */
import { useEffect, useMemo, useState } from 'react'

import { DiffBody, type DiffLine, diffLineTransformer } from '@/components/chat/diff-lines'
import { codeToShikiHtml } from '@/components/chat/shiki-engine'
import { SHIKI_THEME } from '@/components/chat/shiki-highlighter'

export default function SyntaxDiff({ language, lines }: { language: string; lines: DiffLine[] }) {
  const code = useMemo(() => lines.map(line => line.text).join('\n'), [lines])
  const transformers = useMemo(() => [diffLineTransformer(lines.map(line => line.kind))], [lines])
  const [html, setHtml] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false

    setHtml(null)
    codeToShikiHtml(code, { language, themes: SHIKI_THEME, transformers })
      .then(result => {
        if (!cancelled) {
          setHtml(result)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHtml(null)
        }
      })

    return () => {
      cancelled = true
    }
  }, [code, language, transformers])

  // Until Shiki resolves, show the plain colored diff so there's no flash.
  if (html === null) {
    return <DiffBody lines={lines} />
  }

  return <div className="rs-root not-prose" dangerouslySetInnerHTML={{ __html: html }} />
}

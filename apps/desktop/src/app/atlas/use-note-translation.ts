import { useCallback, useEffect, useState } from 'react'

import { getAtlasTranslation, postAtlasNoteTranslate } from '@/api/atlas'

export type TranslationLang = 'en' | 'ru'

export interface NoteTranslationState {
  lang: TranslationLang
  translated: string | null
  loading: boolean
  stale: boolean
  error: string
  choose: (lang: TranslationLang, force?: boolean) => Promise<void>
  refresh: () => Promise<void>
  reset: () => void
}

export function stripFrontmatter(text: string): string {
  return text.replace(/^---\s*\r?\n[\s\S]*?\r?\n---+\s*(?:\r?\n|$)/, '')
}

export function useNoteTranslation(path: string | null | undefined): NoteTranslationState {
  const [lang, setLang] = useState<TranslationLang>('en')
  const [translated, setTranslated] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [stale, setStale] = useState(false)
  const [error, setError] = useState('')

  const reset = useCallback(() => {
    setLang('en')
    setTranslated(null)
    setLoading(false)
    setStale(false)
    setError('')
  }, [])

  useEffect(() => {
    reset()
  }, [path, reset])

  const run = useCallback(
    async (nextLang: TranslationLang, force = false, keepCurrent = false) => {
      if (!path) {
        return
      }
      if (nextLang === 'en') {
        setLang('en')
        setError('')
        return
      }
      setLang('ru')
      setLoading(true)
      setError('')
      try {
        if (!force && !keepCurrent) {
          const cached = await getAtlasTranslation(path, 'ru')
          if (cached.cached && cached.translated) {
            setTranslated(cached.translated)
            setStale(Boolean(cached.stale))
            setLoading(false)
            if (!cached.stale) {
              return
            }
          }
        }
        if (!force && keepCurrent && translated) {
          setStale(false)
        }
        const result = await postAtlasNoteTranslate({ path, lang: 'ru', force })
        setTranslated(result.translated || null)
        setStale(false)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        setLoading(false)
      }
    },
    [path, translated]
  )

  const choose = useCallback(
    async (nextLang: TranslationLang, force = false) => {
      await run(nextLang, force, nextLang === lang && Boolean(translated))
    },
    [lang, run, translated]
  )

  const refresh = useCallback(async () => {
    await run('ru', false, true)
  }, [run])

  return { lang, translated, loading, stale, error, choose, refresh, reset }
}

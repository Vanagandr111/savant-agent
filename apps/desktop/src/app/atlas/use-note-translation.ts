import { useCallback, useEffect, useRef, useState } from 'react'

import { getAtlasTranslation, getAtlasTranslationJob, startAtlasTranslation } from '@/api/atlas'

export type TranslationLang = 'en' | 'ru'

export interface NoteTranslationProgress {
  done: number
  total: number
}

export interface NoteTranslationState {
  lang: TranslationLang
  translated: string | null
  loading: boolean
  stale: boolean
  error: string
  progress: NoteTranslationProgress | null
  choose: (lang: TranslationLang, force?: boolean) => Promise<void>
  refresh: () => Promise<void>
  reset: () => void
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

export function stripFrontmatter(text: string): string {
  return text.replace(/^---\s*\r?\n[\s\S]*?\r?\n---+\s*(?:\r?\n|$)/, '')
}

export function useNoteTranslation(path: string | null | undefined): NoteTranslationState {
  const [lang, setLang] = useState<TranslationLang>('en')
  const [translated, setTranslated] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [stale, setStale] = useState(false)
  const [error, setError] = useState('')
  const [progress, setProgress] = useState<NoteTranslationProgress | null>(null)
  const runIdRef = useRef(0)

  const reset = useCallback(() => {
    runIdRef.current += 1
    setLang('en')
    setTranslated(null)
    setLoading(false)
    setStale(false)
    setError('')
    setProgress(null)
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
        setProgress(null)
        return
      }
      const runId = ++runIdRef.current
      setLang('ru')
      setLoading(true)
      setError('')
      setProgress(null)
      try {
        if (!force && !keepCurrent) {
          const cached = await getAtlasTranslation(path, 'ru')
          if (runId !== runIdRef.current) {
            return
          }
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
        const job = await startAtlasTranslation({ path, lang: 'ru', force })
        let result: Awaited<ReturnType<typeof getAtlasTranslationJob>>['result'] = null
        let lastPartial = ''
        for (;;) {
          if (runId !== runIdRef.current) {
            return
          }
          const state = await getAtlasTranslationJob(job.job_id)
          if (runId !== runIdRef.current) {
            return
          }
          const nextProgress = state.progress
          if (nextProgress) {
            setProgress({ done: nextProgress.done_chunks, total: nextProgress.total_chunks })
            const partial = nextProgress.partial_markdown
            if (partial && partial !== lastPartial) {
              lastPartial = partial
              setTranslated(partial)
            }
          }
          if (state.status === 'done' && state.result) {
            result = state.result
            break
          }
          if (state.status === 'error') {
            throw new Error(state.error || 'Ошибка перевода')
          }
          await sleep(600)
        }
        if (runId !== runIdRef.current) {
          return
        }
        setTranslated(result.translated || null)
        setStale(false)
      } catch (cause) {
        if (runId === runIdRef.current) {
          setError(cause instanceof Error ? cause.message : String(cause))
        }
      } finally {
        if (runId === runIdRef.current) {
          setLoading(false)
          setProgress(null)
        }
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

  return { lang, translated, loading, stale, error, progress, choose, refresh, reset }
}

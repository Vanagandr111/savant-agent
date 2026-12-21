/**
 * Atlas note controller: loading, autosave, 409 conflict, `[[` completion,
 * reviewed toggle, rename/move with link rewriting and delete-to-trash.
 * The UI renders reactive state and actions from this hook.
 */

import {
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState
} from 'react'

import { useI18n } from '@/i18n'

import {
  type AtlasConflict,
  type AtlasLinkSuggestion,
  type AtlasNote,
  type AtlasWriteResult,
  completeAtlasLink,
  getAtlasNote,
  isAtlasConflict,
  patchAtlasReviewed,
  postAtlasDelete,
  postAtlasMove,
  putAtlasNote,
  resolveAtlasLink
} from '@/api/atlas'
import { type EditorMode, headerWithTitle, splitContent } from './note-markdown'

const AUTOSAVE_MS = 1_200
const SUGGESTION_DEBOUNCE_MS = 140

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface AtlasNoteEditorOptions {
  path: string | null
  onOpenPath: (path: string) => void
  /** Refresh the graph/tree after a write. */
  onNoteChanged?: (note: AtlasNote) => void
  /** Close the current note tab after a successful delete-to-trash. */
  onNoteClosed?: (path: string) => void
  /** Update open tabs after rename/move. */
  onNoteMoved?: (from: string, to: string) => void
}

export interface AtlasNoteController {
  note: AtlasNote | null
  loading: boolean
  saving: boolean
  dirty: boolean
  error: string
  flash: string
  linkNotice: string
  mode: EditorMode
  setMode: (mode: EditorMode) => void
  title: string
  setTitle: (title: string) => void
  body: string
  setBody: (body: string) => void
  conflict: AtlasConflict | null
  save: () => Promise<boolean>
  reload: () => Promise<void>
  overwrite: () => Promise<void>
  toggleReviewed: () => Promise<void>
  openWikilink: (target: string) => Promise<void>
  moveOpen: boolean
  setMoveOpen: (open: boolean) => void
  moveTo: string
  setMoveTo: (path: string) => void
  rewriteLinks: boolean
  setRewriteLinks: (rewrite: boolean) => void
  applyMove: () => Promise<void>
  confirmDelete: boolean
  setConfirmDelete: (confirm: boolean) => void
  applyDelete: () => Promise<void>
  suggestions: AtlasLinkSuggestion[]
  linkQuery: string | null
  activeSuggestion: number
  insertSuggestion: (suggestion: AtlasLinkSuggestion) => void
  handleEditorKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void
  updateLinkQuery: () => void
  textareaRef: RefObject<HTMLTextAreaElement | null>
}

export function useAtlasNoteEditor({
  path,
  onOpenPath,
  onNoteChanged,
  onNoteClosed,
  onNoteMoved
}: AtlasNoteEditorOptions): AtlasNoteController {
  const { t } = useI18n()
  const copy = t.atlas
  const [note, setNote] = useState<AtlasNote | null>(null)
  const [header, setHeader] = useState('')
  const [body, setBody] = useState('')
  const [bodyOriginal, setBodyOriginal] = useState('')
  const [title, setTitle] = useState('')
  const [titleOriginal, setTitleOriginal] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [flash, setFlash] = useState('')
  const [error, setError] = useState('')
  const [mode, setMode] = useState<EditorMode>('preview')
  const [conflict, setConflict] = useState<AtlasConflict | null>(null)
  const [suggestions, setSuggestions] = useState<AtlasLinkSuggestion[]>([])
  const [linkQuery, setLinkQuery] = useState<string | null>(null)
  const [activeSuggestion, setActiveSuggestion] = useState(0)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveTo, setMoveTo] = useState('')
  const [rewriteLinks, setRewriteLinks] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [linkNotice, setLinkNotice] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const flashTimer = useRef<number | null>(null)

  const dirty = Boolean(note && (body !== bodyOriginal || title !== titleOriginal))

  const applyNote = useCallback((result: AtlasNote) => {
    setNote(result)
    if (typeof result.content === 'string') {
      const parts = splitContent(result.content)
      setHeader(parts.header)
      setBody(parts.body)
      setBodyOriginal(parts.body)
    }
    setTitle(result.title ?? '')
    setTitleOriginal(result.title ?? '')
    setMoveTo(result.path)
    setConflict(null)
  }, [])

  useEffect(() => {
    if (!path) {
      setNote(null)
      setHeader('')
      setBody('')
      setBodyOriginal('')
      setTitle('')
      setTitleOriginal('')
      setError('')
      setConflict(null)
      setMoveOpen(false)
      setConfirmDelete(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setConflict(null)
    setNote(null)
    setMoveOpen(false)
    setConfirmDelete(false)
    getAtlasNote(path)
      .then(result => {
        if (!cancelled) {
          applyNote(result)
        }
      })
      .catch(reason => {
        if (!cancelled) {
          setError(`${copy.errorPrefix}: ${errorText(reason)}`)
          setNote(null)
          setBody('')
          setBodyOriginal('')
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [path, copy.errorPrefix, applyNote])

  useEffect(
    () => () => {
      if (flashTimer.current) {
        window.clearTimeout(flashTimer.current)
      }
    },
    []
  )

  const showFlash = useCallback((message: string) => {
    setFlash(message)
    if (flashTimer.current) {
      window.clearTimeout(flashTimer.current)
    }
    flashTimer.current = window.setTimeout(() => setFlash(''), 2_400)
  }, [])

  const runWrite = useCallback(
    async (write: () => Promise<AtlasWriteResult>): Promise<boolean> => {
      setSaving(true)
      setError('')
      try {
        const result = await write()
        if (isAtlasConflict(result)) {
          setConflict(result)
          return false
        }
        applyNote(result)
        onNoteChanged?.(result)
        return true
      } catch (reason) {
        setError(`${copy.errorPrefix}: ${errorText(reason)}`)
        return false
      } finally {
        setSaving(false)
      }
    },
    [applyNote, copy.errorPrefix, onNoteChanged]
  )

  const buildContent = useCallback(() => {
    let nextHeader = header
    if (title !== titleOriginal) {
      nextHeader = headerWithTitle(header, title)
    }
    if (!nextHeader && title !== titleOriginal) {
      nextHeader = headerWithTitle('', title)
    }
    return `${nextHeader}${body}`
  }, [body, header, title, titleOriginal])

  const save = useCallback(async (): Promise<boolean> => {
    if (!note || saving || !dirty) {
      return Boolean(note) && !dirty
    }
    const ok = await runWrite(() => putAtlasNote(note.path, buildContent(), note.version))
    if (ok) {
      showFlash(copy.saved)
    }
    return ok
  }, [note, saving, dirty, runWrite, buildContent, copy.saved, showFlash])

  useEffect(() => {
    if (!note || !dirty || conflict || saving) {
      return
    }
    const timer = window.setTimeout(() => {
      void save()
    }, AUTOSAVE_MS)
    return () => window.clearTimeout(timer)
  }, [body, title, dirty, conflict, saving, note, save])

  const updateLinkQuery = useCallback(() => {
    const element = textareaRef.current
    if (!element || mode === 'preview') {
      setLinkQuery(null)
      setSuggestions([])
      return
    }
    const head = body.slice(0, element.selectionStart ?? body.length)
    const match = /\[\[([^[\]\n|#]*)$/.exec(head)
    setLinkQuery(match ? match[1] : null)
  }, [body, mode])

  useEffect(() => {
    if (mode === 'preview') {
      setLinkQuery(null)
      setSuggestions([])
    }
  }, [mode])

  useEffect(() => {
    if (linkQuery === null) {
      setSuggestions([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      completeAtlasLink(linkQuery, { core: note?.core === '_core' ? undefined : note?.core, limit: 12 })
        .then(result => {
          if (!cancelled) {
            setSuggestions(result.suggestions ?? [])
            setActiveSuggestion(0)
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSuggestions([])
          }
        })
    }, SUGGESTION_DEBOUNCE_MS)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [linkQuery, note?.core])

  const insertSuggestion = (suggestion: AtlasLinkSuggestion) => {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? body.length
    const head = body.slice(0, caret)
    const match = /\[\[([^[\]\n|#]*)$/.exec(head)
    const start = match ? caret - match[0].length : caret
    const insert = `[[${suggestion.target}]]`
    setBody(`${body.slice(0, start)}${insert}${body.slice(caret)}`)
    setSuggestions([])
    setLinkQuery(null)
    window.setTimeout(() => {
      const position = start + insert.length
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(position, position)
    }, 0)
  }

  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (linkQuery !== null && suggestions.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setActiveSuggestion(index => (index + 1) % suggestions.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setActiveSuggestion(index => (index - 1 + suggestions.length) % suggestions.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const chosen = suggestions[activeSuggestion]
        if (chosen) {
          insertSuggestion(chosen)
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setSuggestions([])
        setLinkQuery(null)
        return
      }
    }
    if (event.key === 'Escape') {
      setLinkNotice('')
    }
  }

  const toggleReviewed = async () => {
    if (!note) {
      return
    }
    const next = !note.reviewed
    const result = await runWrite(() => patchAtlasReviewed(note.path, next, note.version))
    if (result) {
      showFlash(next ? copy.reviewedOn : copy.reviewedOff)
    }
  }

  const applyMove = async () => {
    if (!note || !moveTo.trim() || moveTo.trim() === note.path) {
      return
    }
    const from = note.path
    const to = moveTo.trim()
    const ok = await runWrite(() =>
      postAtlasMove({ path: from, new_path: to, expected_version: note.version, rewrite_links: rewriteLinks })
    )
    if (ok) {
      setMoveOpen(false)
      showFlash(copy.saved)
      onNoteMoved?.(from, to)
      onOpenPath(to)
    }
  }

  const applyDelete = async () => {
    if (!note) {
      return
    }
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    const removedPath = note.path
    setSaving(true)
    setError('')
    try {
      const result = await postAtlasDelete({ path: removedPath, confirmed: true, expected_version: note.version })
      if (isAtlasConflict(result)) {
        setConflict(result)
        return
      }
      onNoteClosed?.(removedPath)
      onOpenPath('')
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setSaving(false)
    }
  }

  const openWikilink = async (target: string) => {
    if (!note) {
      return
    }
    try {
      const result = await resolveAtlasLink(target, note.path)
      if (result.resolved && result.path) {
        setLinkNotice('')
        onOpenPath(result.path)
      } else {
        setLinkNotice(`${copy.unresolved}: ${target}`)
      }
    } catch (reason) {
      setLinkNotice(`${copy.errorPrefix}: ${errorText(reason)}`)
    }
  }

  const reload = async () => {
    if (!note) {
      return
    }
    try {
      const fresh = await getAtlasNote(note.path)
      applyNote(fresh)
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${errorText(reason)}`)
    }
  }

  const overwrite = async () => {
    if (!note || !conflict) {
      return
    }
    const ok = await runWrite(() => putAtlasNote(note.path, buildContent(), conflict.server_version))
    if (ok) {
      showFlash(copy.saved)
    }
  }

  return {
    note,
    loading,
    saving,
    dirty,
    error,
    flash,
    linkNotice,
    mode,
    setMode,
    title,
    setTitle,
    body,
    setBody,
    conflict,
    save,
    reload,
    overwrite,
    toggleReviewed,
    openWikilink,
    moveOpen,
    setMoveOpen,
    moveTo,
    setMoveTo,
    rewriteLinks,
    setRewriteLinks,
    applyMove,
    confirmDelete,
    setConfirmDelete,
    applyDelete,
    suggestions,
    linkQuery,
    activeSuggestion,
    insertSuggestion,
    handleEditorKeyDown,
    updateLinkQuery,
    textareaRef
  }
}

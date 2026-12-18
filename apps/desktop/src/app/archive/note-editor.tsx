/**
 * Archive note editor: Edit / Split / Preview, autosave with an unsaved
 * indicator, a 409 conflict banner (reload vs overwrite), `[[` completion
 * through `complete-link`, clickable wikilinks through `resolve-link`,
 * breadcrumbs, the reviewed toggle, rename/move with incoming-link rewriting,
 * delete-to-trash and the backlinks/outlinks panel.
 *
 * Editor/wikilink UX adapts brain-graph (MIT, PIR8-Software/hermes-brain-graph),
 * implemented natively for Savant.
 */

import {
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import {
  type ArchiveConflict,
  type ArchiveCoreMeta,
  type ArchiveLinkSuggestion,
  type ArchiveNote,
  type ArchiveWriteResult,
  completeArchiveLink,
  getArchiveNote,
  isArchiveConflict,
  patchArchiveReviewed,
  postArchiveDelete,
  postArchiveMove,
  postArchiveNote,
  putArchiveNote,
  resolveArchiveLink
} from './api'

type EditorMode = 'edit' | 'split' | 'preview'

interface ArchiveNoteEditorProps {
  path: string | null
  cores: ArchiveCoreMeta[]
  onOpenPath: (path: string) => void
  onFocusCore: (core: string) => void
  /** Lets the page refresh the graph after a write. */
  onNoteChanged?: (note: ArchiveNote) => void
}

const AUTOSAVE_MS = 1_200
const SUGGESTION_DEBOUNCE_MS = 140

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ── Preview rendering (pure) ────────────────────────────────────────────────

export type PreviewBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; code: string }

/** Minimal Markdown block parser — enough for reading a note, never a renderer. */
export function parseMarkdown(source: string): PreviewBlock[] {
  const blocks: PreviewBlock[] = []
  const lines = (source || '').split('\n')
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  let quote: string[] = []
  let code: string[] | null = null

  const flushParagraph = () => {
    if (paragraph.length) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
      paragraph = []
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push({ kind: 'list', ordered: list.ordered, items: list.items })
      list = null
    }
  }
  const flushQuote = () => {
    if (quote.length) {
      blocks.push({ kind: 'quote', text: quote.join(' ') })
      quote = []
    }
  }

  for (const raw of lines) {
    if (code) {
      if (raw.trimStart().startsWith('```')) {
        blocks.push({ kind: 'code', code: code.join('\n') })
        code = null
      } else {
        code.push(raw)
      }
      continue
    }
    const trimmed = raw.trim()
    if (trimmed.startsWith('```')) {
      flushParagraph()
      flushList()
      flushQuote()
      code = []
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed)
    if (heading) {
      flushParagraph()
      flushList()
      flushQuote()
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! })
      continue
    }
    const ordered = /^\d+[.)]\s+(.*)$/.exec(trimmed)
    const bullet = /^[-*]\s+(.*)$/.exec(trimmed)
    if (ordered || bullet) {
      flushParagraph()
      flushQuote()
      const item = (ordered ?? bullet)![1]!
      const kind = Boolean(ordered)
      if (!list || list.ordered !== kind) {
        flushList()
        list = { ordered: Boolean(ordered), items: [] }
      }
      list.items.push(item)
      continue
    }
    if (trimmed.startsWith('>')) {
      flushParagraph()
      flushList()
      quote.push(trimmed.replace(/^>\s?/, ''))
      continue
    }
    if (!trimmed) {
      flushParagraph()
      flushList()
      flushQuote()
      continue
    }
    flushList()
    flushQuote()
    paragraph.push(trimmed)
  }

  if (code) {
    blocks.push({ kind: 'code', code: code.join('\n') })
  }
  flushParagraph()
  flushList()
  flushQuote()
  return blocks
}

const INLINE_RE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[[^\]]+\]\([^)\s]+\))|(\[\[[^\[\]\n]+\]\])/g

/** Inline spans → nodes; wikilinks become buttons the caller wires up. */
function renderInline(
  text: string,
  keyPrefix: string,
  onWikilink: (target: string) => void
): ReactNode[] {
  const nodes: ReactNode[] = []
  let cursor = 0
  let index = 0
  INLINE_RE.lastIndex = 0
  let match = INLINE_RE.exec(text)
  while (match) {
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index))
    }
    const token = match[0]
    const key = `${keyPrefix}-${index++}`
    if (token.startsWith('`')) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>)
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    } else if (token.startsWith('*')) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>)
    } else if (token.startsWith('[[')) {
      const inner = token.slice(2, -2)
      const target = inner.split('|')[0]!.split('#')[0]!.trim()
      const label = inner.includes('|') ? inner.split('|')[1]!.trim() : target
      nodes.push(
        <button className='archive-wikilink' key={key} onClick={() => onWikilink(target)} type='button'>
          {label}
        </button>
      )
    } else {
      const parsed = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token)
      nodes.push(
        <a href={parsed?.[2] ?? '#'} key={key} rel='noreferrer noopener' target='_blank'>
          {parsed?.[1] ?? token}
        </a>
      )
    }
    cursor = match.index + token.length
    match = INLINE_RE.exec(text)
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor))
  }
  return nodes
}

// ── Component ───────────────────────────────────────────────────────────────

export function ArchiveNoteEditor({
  path,
  cores,
  onOpenPath,
  onFocusCore,
  onNoteChanged
}: ArchiveNoteEditorProps) {
  const { t } = useI18n()
  const copy = t.archive
  const [note, setNote] = useState<ArchiveNote | null>(null)
  const [draft, setDraft] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [flash, setFlash] = useState('')
  const [error, setError] = useState('')
  const [mode, setMode] = useState<EditorMode>('edit')
  const [conflict, setConflict] = useState<ArchiveConflict | null>(null)
  const [suggestions, setSuggestions] = useState<ArchiveLinkSuggestion[]>([])
  const [linkQuery, setLinkQuery] = useState<string | null>(null)
  const [activeSuggestion, setActiveSuggestion] = useState(0)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveTo, setMoveTo] = useState('')
  const [rewriteLinks, setRewriteLinks] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [linkNotice, setLinkNotice] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const flashTimer = useRef<number | null>(null)

  const dirty = Boolean(note && draft !== note.content)

  useEffect(() => {
    if (!path) {
      setNote(null)
      setDraft('')
      setError('')
      setConflict(null)
      return
    }
    let cancelled = false
    setLoading(true)
    setError('')
    setConflict(null)
    getArchiveNote(path)
      .then(result => {
        if (cancelled) {
          return
        }
        setNote(result)
        setDraft(result.content)
        setMoveTo(result.path)
        setConfirmDelete(false)
        setMoveOpen(false)
      })
      .catch(reason => {
        if (!cancelled) {
          setError(`${copy.errorPrefix}: ${errorText(reason)}`)
          setNote(null)
          setDraft('')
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
  }, [path, copy.errorPrefix])

  useEffect(
    () => () => {
      if (flashTimer.current) {
        window.clearTimeout(flashTimer.current)
      }
    },
    []
  )

  const showFlash = (message: string) => {
    setFlash(message)
    if (flashTimer.current) {
      window.clearTimeout(flashTimer.current)
    }
    flashTimer.current = window.setTimeout(() => setFlash(''), 2_400)
  }

  const runWrite = async (write: () => Promise<ArchiveWriteResult>): Promise<boolean> => {
    setSaving(true)
    setError('')
    try {
      const result = await write()
      if (isArchiveConflict(result)) {
        setConflict(result)
        return false
      }
      setNote(result)
      setDraft(result.content)
      setConflict(null)
      onNoteChanged?.(result)
      return true
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${errorText(reason)}`)
      return false
    } finally {
      setSaving(false)
    }
  }

  const save = async (): Promise<boolean> => {
    if (!note || saving || !dirty) {
      return Boolean(note) && !dirty
    }
    const ok = await runWrite(() => putArchiveNote(note.path, draft, note.version))
    if (ok) {
      showFlash(copy.saved)
    }
    return ok
  }

  // Autosave: one debounced write per pause in typing, never while a conflict
  // waits for the user's reload/overwrite decision.
  useEffect(() => {
    if (!note || !dirty || conflict || saving) {
      return
    }
    const timer = window.setTimeout(() => {
      void save()
    }, AUTOSAVE_MS)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- save reads the latest draft/note through this effect's re-run
  }, [draft, dirty, conflict, saving, note])

  // `[[` completion follows the caret.
  useEffect(() => {
    const element = textareaRef.current
    if (!element || mode === 'preview') {
      setLinkQuery(null)
      setSuggestions([])
      return
    }
    const head = draft.slice(0, element.selectionStart ?? draft.length)
    const match = /\[\[([^\[\]\n|#]*)$/.exec(head)
    const query = match ? match[1] : null
    setLinkQuery(query)
    if (query === null) {
      setSuggestions([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      completeArchiveLink(query, { core: note?.core === '_core' ? undefined : note?.core, limit: 12 })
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
  }, [draft, mode, note?.core])

  const insertSuggestion = (suggestion: ArchiveLinkSuggestion) => {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? draft.length
    const head = draft.slice(0, caret)
    const match = /\[\[([^\[\]\n|#]*)$/.exec(head)
    const start = match ? caret - match[0].length : caret
    const insert = `[[${suggestion.target}]]`
    const next = draft.slice(0, start) + insert + draft.slice(caret)
    setDraft(next)
    setSuggestions([])
    setLinkQuery(null)
    window.setTimeout(() => {
      const position = start + insert.length
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(position, position)
    }, 0)
  }

  const handleEditorKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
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
    const result = await runWrite(() => patchArchiveReviewed(note.path, next, note.version))
    if (result) {
      showFlash(next ? copy.reviewedOn : copy.reviewedOff)
    }
  }

  const applyMove = async () => {
    if (!note || !moveTo.trim() || moveTo.trim() === note.path) {
      return
    }
    const ok = await runWrite(() =>
      postArchiveMove({ path: note.path, new_path: moveTo.trim(), expected_version: note.version, rewrite_links: rewriteLinks })
    )
    if (ok) {
      setMoveOpen(false)
      showFlash(copy.saved)
      onOpenPath(moveTo.trim())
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
    const ok = await runWrite(() => postArchiveDelete({ path: note.path, confirmed: true, expected_version: note.version }))
    if (ok) {
      onOpenPath('')
    }
  }

  const openWikilink = async (target: string) => {
    if (!note) {
      return
    }
    try {
      const result = await resolveArchiveLink(target, note.path)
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
      const fresh = await getArchiveNote(note.path)
      setNote(fresh)
      setDraft(fresh.content)
      setConflict(null)
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${errorText(reason)}`)
    }
  }

  const overwrite = async () => {
    if (!note || !conflict) {
      return
    }
    const ok = await runWrite(() => putArchiveNote(note.path, draft, conflict.server_version))
    if (ok) {
      showFlash(copy.saved)
    }
  }

  const crumbs = useMemo(() => (note ? note.path.split('/').filter(Boolean) : []), [note?.path])

  if (!path) {
    return <ArchiveNewNoteForm cores={cores} onCreated={created => onOpenPath(created.path)} />
  }

  if (loading && !note) {
    return <div className='archive-panel-empty'>{copy.loading}</div>
  }

  if (!note) {
    return <div className='archive-panel-empty'>{error || copy.emptyNote}</div>
  }

  const preview = parseMarkdown(draft)

  return (
    <div className='archive-editor' data-slot='archive-note-editor'>
      <nav aria-label={copy.breadcrumbLabel} className='archive-crumbs'>
        {crumbs.map((segment, index) => {
          const isLast = index === crumbs.length - 1
          const isFirst = index === 0
          return (
            <span className='archive-crumb' key={`${segment}-${index}`}>
              {index > 0 && <span aria-hidden className='archive-crumb-sep'>/</span>}
              {isFirst ? (
                <button onClick={() => onFocusCore(segment)} type='button'>
                  {segment}
                </button>
              ) : (
                <span className={isLast ? 'is-current' : undefined}>{segment}</span>
              )}
            </span>
          )
        })}
      </nav>

      <div className='archive-note-head'>
        <div className='archive-note-title-row'>
          <h2>{note.title || note.path}</h2>
          <Tip label={note.reviewed ? copy.reviewedOn : copy.reviewedOff} side='top'>
            <button
              aria-checked={note.reviewed}
              aria-label={copy.reviewed}
              className={cn('archive-switch', note.reviewed && 'is-on')}
              onClick={() => void toggleReviewed()}
              role='switch'
              type='button'
            >
              <i />
            </button>
          </Tip>
        </div>
        <div className='archive-note-meta'>
          <span className='archive-chip'>{note.core}</span>
          <span className='archive-chip'>{note.category}</span>
          <span className={cn('archive-save-state', dirty && 'is-dirty')}>
            {saving ? copy.saving : dirty ? copy.unsaved : copy.saved}
          </span>
        </div>
      </div>

      {conflict && (
        <div className='archive-conflict' data-slot='archive-conflict' role='alert'>
          <span>{copy.conflictTitle}</span>
          <div className='archive-conflict-actions'>
            <button onClick={() => void reload()} type='button'>
              {copy.reload}
            </button>
            <button className='is-danger' onClick={() => void overwrite()} type='button'>
              {copy.overwrite}
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className='archive-error' role='alert'>
          {error}
        </div>
      )}
      {linkNotice && (
        <div className='archive-notice' role='status'>
          {linkNotice}
        </div>
      )}

      <div className='archive-mode-row'>
        {(
          [
            ['edit', copy.edit],
            ['split', copy.split],
            ['preview', copy.preview]
          ] as const
        ).map(([key, label]) => (
          <button
            aria-pressed={mode === key}
            className={cn('archive-mode-btn', mode === key && 'is-active')}
            key={key}
            onClick={() => setMode(key)}
            type='button'
          >
            {label}
          </button>
        ))}
        <span className='archive-spacer' />
        <span className='archive-flash'>{flash}</span>
      </div>

      <div className={cn('archive-editor-body', mode === 'split' && 'is-split')}>
        {(mode === 'edit' || mode === 'split') && (
          <div className='archive-editor-field'>
            <textarea
              aria-label={copy.bodyField}
              className='archive-textarea'
              onChange={event => setDraft(event.target.value)}
              onKeyDown={handleEditorKeyDown}
              onKeyUp={event => {
                const element = event.currentTarget
                const head = draft.slice(0, element.selectionStart ?? draft.length)
                if (!/\[\[([^\[\]\n|#]*)$/.test(head) && linkQuery !== null) {
                  setLinkQuery(null)
                  setSuggestions([])
                }
              }}
              ref={textareaRef}
              spellCheck={false}
              value={draft}
            />
            {linkQuery !== null && suggestions.length > 0 && (
              <div className='archive-suggest' data-slot='archive-link-suggest'>
                <div className='archive-suggest-label'>{copy.wikilinks}</div>
                {suggestions.map((suggestion, index) => (
                  <button
                    className={cn(index === activeSuggestion && 'is-active')}
                    key={suggestion.path}
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => insertSuggestion(suggestion)}
                    onMouseEnter={() => setActiveSuggestion(index)}
                    type='button'
                  >
                    <span>{suggestion.title || suggestion.target}</span>
                    <code>{suggestion.target}</code>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {(mode === 'preview' || mode === 'split') && (
          <div className='archive-preview' data-slot='archive-preview'>
            {preview.length === 0 && <div className='archive-muted'>{copy.emptyPreview}</div>}
            {preview.map((block, index) => {
              const key = `block-${index}`
              if (block.kind === 'heading') {
                const Tag = (`h${Math.min(6, block.level + 1)}` as unknown) as 'h3'
                return <Tag key={key}>{renderInline(block.text, key, target => void openWikilink(target))}</Tag>
              }
              if (block.kind === 'code') {
                return <pre key={key}>{block.code}</pre>
              }
              if (block.kind === 'quote') {
                return <blockquote key={key}>{renderInline(block.text, key, target => void openWikilink(target))}</blockquote>
              }
              if (block.kind === 'list') {
                const items = block.items.map((item, itemIndex) => (
                  <li key={`${key}-${itemIndex}`}>{renderInline(item, `${key}-${itemIndex}`, target => void openWikilink(target))}</li>
                ))
                return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>
              }
              return <p key={key}>{renderInline(block.text, key, target => void openWikilink(target))}</p>
            })}
          </div>
        )}
      </div>

      <div className='archive-editor-actions'>
        <button className='archive-btn is-primary' disabled={saving || !dirty} onClick={() => void save()} type='button'>
          {saving ? copy.saving : copy.save}
        </button>
        <button className='archive-btn' onClick={() => setMoveOpen(value => !value)} type='button'>
          {copy.move}
        </button>
        <button
          className={cn('archive-btn', confirmDelete && 'is-danger')}
          onClick={() => void applyDelete()}
          type='button'
        >
          {confirmDelete ? copy.deleteConfirm : copy.delete}
        </button>
      </div>

      {moveOpen && (
        <div className='archive-move' data-slot='archive-move'>
          <label>
            <span>{copy.move}</span>
            <input
              aria-label={copy.move}
              onChange={event => setMoveTo(event.target.value)}
              placeholder={copy.movePlaceholder}
              value={moveTo}
            />
          </label>
          <label className='archive-check'>
            <input checked={rewriteLinks} onChange={event => setRewriteLinks(event.target.checked)} type='checkbox' />
            {copy.rewriteLinks}
          </label>
          <button className='archive-btn' disabled={moveTo.trim() === note.path} onClick={() => void applyMove()} type='button'>
            {copy.save}
          </button>
        </div>
      )}

      <div className='archive-links'>
        <section>
          <h3>
            {copy.backlinks} <em>{note.backlinks.length}</em>
          </h3>
          {note.backlinks.length === 0 ? (
            <div className='archive-muted'>{copy.noEntries}</div>
          ) : (
            note.backlinks.map(item => (
              <button className='archive-link-row' key={item.path} onClick={() => onOpenPath(item.path)} type='button'>
                {item.title || item.path}
              </button>
            ))
          )}
        </section>
        <section>
          <h3>
            {copy.outlinks} <em>{note.outlinks.length}</em>
          </h3>
          {note.outlinks.length === 0 ? (
            <div className='archive-muted'>{copy.noEntries}</div>
          ) : (
            note.outlinks.map((item, index) => (
              <button
                className={cn('archive-link-row', !item.resolved && 'is-unresolved')}
                disabled={!item.path}
                key={`${item.raw || index}`}
                onClick={() => item.path && onOpenPath(item.path)}
                type='button'
              >
                {item.raw || item.path}
                {!item.resolved && <em> · {copy.unresolved}</em>}
              </button>
            ))
          )}
        </section>
      </div>
    </div>
  )
}

// ── Creation form (the editor's empty state) ────────────────────────────────

const CATEGORIES = ['entities', 'decisions', 'gotchas', 'concepts', 'patterns', 'identity'] as const

function ArchiveNewNoteForm({
  cores,
  onCreated
}: {
  cores: ArchiveCoreMeta[]
  onCreated: (note: ArchiveNote) => void
}) {
  const { t } = useI18n()
  const copy = t.archive
  const [core, setCore] = useState('_core')
  const [category, setCategory] = useState<(typeof CATEGORIES)[number]>('patterns')
  const [slug, setSlug] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const categoryOptions = CATEGORIES.filter(key =>
    core === '_core' ? key === 'patterns' || key === 'identity' : key !== 'patterns' && key !== 'identity'
  )

  const submit = async () => {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      const created = await postArchiveNote({ core, category, slug: slug.trim(), title: title.trim(), body })
      onCreated(created)
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${errorText(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className='archive-new-note' data-slot='archive-new-note'>
      <p className='archive-muted'>{copy.emptyNote}</p>
      <h2>{copy.newNote}</h2>
      <label>
        <span>{copy.core}</span>
        <select onChange={event => setCore(event.target.value)} value={core}>
          {cores.map(item => (
            <option key={item.slug} value={item.slug}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>{copy.category}</span>
        <select onChange={event => setCategory(event.target.value as (typeof CATEGORIES)[number])} value={category}>
          {categoryOptions.map(key => (
            <option key={key} value={key}>
              {copy.categories[key]}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>{copy.slug}</span>
        <input onChange={event => setSlug(event.target.value)} value={slug} />
      </label>
      <label>
        <span>{copy.titleField}</span>
        <input onChange={event => setTitle(event.target.value)} value={title} />
      </label>
      <label>
        <span>{copy.bodyField}</span>
        <textarea className='archive-textarea is-short' onChange={event => setBody(event.target.value)} value={body} />
      </label>
      {error && (
        <div className='archive-error' role='alert'>
          {error}
        </div>
      )}
      <div className='archive-editor-actions'>
        <button
          className='archive-btn is-primary'
          disabled={busy || !slug.trim() || !title.trim() || !body.trim()}
          onClick={() => void submit()}
          type='button'
        >
          {copy.create}
        </button>
      </div>
    </div>
  )
}

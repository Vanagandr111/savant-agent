/**
 * Archive note editor: Markdown edit / split / preview, clickable [[wikilinks]],
 * breadcrumb, reviewed toggle, autosave with dirty state and 409 conflict banner,
 * wikilink autocomplete (arrows/Enter/Esc), rename/move with link rewrite,
 * delete to trash, backlinks/outlinks, validated note creation.
 *
 * UX patterns adapted from brain-graph (MIT, PIR8-Software/hermes-brain-graph).
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

import {
  type ArchiveLinkSuggestion,
  type ArchiveNote,
  completeArchiveLink,
  createArchiveNote,
  deleteArchiveNote,
  getArchiveNote,
  moveArchiveNote,
  resolveArchiveLink,
  saveArchiveNote,
  toggleArchiveReviewed
} from '@/api/archive'
import type { ArchiveTranslations } from '@/i18n/types_archive'

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isConflict(error: unknown): boolean {
  const text = errorText(error).toLowerCase()
  return text.includes('409') || text.includes('conflict')
}

const WIKI_SOURCE = '\\[\\[([^\\[\\]|#]+)(?:#[^\\]|]+)?(?:\\|([^\\]]+))?\\]\\]'
const INLINE_SOURCE = '(`[^`]+`|\\*\\*[^*]+\\*\\*|\\*[^*\\n]+\\*|\\[[^\\]]+\\]\\([^)]+\\))'
const HEADING_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const

function MarkdownPreview({
  content,
  onWikiClick,
  copy
}: {
  content: string
  onWikiClick: (target: string) => void
  copy: ArchiveTranslations
}) {
  const lines = content.split(/\r?\n/)
  const blocks: ReactNode[] = []
  let i = 0
  let key = 0

  const renderInline = (text: string): ReactNode[] => {
    const out: ReactNode[] = []
    let cursor = 0
    const regex = new RegExp(`${WIKI_SOURCE}|${INLINE_SOURCE}`, 'g')
    let match: RegExpExecArray | null
    while ((match = regex.exec(text)) !== null) {
      if (match.index > cursor) out.push(text.slice(cursor, match.index))
      if (match[1] !== undefined) {
        const target = match[1].trim()
        const alias = match[2] || target
        out.push(
          <button
            className='archive-wikilink'
            key={`w-${key++}`}
            onClick={() => onWikiClick(target)}
            title={`${copy.wikilinks}: ${target}`}
            type='button'
          >
            {alias}
          </button>
        )
      } else {
        const token = match[0]
        if (token.startsWith('`')) {
          out.push(<code key={`c-${key++}`}>{token.slice(1, -1)}</code>)
        } else if (token.startsWith('**')) {
          out.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>)
        } else if (token.startsWith('*')) {
          out.push(<em key={`i-${key++}`}>{token.slice(1, -1)}</em>)
        } else {
          const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token)
          if (link) {
            out.push(
              <a href={link[2]} key={`a-${key++}`} rel='noreferrer' target='_blank'>
                {link[1]}
              </a>
            )
          } else {
            out.push(token)
          }
        }
      }
      cursor = match.index + match[0].length
    }
    if (cursor < text.length) out.push(text.slice(cursor))
    return out
  }

  while (i < lines.length) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      const buf: string[] = []
      i += 1
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        buf.push(lines[i])
        i += 1
      }
      i += 1
      blocks.push(
        <pre className='archive-md-code' key={`pre-${key++}`}>
          <code>{buf.join('\n')}</code>
        </pre>
      )
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const Tag = HEADING_TAGS[Math.min(6, heading[1].length) - 1]
      blocks.push(<Tag key={`h-${key++}`}>{renderInline(heading[2])}</Tag>)
      i += 1
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: ReactNode[] = []
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(<li key={`li-${key++}`}>{renderInline(lines[i].replace(/^\s*[-*+]\s+/, ''))}</li>)
        i += 1
      }
      blocks.push(<ul key={`ul-${key++}`}>{items}</ul>)
      continue
    }
    if (/^\s*>\s?/.test(line)) {
      blocks.push(<blockquote key={`q-${key++}`}>{renderInline(line.replace(/^\s*>\s?/, ''))}</blockquote>)
      i += 1
      continue
    }
    if (line.trim() === '') {
      i += 1
      continue
    }
    blocks.push(<p key={`p-${key++}`}>{renderInline(line)}</p>)
    i += 1
  }

  return (
    <div className='archive-md-preview' data-slot='archive-preview'>
      {blocks.length > 0 ? blocks : <div className='archive-muted'>{copy.noEntries}</div>}
    </div>
  )
}

export function ArchiveNoteEditor({
  note,
  copy,
  onSaved,
  onOpenPath,
  onError
}: {
  note: ArchiveNote | null
  copy: ArchiveTranslations
  onSaved: (next: ArchiveNote) => void
  onOpenPath: (path: string) => void
  onError: (message: string) => void
}) {
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const [newPath, setNewPath] = useState('')
  const [rewriteLinks, setRewriteLinks] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [linkQuery, setLinkQuery] = useState<string | null>(null)
  const [suggestions, setSuggestions] = useState<ArchiveLinkSuggestion[]>([])
  const [activeSuggestion, setActiveSuggestion] = useState(0)
  const [editorView, setEditorView] = useState<'edit' | 'split' | 'preview'>('split')
  const [conflict, setConflict] = useState(false)
  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const statusTimer = useRef<number | null>(null)
  const saveRef = useRef<(quiet?: boolean) => void>(() => {})

  useEffect(() => {
    setDraft(note?.content || '')
    setNewPath(note?.path || '')
    setConfirmDelete(false)
    setSuggestions([])
    setLinkQuery(null)
    setActiveSuggestion(0)
    setStatus('')
    setConflict(false)
  }, [note?.path, note?.version])

  useEffect(() => {
    if (!linkQuery) {
      setSuggestions([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      completeArchiveLink(linkQuery, note?.core === '_core' ? undefined : note?.core)
        .then(result => {
          if (!cancelled) {
            setSuggestions((result.suggestions || []).slice(0, 10))
            setActiveSuggestion(0)
          }
        })
        .catch(() => {
          if (!cancelled) setSuggestions([])
        })
    }, 140)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [linkQuery, note?.core])

  useEffect(() => () => {
    if (statusTimer.current) window.clearTimeout(statusTimer.current)
  }, [])

  const dirty = Boolean(note && draft !== note.content)

  const flash = useCallback((message: string) => {
    setStatus(message)
    if (statusTimer.current) window.clearTimeout(statusTimer.current)
    statusTimer.current = window.setTimeout(() => setStatus(''), 2400)
  }, [])

  const handleSave = useCallback(async (quiet = false) => {
    if (!note || saving) return
    setSaving(true)
    if (!quiet) setStatus(copy.saving)
    try {
      const saved = await saveArchiveNote(note.path, draft, note.version)
      setConflict(false)
      onSaved(saved)
      flash(copy.saved)
    } catch (error) {
      if (isConflict(error)) {
        setConflict(true)
        setStatus('')
        return
      }
      onError(`${copy.errorPrefix}: ${errorText(error)}`)
      setStatus('')
    } finally {
      setSaving(false)
    }
  }, [copy.errorPrefix, copy.saving, copy.saved, draft, flash, note, onError, onSaved, saving])

  saveRef.current = (quiet = true) => { void handleSave(quiet) }

  useEffect(() => {
    if (!note || !dirty || saving || conflict) return
    const timer = window.setTimeout(() => {
      saveRef.current(true)
    }, 1600)
    return () => window.clearTimeout(timer)
  }, [conflict, dirty, draft, note?.path, saving])

  const reloadNote = async () => {
    if (!note) return
    try {
      const fresh = await getArchiveNote(note.path)
      setConflict(false)
      setDraft(fresh.content)
      onSaved(fresh)
      flash(copy.reload)
    } catch (error) {
      onError(`${copy.errorPrefix}: ${errorText(error)}`)
    }
  }

  const overwriteNote = async () => {
    if (!note) return
    setSaving(true)
    try {
      const fresh = await getArchiveNote(note.path)
      const saved = await saveArchiveNote(note.path, draft, fresh.version)
      setConflict(false)
      onSaved(saved)
      flash(copy.overwrite)
    } catch (error) {
      onError(`${copy.errorPrefix}: ${errorText(error)}`)
    } finally {
      setSaving(false)
    }
  }

  const handleReviewed = async () => {
    if (!note) return
    try {
      const updated = await toggleArchiveReviewed(note.path, !note.reviewed, note.version)
      onSaved(updated)
      flash(updated.reviewed ? copy.reviewedOn : copy.reviewedOff)
    } catch (error) {
      onError(isConflict(error) ? copy.conflictHint : `${copy.errorPrefix}: ${errorText(error)}`)
    }
  }

  const handleMove = async () => {
    if (!note || newPath.trim() === note.path) return
    try {
      const moved = await moveArchiveNote(note.path, newPath.trim(), note.version, rewriteLinks)
      onSaved(moved)
      flash(copy.saved)
    } catch (error) {
      onError(isConflict(error) ? copy.conflictHint : `${copy.errorPrefix}: ${errorText(error)}`)
    }
  }

  const handleDelete = async () => {
    if (!note) return
    if (!confirmDelete) {
      setConfirmDelete(true)
      return
    }
    try {
      await deleteArchiveNote(note.path, true, note.version)
      setConfirmDelete(false)
      onOpenPath('')
      flash(copy.delete)
    } catch (error) {
      onError(isConflict(error) ? copy.conflictHint : `${copy.errorPrefix}: ${errorText(error)}`)
    }
  }

  const updateLinkQuery = () => {
    const el = editorRef.current
    if (!el) return
    const head = draft.slice(0, el.selectionStart ?? draft.length)
    const match = /\[\[([^[\]\n|#]*)$/.exec(head)
    setLinkQuery(match ? match[1] : null)
  }

  const insertSuggestion = useCallback((suggestion: ArchiveLinkSuggestion) => {
    const el = editorRef.current
    const caret = el?.selectionStart ?? draft.length
    const head = draft.slice(0, caret)
    const tail = draft.slice(caret)
    const match = /\[\[([^[\]\n|#]*)$/.exec(head)
    const start = match ? caret - match[0].length : caret
    const insert = `[[${suggestion.target}]]`
    setDraft(draft.slice(0, start) + insert + tail)
    setSuggestions([])
    setLinkQuery(null)
    setActiveSuggestion(0)
    window.setTimeout(() => {
      const nextCaret = start + insert.length
      editorRef.current?.focus()
      editorRef.current?.setSelectionRange(nextCaret, nextCaret)
    }, 0)
  }, [draft])

  const onEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (linkQuery === null || suggestions.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveSuggestion(index => (index + 1) % suggestions.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveSuggestion(index => (index - 1 + suggestions.length) % suggestions.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const item = suggestions[activeSuggestion] || suggestions[0]
      if (item) insertSuggestion(item)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setSuggestions([])
      setLinkQuery(null)
    }
  }

  const openWikiTarget = useCallback(async (target: string) => {
    if (!note) return
    try {
      const result = await resolveArchiveLink(target, note.path)
      if (result.resolved && result.path) onOpenPath(result.path)
    } catch (error) {
      onError(`${copy.errorPrefix}: ${errorText(error)}`)
    }
  }, [copy.errorPrefix, note, onError, onOpenPath])

  const breadcrumbs = useMemo(() => {
    if (!note) return []
    return note.path.split('/').filter(Boolean)
  }, [note])

  if (!note) {
    return <div className='archive-panel-empty'>{copy.emptyNote}</div>
  }

  const textPane = (
    <div className='archive-editor-field'>
      <textarea
        aria-label={copy.bodyField}
        className='archive-textarea'
        onChange={event => {
          setDraft(event.target.value)
          window.setTimeout(updateLinkQuery, 0)
        }}
        onClick={updateLinkQuery}
        onKeyDown={onEditorKeyDown}
        onKeyUp={updateLinkQuery}
        ref={editorRef}
        spellCheck={false}
        value={draft}
      />
      {linkQuery !== null && suggestions.length > 0 && (
        <div className='archive-link-suggest' data-slot='archive-link-suggest'>
          <div className='archive-link-suggest-label'>{copy.wikilinks}</div>
          {suggestions.map((item, index) => (
            <button
              className={`archive-link-suggest-item ${index === activeSuggestion ? 'is-active' : ''}`}
              key={item.path}
              onMouseDown={event => event.preventDefault()}
              onMouseEnter={() => setActiveSuggestion(index)}
              onClick={() => insertSuggestion(item)}
              type='button'
            >
              <span>{item.title || item.target}</span>
              <code>{item.target}</code>
            </button>
          ))}
        </div>
      )}
    </div>
  )

  return (
    <div className='archive-editor' data-slot='archive-note-editor'>
      <div className='archive-note-head'>
        <nav aria-label={copy.note} className='archive-breadcrumbs'>
          {breadcrumbs.map((part, index) => (
            <span key={`${part}-${index}`}>
              {index > 0 && <i>/</i>}
              <span className={index === breadcrumbs.length - 1 ? 'is-current' : ''}>{part}</span>
            </span>
          ))}
        </nav>
        <div className='archive-note-head-row'>
          <div className='archive-note-meta'>
            <span className='archive-chip'>{note.core}</span>
            <span className='archive-chip'>{note.category}</span>
            {note.reviewed && <span className='archive-chip is-reviewed'>{copy.reviewed}</span>}
            {dirty && <span className='archive-dirty' data-slot='archive-dirty'>● {copy.unsaved}</span>}
          </div>
          <div aria-label={copy.note} className='archive-view-switch' role='tablist'>
            {(['edit', 'split', 'preview'] as const).map(mode => (
              <button
                aria-selected={editorView === mode}
                className={`archive-btn ${editorView === mode ? 'is-primary' : ''}`}
                key={mode}
                onClick={() => setEditorView(mode)}
                role='tab'
                type='button'
              >
                {mode === 'edit' ? copy.edit : mode === 'split' ? copy.split : copy.preview}
              </button>
            ))}
          </div>
        </div>
        <div className='archive-note-title'>{note.title || note.path}</div>
      </div>

      {conflict && (
        <div className='archive-conflict-banner' role='alert'>
          <div>
            <strong>{copy.conflictTitle}</strong> — {copy.conflictHint}
          </div>
          <div className='archive-conflict-actions'>
            <button className='archive-btn' onClick={reloadNote} type='button'>{copy.reload}</button>
            <button className='archive-btn is-danger' onClick={overwriteNote} type='button'>{copy.overwrite}</button>
          </div>
        </div>
      )}

      <div className='archive-editor-body'>
        {editorView === 'edit' && textPane}
        {editorView === 'split' && (
          <div className='archive-editor-split'>
            {textPane}
            <MarkdownPreview content={draft} copy={copy} onWikiClick={openWikiTarget} />
          </div>
        )}
        {editorView === 'preview' && (
          <MarkdownPreview content={draft} copy={copy} onWikiClick={openWikiTarget} />
        )}
        <div className='archive-editor-actions'>
          <button
            className='archive-btn is-primary'
            disabled={saving || !dirty}
            onClick={() => void handleSave(false)}
            type='button'
          >
            {saving ? copy.saving : copy.save}
          </button>
          <button className='archive-btn' onClick={handleReviewed} type='button'>
            {note.reviewed ? copy.reviewedOn : copy.reviewedOff}
          </button>
          {status && <span className='archive-status-text'>{status}</span>}
        </div>
        <details className='archive-move-box'>
          <summary>{copy.move}</summary>
          <input
            className='archive-input'
            onChange={event => setNewPath(event.target.value)}
            placeholder={copy.movePlaceholder}
            value={newPath}
          />
          <label className='archive-check'>
            <input
              checked={rewriteLinks}
              onChange={event => setRewriteLinks(event.target.checked)}
              type='checkbox'
            />
            {copy.rewriteLinks}
          </label>
          <button className='archive-btn' onClick={handleMove} type='button'>
            {copy.move}
          </button>
        </details>
        <div className='archive-links-grid'>
          <div>
            <div className='archive-section-label'>{copy.backlinks}</div>
            {note.backlinks.length === 0 && <div className='archive-muted'>{copy.noEntries}</div>}
            {note.backlinks.map(item => (
              <button
                className='archive-link-row'
                key={item.path}
                onClick={() => onOpenPath(item.path)}
                type='button'
              >
                {item.title || item.path}
              </button>
            ))}
          </div>
          <div>
            <div className='archive-section-label'>{copy.outlinks}</div>
            {note.outlinks.length === 0 && <div className='archive-muted'>{copy.noEntries}</div>}
            {note.outlinks.map((item, index) => (
              <button
                className={`archive-link-row ${item.resolved ? '' : 'is-unresolved'}`}
                disabled={!item.path}
                key={`${item.raw || index}`}
                onClick={() => item.path && onOpenPath(item.path)}
                type='button'
              >
                {item.raw || item.path}
                {!item.resolved && <em> · {copy.unresolved}</em>}
              </button>
            ))}
          </div>
        </div>
        <div className='archive-editor-danger'>
          <button
            className={`archive-btn ${confirmDelete ? 'is-danger' : ''}`}
            onClick={handleDelete}
            type='button'
          >
            {confirmDelete ? copy.deleteConfirm : copy.delete}
          </button>
        </div>
      </div>
    </div>
  )
}

const CATEGORY_KEYS = ['entities', 'decisions', 'gotchas', 'concepts', 'patterns', 'identity']

export function ArchiveNewNoteForm({
  copy,
  cores,
  defaultCore,
  onCreated,
  onCancel,
  onError
}: {
  copy: ArchiveTranslations
  cores: string[]
  defaultCore: string
  onCreated: (note: ArchiveNote) => void
  onCancel: () => void
  onError: (message: string) => void
}) {
  const [core, setCore] = useState(defaultCore === '_core' ? '_core' : defaultCore || cores[0] || '_core')
  const [category, setCategory] = useState(defaultCore === '_core' ? 'patterns' : 'entities')
  const [slug, setSlug] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState(false)
  const categoryOptions = useMemo(() => {
    const keys = core === '_core' ? ['patterns', 'identity'] : CATEGORY_KEYS.filter(key => key !== 'patterns' && key !== 'identity')
    return keys.map(key => ({ key, label: copy.categories[key] || key }))
  }, [core, copy])

  const submit = async () => {
    if (busy) return
    setBusy(true)
    try {
      const created = await createArchiveNote({
        core: core.trim(),
        category,
        slug: slug.trim(),
        title: title.trim(),
        body
      })
      onCreated(created)
    } catch (error) {
      onError(`${copy.errorPrefix}: ${errorText(error)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className='archive-new-note' data-slot='archive-new-note'>
      <div className='archive-editor-field'>
        <label className='archive-section-label'>{copy.core}</label>
        <input
          className='archive-input'
          onChange={event => {
            const next = event.target.value
            setCore(next)
            setCategory(next === '_core' ? 'patterns' : 'entities')
          }}
          value={core}
        />
      </div>
      <div className='archive-editor-field'>
        <label className='archive-section-label'>{copy.category}</label>
        <select
          className='archive-input'
          onChange={event => setCategory(event.target.value)}
          value={category}
        >
          {categoryOptions.map(item => (
            <option key={item.key} value={item.key}>
              {item.label}
            </option>
          ))}
        </select>
      </div>
      <div className='archive-editor-field'>
        <label className='archive-section-label'>{copy.slug}</label>
        <input className='archive-input' onChange={event => setSlug(event.target.value)} value={slug} />
      </div>
      <div className='archive-editor-field'>
        <label className='archive-section-label'>{copy.titleField}</label>
        <input className='archive-input' onChange={event => setTitle(event.target.value)} value={title} />
      </div>
      <div className='archive-editor-field'>
        <label className='archive-section-label'>{copy.bodyField}</label>
        <textarea
          className='archive-textarea is-short'
          onChange={event => setBody(event.target.value)}
          value={body}
        />
      </div>
      <div className='archive-editor-actions'>
        <button className='archive-btn is-primary' disabled={busy || !core || !slug || !title || !body} onClick={submit} type='button'>
          {copy.create}
        </button>
        <button className='archive-btn' onClick={onCancel} type='button'>
          {copy.cancel}
        </button>
      </div>
    </div>
  )
}

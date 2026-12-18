/**
 * Archive note editor + wikilink autocomplete + validated creation form.
 * Editor/wikilink UX patterns adapted from brain-graph (MIT,
 * PIR8-Software/hermes-brain-graph), native React/TS for Savant.
 */

import { useEffect, useMemo, useRef, useState } from 'react'

import {
  type ArchiveNote,
  completeArchiveLink,
  createArchiveNote,
  deleteArchiveNote,
  moveArchiveNote,
  saveArchiveNote,
  toggleArchiveReviewed
} from '@/api/archive'

import type { ArchiveCopy } from './copy'

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isConflict(error: unknown): boolean {
  const text = errorText(error).toLowerCase()
  return text.includes('409') || text.includes('conflict')
}

export function ArchiveNoteEditor({
  note,
  copy,
  onSaved,
  onOpenPath,
  onError
}: {
  note: ArchiveNote | null
  copy: ArchiveCopy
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
  const [suggestions, setSuggestions] = useState<
    Array<{ path: string; target: string; title: string; core: string }>
  >([])
  const editorRef = useRef<HTMLTextAreaElement | null>(null)
  const statusTimer = useRef<number | null>(null)

  useEffect(() => {
    setDraft(note?.content || '')
    setNewPath(note?.path || '')
    setConfirmDelete(false)
    setSuggestions([])
    setLinkQuery(null)
    setStatus('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
          if (!cancelled) setSuggestions((result.suggestions || []).slice(0, 10))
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

  const flash = (message: string) => {
    setStatus(message)
    if (statusTimer.current) window.clearTimeout(statusTimer.current)
    statusTimer.current = window.setTimeout(() => setStatus(''), 2400)
  }

  const handleSave = async () => {
    if (!note || saving) return
    setSaving(true)
    setStatus(copy.saving)
    try {
      const saved = await saveArchiveNote(note.path, draft, note.version)
      onSaved(saved)
      flash(copy.saved)
    } catch (error) {
      const message = isConflict(error) ? copy.conflictHint : `${copy.errorPrefix}: ${errorText(error)}`
      onError(message)
      setStatus('')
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
    const match = /\[\[([^\[\]\n|#]*)$/.exec(head)
    setLinkQuery(match ? match[1] : null)
  }

  const insertSuggestion = (suggestion: { target: string }) => {
    const el = editorRef.current
    const caret = el?.selectionStart ?? draft.length
    const head = draft.slice(0, caret)
    const tail = draft.slice(caret)
    const match = /\[\[([^\[\]\n|#]*)$/.exec(head)
    const start = match ? caret - match[0].length : caret
    const insert = `[[${suggestion.target}]]`
    const next = draft.slice(0, start) + insert + tail
    setDraft(next)
    setSuggestions([])
    setLinkQuery(null)
    window.setTimeout(() => {
      const nextCaret = start + insert.length
      editorRef.current?.focus()
      editorRef.current?.setSelectionRange(nextCaret, nextCaret)
    }, 0)
  }

  if (!note) {
    return <div className='archive-panel-empty'>{copy.emptyNote}</div>
  }

  return (
    <div className='archive-editor' data-slot='archive-note-editor'>
      <div className='archive-note-head'>
        <div className='archive-note-meta'>
          <span className='archive-chip'>{note.core}</span>
          <span className='archive-chip'>{note.category}</span>
          {note.reviewed && <span className='archive-chip is-reviewed'>{copy.reviewed}</span>}
        </div>
        <div className='archive-note-title'>{note.title || note.path}</div>
        <code className='archive-note-path'>{note.path}</code>
      </div>
      <div className='archive-editor-body'>
        <div className='archive-editor-field'>
          <textarea
            aria-label={copy.bodyField}
            className='archive-textarea'
            onChange={event => {
              setDraft(event.target.value)
              window.setTimeout(updateLinkQuery, 0)
            }}
            onKeyUp={updateLinkQuery}
            onClick={updateLinkQuery}
            ref={editorRef}
            spellCheck={false}
            value={draft}
          />
          {linkQuery !== null && suggestions.length > 0 && (
            <div className='archive-link-suggest' data-slot='archive-link-suggest'>
              <div className='archive-link-suggest-label'>{copy.wikilinks}</div>
              {suggestions.map(item => (
                <button
                  className='archive-link-suggest-item'
                  key={item.path}
                  onMouseDown={event => event.preventDefault()}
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
        <div className='archive-editor-actions'>
          <button className='archive-btn is-primary' disabled={saving || !dirty} onClick={handleSave} type='button'>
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
  copy: ArchiveCopy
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
        <input className='archive-input' onChange={event => setCore(event.target.value)} value={core} />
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

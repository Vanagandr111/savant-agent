/**
 * Atlas note sheet — clean Obsidian-style full-height page.
 * Note controls live in the page tab bar; this module renders the sheet,
 * inline Markdown preview, wikilink completion and the new-note form.
 */

import { useMemo, useState } from 'react'

import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import { type AtlasCoreMeta, type AtlasNote, postAtlasNote } from '@/api/atlas'
import { formatNoteDate, frontmatterRows, frontmatterTags, noteUpdatedValue } from './atlas-labels'
import { type InlineToken, parseMarkdown, tokenizeInline } from './note-markdown'
import { type AtlasNoteController } from './use-note-editor'
import { stripFrontmatter } from './use-note-translation'
import { type WikiTitleMap, resolveWikiTitle } from './wiki-links'

export { parseMarkdown } from './note-markdown'

function Inline({
  text,
  onWikilink,
  wikiTitles
}: {
  text: string
  onWikilink: (target: string) => void
  wikiTitles?: WikiTitleMap
}) {
  const tokens = tokenizeInline(text)
  return (
    <>
      {tokens.map((token: InlineToken, index: number) => {
        const key = `${index}-${token.kind}`
        if (token.kind === 'code') {
          return <code key={key}>{token.text}</code>
        }
        if (token.kind === 'strong') {
          return <strong key={key}>{token.text}</strong>
        }
        if (token.kind === 'em') {
          return <em key={key}>{token.text}</em>
        }
        if (token.kind === 'wikilink') {
          const resolved = resolveWikiTitle(wikiTitles, token.target, token.label)
          return (
            <button
              className='atlas-wikilink'
              key={key}
              onClick={() => onWikilink(token.target)}
              title={resolved.path}
              type='button'
            >
              {resolved.title}
            </button>
          )
        }
        if (token.kind === 'link') {
          return (
            <a href={token.href} key={key} rel='noreferrer noopener' target='_blank'>
              {token.text}
            </a>
          )
        }
        return token.text
      })}
    </>
  )
}

function CodeBlock({ code, language }: { code: string; language?: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    } catch {
      setCopied(false)
    }
  }
  return (
    <div className='atlas-code-block' data-slot='atlas-code-block'>
      <div className='atlas-code-head'>
        <span className='atlas-code-lang'>{language || 'text'}</span>
        <button className='atlas-code-copy' onClick={() => void copy()} type='button'>
          {copied ? 'Скопировано' : 'Копировать'}
        </button>
      </div>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  )
}

export function AtlasNoteEditor({
  controller,
  wikiTitles,
  translatedContent,
  cores
}: {
  controller: AtlasNoteController
  wikiTitles?: WikiTitleMap
  translatedContent?: string | null
  cores?: AtlasCoreMeta[]
}) {
  const { t } = useI18n()
  const copy = t.atlas
  const note = controller.note
  const { updateLinkQuery, textareaRef, handleEditorKeyDown, insertSuggestion } = controller

  const previewBody = useMemo(
    () =>
      controller.mode === 'preview' && translatedContent ? stripFrontmatter(translatedContent) : controller.body,
    [controller.body, controller.mode, translatedContent]
  )
  const blocks = useMemo(() => parseMarkdown(previewBody), [previewBody])
  const visibleBlocks = useMemo(() => {
    if (controller.mode !== 'preview' || blocks.length === 0) {
      return blocks
    }
    const first = blocks[0]
    const title = (note?.title || '').trim().toLowerCase()
    if (first.kind === 'heading' && first.level === 1 && title && first.text.trim().toLowerCase() === title) {
      return blocks.slice(1)
    }
    return blocks
  }, [blocks, controller.mode, note?.title])
  const tags = useMemo(() => frontmatterTags(note?.frontmatter), [note?.frontmatter])
  const coreName = useMemo(() => {
    if (!note) {
      return ''
    }
    return cores?.find(core => core.slug === note.core)?.name || note.core
  }, [cores, note])
  const propertyRows = useMemo(() => {
    const rows = frontmatterRows(note?.frontmatter)
    if (rows.length > 0 || !note) {
      return rows
    }
    return [
      { key: 'core', value: note.core },
      { key: 'category', value: note.category },
      { key: 'reviewed', value: note.reviewed ? '✓' : '—' }
    ]
  }, [note])
  const updatedRaw = note ? noteUpdatedValue(note) : ''
  const updatedLabel = formatNoteDate(updatedRaw)

  if (controller.loading && !note) {
    return (
      <div className='atlas-sheet atlas-sheet-state' data-slot='atlas-note-editor'>
        <div className='atlas-muted'>{copy.loading}</div>
      </div>
    )
  }

  if (!note) {
    return (
      <div className='atlas-sheet atlas-sheet-state' data-slot='atlas-note-editor'>
        {controller.error ? (
          <div className='atlas-error' role='alert'>
            {controller.error}
          </div>
        ) : (
          <div className='atlas-muted'>{copy.emptyNote}</div>
        )}
      </div>
    )
  }

  const openWiki = (target: string) => void controller.openWikilink(target)

  return (
    <div className='atlas-sheet' data-slot='atlas-note-editor'>
      <div className='atlas-sheet-inner'>
        {controller.error && (
          <div className='atlas-error' role='alert'>
            {controller.error}
          </div>
        )}
        {controller.linkNotice && <div className='atlas-notice'>{controller.linkNotice}</div>}

        <input
          aria-label={copy.titleField}
          className='atlas-sheet-title'
          onChange={event => controller.setTitle(event.target.value)}
          placeholder={copy.titleField}
          spellCheck={false}
          value={controller.title}
        />

        <div className='atlas-note-meta' data-slot='atlas-note-chips'>
          <span className='atlas-chip atlas-chip-core' title={copy.coreLabel}>
            {coreName}
          </span>
          <span className='atlas-chip atlas-chip-category' title={copy.categoryLabel}>
            {copy.categories[note.category] ?? note.category}
          </span>
          {tags.map(tag => (
            <span className='atlas-chip atlas-chip-tag' key={tag}>
              #{tag}
            </span>
          ))}
          <button
            aria-pressed={note.reviewed}
            className={cn('atlas-chip atlas-chip-status', note.reviewed && 'is-reviewed')}
            onClick={() => void controller.toggleReviewed()}
            title={copy.reviewedLabel}
            type='button'
          >
            {note.reviewed ? copy.reviewed : copy.draft}
          </button>
          {updatedLabel && (
            <span className='atlas-chip atlas-chip-date' title={`${copy.updatedLabel}: ${updatedRaw}`}>
              {updatedLabel}
            </span>
          )}
          <details className='atlas-properties' data-slot='atlas-properties'>
            <summary>{copy.properties}</summary>
            <dl className='atlas-properties-grid'>
              {propertyRows.map(row => (
                <div className='atlas-property-row' key={row.key}>
                  <dt>{row.key}</dt>
                  <dd title={row.value}>{row.value}</dd>
                </div>
              ))}
            </dl>
          </details>
        </div>

        <div
          className={cn('atlas-sheet-body', controller.mode === 'preview' && 'is-preview')}
          onDoubleClick={() => {
            if (controller.mode === 'preview') {
              controller.setMode('edit')
            }
          }}
        >
          {controller.mode === 'edit' ? (
            <div className='atlas-sheet-editor'>
              <textarea
                aria-label={copy.bodyField}
                className='atlas-sheet-textarea'
                onChange={event => {
                  controller.setBody(event.target.value)
                  window.setTimeout(updateLinkQuery, 0)
                }}
                onClick={updateLinkQuery}
                onKeyDown={handleEditorKeyDown}
                onKeyUp={updateLinkQuery}
                placeholder={copy.bodyField}
                ref={textareaRef}
                spellCheck={false}
                value={controller.body}
              />
              {controller.linkQuery !== null && controller.suggestions.length > 0 && (
                <div className='atlas-suggestions' role='listbox'>
                  <div className='atlas-suggestions-head'>{copy.wikilinkSuggestions}</div>
                  {controller.suggestions.map((suggestion, index) => (
                    <button
                      className={cn('atlas-suggestion', index === controller.activeSuggestion && 'is-active')}
                      key={suggestion.path}
                      onClick={() => insertSuggestion(suggestion)}
                      onMouseDown={event => event.preventDefault()}
                      type='button'
                    >
                      <span>{suggestion.title || suggestion.target}</span>
                      <code>{suggestion.target}</code>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : visibleBlocks.length === 0 ? (
            <div className='atlas-muted'>{copy.emptyPreview}</div>
          ) : (
            <article className='atlas-preview'>
              {visibleBlocks.map((block, index) => {
                const key = `block-${index}`
                if (block.kind === 'heading') {
                  const Tag = (`h${Math.min(6, Math.max(1, block.level))}` as unknown) as 'h1'
                  return (
                    <Tag key={key}>
                      <Inline onWikilink={openWiki} text={block.text} wikiTitles={wikiTitles} />
                    </Tag>
                  )
                }
                if (block.kind === 'code') {
                  return <CodeBlock code={block.code} key={key} language={block.language} />
                }
                if (block.kind === 'list') {
                  const items = block.items.map((item, itemIndex) => (
                    <li key={`${key}-${itemIndex}`}>
                      <Inline onWikilink={openWiki} text={item} wikiTitles={wikiTitles} />
                    </li>
                  ))
                  return block.ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>
                }
                if (block.kind === 'quote') {
                  return (
                    <blockquote key={key}>
                      {block.text.split('\n').map((line, lineIndex) => (
                        <p key={`${key}-${lineIndex}`}>
                          <Inline onWikilink={openWiki} text={line} wikiTitles={wikiTitles} />
                        </p>
                      ))}
                    </blockquote>
                  )
                }
                if (block.kind === 'table') {
                  return (
                    <div className='atlas-table-wrap' key={key}>
                      <table>
                        <thead>
                          <tr>
                            {block.headers.map((cell, cellIndex) => (
                              <th key={`${key}-h-${cellIndex}`}>
                                <Inline onWikilink={openWiki} text={cell} wikiTitles={wikiTitles} />
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {block.rows.map((row, rowIndex) => (
                            <tr key={`${key}-r-${rowIndex}`}>
                              {block.headers.map((_, cellIndex) => (
                                <td key={`${key}-r-${rowIndex}-${cellIndex}`}>
                                  <Inline onWikilink={openWiki} text={row[cellIndex] ?? ''} wikiTitles={wikiTitles} />
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )
                }
                return (
                  <p key={key}>
                    <Inline onWikilink={openWiki} text={block.text} wikiTitles={wikiTitles} />
                  </p>
                )
              })}
            </article>
          )}
        </div>
      </div>
    </div>
  )
}

// ── Creation form ───────────────────────────────────────────────────────────

const CATEGORIES = ['entities', 'decisions', 'gotchas', 'concepts', 'patterns', 'identity'] as const

export function AtlasNewNoteForm({
  cores,
  onCreated,
  onCancel
}: {
  cores: AtlasCoreMeta[]
  onCreated: (note: AtlasNote) => void
  onCancel?: () => void
}) {
  const { t } = useI18n()
  const copy = t.atlas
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
      const created = await postAtlasNote({
        core,
        category,
        slug: slug.trim(),
        title: title.trim(),
        body
      })
      onCreated(created)
    } catch (reason) {
      setError(`${copy.errorPrefix}: ${reason instanceof Error ? reason.message : String(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className='atlas-new-note' data-slot='atlas-new-note'>
      <div className='atlas-new-note-inner'>
        <h2>{copy.newNote}</h2>
        <label>
          <span>{copy.core}</span>
          <select className='atlas-input' onChange={event => setCore(event.target.value)} value={core}>
            {cores.map(item => (
              <option key={item.slug} value={item.slug}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{copy.category}</span>
          <select
            className='atlas-input'
            onChange={event => setCategory(event.target.value as (typeof CATEGORIES)[number])}
            value={category}
          >
            {categoryOptions.map(key => (
              <option key={key} value={key}>
                {copy.categories[key]}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{copy.slug}</span>
          <input className='atlas-input' onChange={event => setSlug(event.target.value)} value={slug} />
        </label>
        <label>
          <span>{copy.titleField}</span>
          <input className='atlas-input' onChange={event => setTitle(event.target.value)} value={title} />
        </label>
        <label>
          <span>{copy.bodyField}</span>
          <textarea
            className='atlas-input atlas-textarea is-short'
            onChange={event => setBody(event.target.value)}
            value={body}
          />
        </label>
        {error && (
          <div className='atlas-error' role='alert'>
            {error}
          </div>
        )}
        <div className='atlas-new-note-actions'>
          <button
            className='atlas-hud-btn is-primary'
            disabled={busy || !slug.trim() || !title.trim() || !body.trim()}
            onClick={() => void submit()}
            type='button'
          >
            {copy.create}
          </button>
          {onCancel && (
            <button className='atlas-hud-btn' onClick={onCancel} type='button'>
              {copy.cancel}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

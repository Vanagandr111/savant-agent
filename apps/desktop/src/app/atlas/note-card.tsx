/**
 * Glass note card laid over the live cosmos. Single-clicking a star opens this
 * card; the card can flip into a compact inline editor without leaving the map.
 */

import { type PointerEvent as ReactPointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import { type CardPosition, clampCardPosition, dragCardPosition } from './card-position'
import { parseMarkdown, tokenizeInline } from './note-markdown'
import { NoteTranslationToggle } from './note-translation-toggle'
import { useNoteTranslation, stripFrontmatter } from './use-note-translation'
import { useAtlasNoteEditor } from './use-note-editor'
import { type WikiTitleMap, resolveWikiTitle } from './wiki-links'

export interface AtlasNoteCardProps {
  path: string
  onClose: () => void
  onOpenTab: (path: string) => void
  onChanged?: () => void
  wikiTitles?: WikiTitleMap
}

function CardInline({
  text,
  onWiki,
  wikiTitles
}: {
  text: string
  onWiki: (target: string) => void
  wikiTitles?: WikiTitleMap
}) {
  const tokens = tokenizeInline(text)
  return (
    <>
      {tokens.map((token, index) => {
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
              onClick={() => onWiki(token.target)}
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

export function AtlasNoteCard({ path, onClose, onOpenTab, onChanged, wikiTitles }: AtlasNoteCardProps) {
  const { t } = useI18n()
  const copy = t.atlas
  const controller = useAtlasNoteEditor({
    path,
    onOpenPath: target => {
      if (target) {
        onOpenTab(target)
      }
    },
    onNoteChanged: () => onChanged?.(),
    onNoteClosed: onClose
  })
  const note = controller.note
  const translation = useNoteTranslation(path)
  const displayBody = useMemo(
    () =>
      controller.mode === 'preview' && translation.lang === 'ru' && translation.translated
        ? stripFrontmatter(translation.translated)
        : controller.body,
    [controller.body, controller.mode, translation.lang, translation.translated]
  )
  const blocks = useMemo(() => parseMarkdown(displayBody), [displayBody])
  const visibleBlocks = useMemo(() => {
    if (controller.mode !== 'preview' || blocks.length === 0) {
      return blocks
    }
    const first = blocks[0]
    const title = (controller.title || note?.title || '').trim().toLowerCase()
    if (first.kind === 'heading' && first.level === 1 && title && first.text.trim().toLowerCase() === title) {
      return blocks.slice(1)
    }
    return blocks
  }, [blocks, controller.mode, controller.title, note?.title])
  const rootRef = useRef<HTMLElement | null>(null)
  const [position, setPosition] = useState<CardPosition | null>(null)
  const [dragging, setDragging] = useState(false)
  const dragRef = useRef<{ startX: number; startY: number; origin: CardPosition } | null>(null)

  const bounds = useCallback(() => {
    const root = rootRef.current
    const parent = root?.parentElement
    if (!root || !parent) {
      return null
    }
    const parentRect = parent.getBoundingClientRect()
    const cardRect = root.getBoundingClientRect()
    return {
      parentWidth: parentRect.width,
      parentHeight: parentRect.height,
      cardWidth: cardRect.width,
      cardHeight: cardRect.height
    }
  }, [])

  useEffect(() => {
    const onResize = () => {
      setPosition(current => {
        if (!current) {
          return current
        }
        const nextBounds = bounds()
        return nextBounds ? clampCardPosition(current, nextBounds) : current
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [bounds])

  const startCardDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest('button, input, textarea, select, a')) {
      return
    }
    const root = rootRef.current
    const parent = root?.parentElement
    if (!root || !parent) {
      return
    }
    const parentRect = parent.getBoundingClientRect()
    const cardRect = root.getBoundingClientRect()
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      origin: { left: cardRect.left - parentRect.left, top: cardRect.top - parentRect.top }
    }
    setPosition(dragRef.current.origin)
    setDragging(true)
  }

  const moveCardDrag = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag) {
      return
    }
    const nextBounds = bounds()
    if (!nextBounds) {
      return
    }
    setPosition(
      dragCardPosition(
        drag.origin,
        event.clientX - drag.startX,
        event.clientY - drag.startY,
        nextBounds
      )
    )
  }

  const endCardDrag = (event: ReactPointerEvent<HTMLElement>) => {
    if (!dragRef.current) {
      return
    }
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  return (
    <aside
      className={cn('atlas-note-card', dragging && 'is-dragging')}
      data-slot='atlas-note-card'
      onPointerDown={event => event.stopPropagation()}
      ref={rootRef}
      style={position ? { left: `${position.left}px`, top: `${position.top}px` } : undefined}
    >
      <header
        className='atlas-note-card-head'
        onPointerCancel={endCardDrag}
        onPointerDown={startCardDrag}
        onPointerMove={moveCardDrag}
        onPointerUp={endCardDrag}
      >
        <div className='atlas-note-card-path' title={path}>
          {path}
        </div>
        <div className='atlas-note-card-actions'>
          <NoteTranslationToggle translation={translation} />
          <button
            className='atlas-card-action'
            onClick={() => controller.setMode(controller.mode === 'edit' ? 'preview' : 'edit')}
            type='button'
          >
            {controller.mode === 'edit' ? copy.preview : copy.edit}
          </button>
          <button
            className='atlas-card-action is-primary'
            disabled={!note}
            onClick={() => note && onOpenTab(note.path)}
            type='button'
          >
            {copy.galaxyOpenShort}
          </button>
          <button
            aria-label={copy.reviewed}
            aria-pressed={Boolean(note?.reviewed)}
            className={cn('atlas-card-action atlas-card-lock', note?.reviewed && 'is-locked')}
            disabled={!note}
            onClick={() => void controller.toggleReviewed()}
            title={note?.reviewed ? copy.reviewedOn : copy.reviewedOff}
            type='button'
          >
            {note?.reviewed ? '●' : '○'}
          </button>
          <button aria-label={copy.closeTab} className='atlas-card-action atlas-card-close' onClick={onClose} type='button'>
            ×
          </button>
        </div>
      </header>

      {controller.conflict && (
        <div className='atlas-card-conflict' role='alert'>
          <span>{copy.conflictTitle}</span>
          <div>
            <button onClick={() => void controller.reload()} type='button'>
              {copy.reload}
            </button>
            <button onClick={() => void controller.overwrite()} type='button'>
              {copy.overwrite}
            </button>
          </div>
        </div>
      )}

      <div className='atlas-note-card-body'>
        {controller.loading && !note ? (
          <div className='atlas-card-muted'>{copy.loading}</div>
        ) : !note ? (
          <div className='atlas-card-error' role='alert'>
            {controller.error || copy.emptyNote}
          </div>
        ) : controller.mode === 'edit' ? (
          <div className='atlas-card-edit'>
            <input
              aria-label={copy.titleField}
              className='atlas-card-title-input'
              onChange={event => controller.setTitle(event.target.value)}
              placeholder={copy.titleField}
              value={controller.title}
            />
            <textarea
              aria-label={copy.bodyField}
              className='atlas-card-textarea'
              onChange={event => controller.setBody(event.target.value)}
              onClick={controller.updateLinkQuery}
              onKeyDown={controller.handleEditorKeyDown}
              onKeyUp={controller.updateLinkQuery}
              placeholder={copy.bodyField}
              ref={controller.textareaRef}
              spellCheck={false}
              value={controller.body}
            />
          </div>
        ) : (
          <article className='atlas-card-preview' data-slot='atlas-card-preview'>
            <h2>{controller.title || note.title}</h2>
            {controller.error && (
              <div className='atlas-card-error' role='alert'>
                {controller.error}
              </div>
            )}
            {controller.linkNotice && <div className='atlas-card-notice'>{controller.linkNotice}</div>}
            {translation.error && <div className='atlas-card-error' role='alert'>{translation.error}</div>}
            {visibleBlocks.length === 0 ? (
              <p className='atlas-card-muted'>{copy.emptyPreview}</p>
            ) : (
              visibleBlocks.map((block, index) => {
                const key = `card-block-${index}`
                const wiki = (target: string) => void controller.openWikilink(target)
                if (block.kind === 'heading') {
                  const Tag = (`h${Math.min(5, Math.max(3, block.level))}` as unknown) as 'h3'
                  return (
                    <Tag key={key}>
                      <CardInline onWiki={wiki} text={block.text} wikiTitles={wikiTitles} />
                    </Tag>
                  )
                }
                if (block.kind === 'code') {
                  return (
                    <pre key={key}>
                      <code>{block.code}</code>
                    </pre>
                  )
                }
                if (block.kind === 'list') {
                  const Tag = block.ordered ? 'ol' : 'ul'
                  return (
                    <Tag key={key}>
                      {block.items.map((item, itemIndex) => (
                        <li key={`${key}-${itemIndex}`}>
                          <CardInline onWiki={wiki} text={item} wikiTitles={wikiTitles} />
                        </li>
                      ))}
                    </Tag>
                  )
                }
                if (block.kind === 'quote') {
                  return (
                    <blockquote key={key}>
                      <CardInline onWiki={wiki} text={block.text} wikiTitles={wikiTitles} />
                    </blockquote>
                  )
                }
                if (block.kind === 'table') {
                  return (
                    <table key={key}>
                      <thead>
                        <tr>
                          {block.headers.map((cell, cellIndex) => (
                            <th key={`${key}-h-${cellIndex}`}>
                              <CardInline onWiki={wiki} text={cell} wikiTitles={wikiTitles} />
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {block.rows.map((row, rowIndex) => (
                          <tr key={`${key}-r-${rowIndex}`}>
                            {block.headers.map((_, cellIndex) => (
                              <td key={`${key}-r-${rowIndex}-${cellIndex}`}>
                                <CardInline onWiki={wiki} text={row[cellIndex] ?? ''} wikiTitles={wikiTitles} />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )
                }
                return (
                  <p key={key}>
                    <CardInline onWiki={wiki} text={block.text} wikiTitles={wikiTitles} />
                  </p>
                )
              })
            )}
          </article>
        )}
      </div>
    </aside>
  )
}

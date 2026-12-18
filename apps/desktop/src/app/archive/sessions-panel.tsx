/**
 * Sessions & days — the Archive's virtual layer over `state.db`.
 *
 * Read-only by contract: everything here is derived from the session store,
 * and no `.md` file is ever written for a session slice. Aggregation and the
 * subject/day buckets adapt hermes-memory-wiki (MIT, NousResearch),
 * implemented natively against Savant's Archive API.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import { type ArchiveSessionsOverlay, getArchiveSessions } from './api'
import { openSession } from '../open-session'

type Section = 'days' | 'subjects' | 'recent'

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function matches(haystack: string, query: string): boolean {
  return !query || haystack.toLowerCase().includes(query)
}

function formatWhen(timestamp: number, locale: string): string {
  if (!timestamp) {
    return ''
  }
  try {
    return new Date(timestamp * 1000).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' })
  } catch {
    return new Date(timestamp * 1000).toISOString().slice(0, 16).replace('T', ' ')
  }
}

export function ArchiveSessionsPanel({ core }: { core?: string }) {
  const { locale, t } = useI18n()
  const copy = t.archive
  const navigate = useNavigate()
  const [overlay, setOverlay] = useState<ArchiveSessionsOverlay | null>(null)
  const [section, setSection] = useState<Section>('days')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    setLoading(true)
    setError('')
    getArchiveSessions({ core: core || undefined })
      .then(result => setOverlay(result))
      .catch(reason => setError(`${copy.errorPrefix}: ${errorText(reason)}`))
      .finally(() => setLoading(false))
  }, [copy.errorPrefix, core])

  useEffect(() => {
    load()
  }, [load])

  const open = (sessionId: string) => {
    if (sessionId) {
      openSession(sessionId, navigate, 'stack')
    }
  }

  const needle = query.trim().toLowerCase()

  const days = useMemo(() => {
    if (!overlay || !needle) {
      return overlay?.days ?? []
    }
    return overlay.days.filter(day =>
      matches(
        `${day.date} ${day.snippets.map(snippet => `${snippet.title} ${snippet.text} ${snippet.role ?? ''}`).join(' ')}`,
        needle
      )
    )
  }, [overlay, needle])

  const subjects = useMemo(() => {
    if (!overlay || !needle) {
      return overlay?.subjects ?? []
    }
    return overlay.subjects.filter(subject =>
      matches(`${subject.name} ${subject.snippet ?? ''} ${subject.snippets.map(s => s.text).join(' ')}`, needle)
    )
  }, [overlay, needle])

  const recent = useMemo(() => {
    if (!overlay || !needle) {
      return overlay?.recent_sessions ?? []
    }
    return overlay.recent_sessions.filter(session =>
      matches(`${session.title} ${session.source} ${session.preview}`, needle)
    )
  }, [overlay, needle])

  const empty = section === 'days' ? days.length === 0 : section === 'subjects' ? subjects.length === 0 : recent.length === 0

  return (
    <div className='archive-panel' data-slot='archive-sessions-panel'>
      <p className='archive-plaque'>{copy.virtualNote}</p>

      <div className='archive-panel-bar'>
        <div className='archive-segmented'>
          {(
            [
              ['days', copy.days],
              ['subjects', copy.subjects],
              ['recent', copy.recentSessions]
            ] as const
          ).map(([key, label]) => (
            <button
              aria-pressed={section === key}
              className={cn(section === key && 'is-active')}
              key={key}
              onClick={() => setSection(key)}
              type='button'
            >
              {label}
            </button>
          ))}
        </div>
        <label className='archive-inline-search'>
          <span className='archive-sr-only'>{copy.sessionSearchPlaceholder}</span>
          <input
            aria-label={copy.sessionSearchPlaceholder}
            className='archive-input'
            onChange={event => setQuery(event.target.value)}
            placeholder={copy.sessionSearchPlaceholder}
            type='search'
            value={query}
          />
        </label>
        <Tip label={copy.refresh} side='top'>
          <button aria-label={copy.refresh} className='archive-icon-btn' onClick={load} type='button'>
            ↻
          </button>
        </Tip>
      </div>

      {error && (
        <div className='archive-error' role='alert'>
          {error}
        </div>
      )}
      {loading && !overlay && <div className='archive-panel-empty'>{copy.loading}</div>}

      {overlay && empty && <div className='archive-panel-empty'>{copy.noEntries}</div>}

      {overlay && section === 'days' && days.length > 0 && (
        <ul className='archive-list'>
          {days.map(day => (
            <li className='archive-day' key={day.date}>
              <details>
                <summary>
                  <span className='archive-day-date'>{day.date}</span>
                  <em>
                    {day.session_count} · {day.message_count}
                  </em>
                </summary>
                <div className='archive-day-body'>
                  {day.snippets.length === 0 && <div className='archive-muted'>{copy.noEntries}</div>}
                  {day.snippets.map((snippet, index) => (
                    <button
                      className='archive-snippet'
                      key={`${snippet.session_id}-${index}`}
                      onClick={() => open(snippet.session_id)}
                      type='button'
                    >
                      <span>
                        {snippet.title}
                        {snippet.role ? ` · ${snippet.role}` : ''}
                      </span>
                      <p>{snippet.text}</p>
                      <time>{formatWhen(snippet.timestamp, locale)}</time>
                    </button>
                  ))}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}

      {overlay && section === 'subjects' && subjects.length > 0 && (
        <ul className='archive-list'>
          {subjects.map(subject => (
            <li className='archive-subject' key={subject.slug}>
              <details>
                <summary>
                  <span>{subject.name}</span>
                  <em>{subject.count}</em>
                </summary>
                <div className='archive-day-body'>
                  {subject.snippet && <p className='archive-muted'>{subject.snippet}</p>}
                  {subject.snippets.map(snippet => (
                    <button
                      className='archive-snippet'
                      key={`${subject.slug}-${snippet.session_id}`}
                      onClick={() => open(snippet.session_id)}
                      type='button'
                    >
                      <span>{snippet.title}</span>
                      <p>{snippet.text}</p>
                      <time>{formatWhen(snippet.timestamp, locale)}</time>
                    </button>
                  ))}
                </div>
              </details>
            </li>
          ))}
        </ul>
      )}

      {overlay && section === 'recent' && recent.length > 0 && (
        <ul className='archive-list'>
          {recent.map(session => (
            <li key={session.id}>
              <button className='archive-session-row' onClick={() => open(session.id)} type='button'>
                <span className='archive-session-title'>{session.title}</span>
                <code>{session.source}</code>
                <time>{formatWhen(session.last_active || session.started_at, locale)}</time>
                {session.preview && <p>{session.preview}</p>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

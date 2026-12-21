/**
 * Sessions & days — the Atlas's virtual layer over `state.db`.
 *
 * Read-only by contract: everything here is derived from the session store,
 * and no `.md` file is ever written for a session slice. Aggregation and the
 * subject/day buckets adapt hermes-memory-wiki (MIT, NousResearch),
 * implemented natively against Savant's Atlas API.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'

import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

import { type AtlasSessionsOverlay, getAtlasSessions } from '@/api/atlas'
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

export function AtlasSessionsPanel({ core }: { core?: string }) {
  const { locale, t } = useI18n()
  const copy = t.atlas
  const navigate = useNavigate()
  const [overlay, setOverlay] = useState<AtlasSessionsOverlay | null>(null)
  const [section, setSection] = useState<Section>('days')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const load = useCallback(() => {
    setLoading(true)
    setError('')
    getAtlasSessions({ core: core || undefined })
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
    <div className='atlas-panel' data-slot='atlas-sessions-panel'>
      <p className='atlas-plaque'>{copy.virtualNote}</p>

      <div className='atlas-panel-bar'>
        <div className='atlas-segmented'>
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
        <label className='atlas-inline-search'>
          <span className='atlas-sr-only'>{copy.sessionSearchPlaceholder}</span>
          <input
            aria-label={copy.sessionSearchPlaceholder}
            className='atlas-input'
            onChange={event => setQuery(event.target.value)}
            placeholder={copy.sessionSearchPlaceholder}
            type='search'
            value={query}
          />
        </label>
        <Tip label={copy.refresh} side='top'>
          <button aria-label={copy.refresh} className='atlas-icon-btn' onClick={load} type='button'>
            ↻
          </button>
        </Tip>
      </div>

      {error && (
        <div className='atlas-error' role='alert'>
          {error}
        </div>
      )}
      {loading && !overlay && <div className='atlas-panel-empty'>{copy.loading}</div>}

      {overlay && empty && <div className='atlas-panel-empty'>{copy.noEntries}</div>}

      {overlay && section === 'days' && days.length > 0 && (
        <ul className='atlas-list'>
          {days.map(day => (
            <li className='atlas-day' key={day.date}>
              <details>
                <summary>
                  <span className='atlas-day-date'>{day.date}</span>
                  <em>
                    {day.session_count} · {day.message_count}
                  </em>
                </summary>
                <div className='atlas-day-body'>
                  {day.snippets.length === 0 && <div className='atlas-muted'>{copy.noEntries}</div>}
                  {day.snippets.map((snippet, index) => (
                    <button
                      className='atlas-snippet'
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
        <ul className='atlas-list'>
          {subjects.map(subject => (
            <li className='atlas-subject' key={subject.slug}>
              <details>
                <summary>
                  <span>{subject.name}</span>
                  <em>{subject.count}</em>
                </summary>
                <div className='atlas-day-body'>
                  {subject.snippet && <p className='atlas-muted'>{subject.snippet}</p>}
                  {subject.snippets.map(snippet => (
                    <button
                      className='atlas-snippet'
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
        <ul className='atlas-list'>
          {recent.map(session => (
            <li key={session.id}>
              <button className='atlas-session-row' onClick={() => open(session.id)} type='button'>
                <span className='atlas-session-title'>{session.title}</span>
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

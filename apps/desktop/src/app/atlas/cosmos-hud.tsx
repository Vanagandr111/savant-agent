/** Ultra-light cosmo HUD: one search line, mono toggles, telemetry, hotkeys. */

import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'

import { cn } from '@/lib/utils'
import type { AtlasTranslations } from '@/i18n/types_atlas'

export interface CosmosRecentItem {
  path: string
  title: string
  time?: string
}

export interface CosmosTelemetry {
  notes: number
  links: number
  cores: number
  recent: CosmosRecentItem[]
  sparkline: number[]
}

export interface CosmosHudProps {
  copy: AtlasTranslations
  query: string
  onQueryChange: (value: string) => void
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  matchCount: number
  showOrbits: boolean
  showNames: boolean
  tour: boolean
  onToggleOrbits: () => void
  onToggleNames: () => void
  onToggleTour: () => void
  onToggleHud: () => void
  settingsOpen: boolean
  onToggleSettings: () => void
  quality: 'high' | 'balanced' | 'performance'
  onQualityChange: (value: 'high' | 'balanced' | 'performance') => void
  density: 'low' | 'medium' | 'high'
  onDensityChange: (value: 'low' | 'medium' | 'high') => void
  hideSuns: boolean
  onToggleHideSuns: () => void
  explorerCollapsed: boolean
  telemetry: CosmosTelemetry
  onRecentSelect?: (path: string) => void
}

function Sparkline({ values }: { values: number[] }) {
  const width = 166
  const height = 26
  const max = Math.max(1, ...values)
  const points = values
    .map((value, index) => {
      const x = values.length <= 1 ? width : (index / (values.length - 1)) * width
      const y = height - 3 - (value / max) * (height - 7)
      return `${x.toFixed(1)},${y.toFixed(1)}`
    })
    .join(' ')
  const base = `0,${height} ${points} ${width},${height}`
  return (
    <svg aria-hidden='true' className='atlas-cosmos-sparkline' height={height} viewBox={`0 0 ${width} ${height}`} width='100%'>
      <polygon fill='rgba(237, 234, 226, 0.07)' points={base} />
      <polyline fill='none' points={points} stroke='rgba(237, 234, 226, 0.52)' strokeWidth='1' />
      <circle cx={width} cy={height - 3 - ((values[values.length - 1] ?? 0) / max) * (height - 7)} fill='rgba(237, 234, 226, 0.85)' r='1.6' />
    </svg>
  )
}

export function CosmosHud({
  copy,
  query,
  onQueryChange,
  onSearchKeyDown,
  searchInputRef,
  matchCount,
  showOrbits,
  showNames,
  tour,
  onToggleOrbits,
  onToggleNames,
  onToggleTour,
  onToggleHud,
  settingsOpen,
  onToggleSettings,
  quality,
  onQualityChange,
  density,
  onDensityChange,
  hideSuns,
  onToggleHideSuns,
  explorerCollapsed,
  telemetry,
  onRecentSelect
}: CosmosHudProps) {
  const qualityLabel = {
    high: copy.galaxyQualityHigh,
    balanced: copy.galaxyQualityBalanced,
    performance: copy.galaxyQualityPerformance
  }
  const densityLabel = {
    low: copy.galaxyDensityLow,
    medium: copy.galaxyDensityMedium,
    high: copy.galaxyDensityHigh
  }

  return (
    <div className='atlas-cosmos-hud' data-slot='atlas-cosmos-hud'>
      <div className='atlas-cosmos-search' data-slot='atlas-cosmos-search'>
        <span aria-hidden className='atlas-cosmos-search-icon'>
          ⌕
        </span>
        <input
          aria-label={copy.galaxySearchPlaceholder}
          className='atlas-cosmos-search-input'
          onChange={event => onQueryChange(event.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder={copy.galaxySearchPlaceholder}
          ref={searchInputRef}
          spellCheck={false}
          value={query}
        />
        {query.trim() && <span className='atlas-cosmos-search-count'>{matchCount}</span>}
      </div>

      <div className='atlas-cosmos-toggles' data-slot='atlas-cosmos-toggles'>
        <button aria-pressed={showOrbits} className={cn(showOrbits && 'is-active')} onClick={onToggleOrbits} type='button'>
          {copy.galaxyOrbits}
        </button>
        <i>·</i>
        <button aria-pressed={showNames} className={cn(showNames && 'is-active')} onClick={onToggleNames} type='button'>
          {copy.galaxyNames}
        </button>
        <i>·</i>
        <button onClick={onToggleHud} title='O' type='button'>
          {copy.galaxyHud}
        </button>
        <i>·</i>
        <button aria-pressed={tour} className={cn(tour && 'is-active')} onClick={onToggleTour} type='button'>
          {copy.galaxyTour}
        </button>
        <i>·</i>
        <button
          aria-expanded={settingsOpen}
          aria-label={copy.galaxySettings}
          className={cn('atlas-cosmos-gear', settingsOpen && 'is-active')}
          onClick={onToggleSettings}
          type='button'
        >
          ⚙
        </button>
        {settingsOpen && (
          <div className='atlas-cosmos-settings' role='dialog'>
            <label>
              <span>{copy.galaxyQuality}</span>
              <select value={quality} onChange={event => onQualityChange(event.target.value as typeof quality)}>
                <option value='high'>{qualityLabel.high}</option>
                <option value='balanced'>{qualityLabel.balanced}</option>
                <option value='performance'>{qualityLabel.performance}</option>
              </select>
            </label>
            <label>
              <span>{copy.galaxyDensity}</span>
              <select value={density} onChange={event => onDensityChange(event.target.value as typeof density)}>
                <option value='low'>{densityLabel.low}</option>
                <option value='medium'>{densityLabel.medium}</option>
                <option value='high'>{densityLabel.high}</option>
              </select>
            </label>
            <label className='atlas-cosmos-setting-check'>
              <input checked={hideSuns} onChange={onToggleHideSuns} type='checkbox' />
              <span>{copy.galaxyHideSuns}</span>
            </label>
          </div>
        )}
      </div>

      {explorerCollapsed && (
        <aside className='atlas-cosmos-telemetry' data-slot='atlas-cosmos-telemetry'>
          <section>
            <h4>{copy.galaxyRecent}</h4>
            <div className='atlas-cosmos-recent'>
              {telemetry.recent.length === 0 ? (
                <span className='atlas-cosmos-muted'>—</span>
              ) : (
                telemetry.recent.map(item => (
                  <button key={item.path} onClick={() => onRecentSelect?.(item.path)} title={item.path} type='button'>
                    <span>{item.title}</span>
                    {item.time && <em>{item.time}</em>}
                  </button>
                ))
              )}
            </div>
          </section>
          <Sparkline values={telemetry.sparkline} />
          <section className='atlas-cosmos-stats'>
            <h4>{copy.galaxyAtlas}</h4>
            <div>
              <span>{copy.galaxyStatNotes}</span>
              <strong>{telemetry.notes}</strong>
            </div>
            <div>
              <span>{copy.galaxyStatLinks}</span>
              <strong>{telemetry.links}</strong>
            </div>
            <div>
              <span>{copy.galaxyStatCores}</span>
              <strong>{telemetry.cores}</strong>
            </div>
          </section>
        </aside>
      )}

      <div className='atlas-cosmos-hotkeys' data-slot='atlas-cosmos-hotkeys'>
        {copy.galaxyHotkeys}
      </div>
    </div>
  )
}

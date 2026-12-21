/** Ultra-light cosmo HUD: one search line, mono toggles, telemetry, hotkeys. */

import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'

import { Tip } from '@/components/ui/tooltip'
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
  starDensity: number
  onStarDensityChange: (value: number) => void
  rim: number
  onRimChange: (value: number) => void
  ringTilt: number
  onRingTiltChange: (value: number) => void
  glow: number
  onGlowChange: (value: number) => void
  linkLines: number
  onLinkLinesChange: (value: number) => void
  showCrossLinks: boolean
  onShowCrossLinksChange: (value: boolean) => void
  comets: boolean
  onCometsChange: (value: boolean) => void
  hideSuns: boolean
  onHideSunsToggle: () => void
  explorerCollapsed: boolean
  telemetry: CosmosTelemetry
  onRecentSelect?: (path: string) => void
  onOpenModels?: () => void
  onRecenter?: () => void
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
  starDensity,
  onStarDensityChange,
  rim,
  onRimChange,
  ringTilt,
  onRingTiltChange,
  glow,
  onGlowChange,
  linkLines,
  onLinkLinesChange,
  showCrossLinks,
  onShowCrossLinksChange,
  comets,
  onCometsChange,
  hideSuns,
  onHideSunsToggle,
  explorerCollapsed,
  telemetry,
  onRecentSelect,
  onOpenModels,
  onRecenter
}: CosmosHudProps) {
  const qualityLabel = {
    high: copy.galaxyQualityHigh,
    balanced: copy.galaxyQualityBalanced,
    performance: copy.galaxyQualityPerformance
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
        <Tip label='Вернуться к центру галактики (Esc)' side='bottom'>
          <button className='atlas-cosmos-center' onClick={onRecenter} type='button'>
            ⌖ Центр
          </button>
        </Tip>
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
            <label className='atlas-cosmos-setting-range'>
              <span>
                {copy.galaxyDarkRim}
                <em>{Math.round(rim)}%</em>
              </span>
              <input max={100} min={0} onChange={event => onRimChange(Number(event.target.value))} type='range' value={rim} />
            </label>
            <label className='atlas-cosmos-setting-range'>
              <span>
                {copy.galaxyRingTilt}
                <em>{Math.round(ringTilt)}%</em>
              </span>
              <input max={180} min={0} onChange={event => onRingTiltChange(Number(event.target.value))} step={5} type='range' value={ringTilt} />
            </label>
            <label className='atlas-cosmos-setting-range'>
              <span>
                {copy.galaxyStarDensity}
                <em>{Math.round(starDensity * 100)}%</em>
              </span>
              <input max={1.2} min={0.2} onChange={event => onStarDensityChange(Number(event.target.value))} step={0.05} type='range' value={starDensity} />
            </label>
            <label className='atlas-cosmos-setting-range'>
              <span>
                {copy.galaxyGlow}
                <em>{Math.round(glow)}%</em>
              </span>
              <input max={180} min={30} onChange={event => onGlowChange(Number(event.target.value))} step={5} type='range' value={glow} />
            </label>
            <label className='atlas-cosmos-setting-range'>
              <span>
                {copy.galaxyLinkLines}
                <em>{Math.round(linkLines)}%</em>
              </span>
              <input max={100} min={0} onChange={event => onLinkLinesChange(Number(event.target.value))} type='range' value={linkLines} />
            </label>
            <label className='atlas-cosmos-setting-check'>
              <input checked={showCrossLinks} onChange={event => onShowCrossLinksChange(event.target.checked)} type='checkbox' />
              <span>Межъядерные связи</span>
            </label>
            <label className='atlas-cosmos-setting-check'>
              <input checked={comets} onChange={event => onCometsChange(event.target.checked)} type='checkbox' />
              <span>{copy.galaxyComets}</span>
            </label>
            <label className='atlas-cosmos-setting-check'>
              <input checked={hideSuns} onChange={onHideSunsToggle} type='checkbox' />
              <span>{copy.galaxyHideSuns}</span>
            </label>
            <label>
              <span>{copy.galaxyQuality}</span>
              <select value={quality} onChange={event => onQualityChange(event.target.value as typeof quality)}>
                <option value='high'>{qualityLabel.high}</option>
                <option value='balanced'>{qualityLabel.balanced}</option>
                <option value='performance'>{qualityLabel.performance}</option>
              </select>
            </label>
            {onOpenModels && (
              <button className='atlas-cosmos-models-link' onClick={onOpenModels} type='button'>
                Модели → Настройки
              </button>
            )}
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

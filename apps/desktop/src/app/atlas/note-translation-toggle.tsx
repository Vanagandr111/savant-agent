import { Tip } from '@/components/ui/tooltip'

import { cn } from '@/lib/utils'

import type { NoteTranslationState } from './use-note-translation'

/** Compact EN | RU toggle for the graph card and note tab header. */
export function NoteTranslationToggle({ translation }: { translation: NoteTranslationState }) {
  const { lang, loading, stale, progress, choose, refresh } = translation
  return (
    <span className='atlas-translate-toggle' data-slot='atlas-translate-toggle'>
      <Tip label='Оригинал заметки (EN)'>
        <button
          className={cn('atlas-translate-btn', lang === 'en' && 'is-active')}
          onClick={() => void choose('en')}
          type='button'
        >
          EN
        </button>
      </Tip>
      <Tip label='Перевести заметку на русский. Shift+клик — перевести заново полностью'>
        <button
          aria-label='Перевести заметку на русский'
          className={cn('atlas-translate-btn', lang === 'ru' && 'is-active')}
          disabled={loading}
          onClick={event => void choose('ru', event.shiftKey)}
          type='button'
        >
          {loading ? '…' : 'RU'}
        </button>
      </Tip>
      {loading && progress && progress.total > 0 && (
        <span className='atlas-translate-progress' data-slot='atlas-translate-progress'>
          Перевод: {progress.done}/{progress.total}…
        </span>
      )}
      {lang === 'ru' && stale && !loading && (
        <Tip label='Файл изменился — обновить перевод (доперевести только новое)'>
          <button
            aria-label='Обновить перевод'
            className='atlas-translate-stale'
            onClick={() => void refresh()}
            type='button'
          >
            ↻
          </button>
        </Tip>
      )}
    </span>
  )
}

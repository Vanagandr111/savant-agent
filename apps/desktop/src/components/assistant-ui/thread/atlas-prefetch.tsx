import { useState } from 'react'

import { useI18n } from '@/i18n'
import type { AtlasPrefetchMeta } from '@/lib/atlas-tools'

export function AtlasPrefetchPlaque({ meta }: { meta: AtlasPrefetchMeta }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const notes = meta?.notes || []
  if (!notes.length) return null
  const core = meta.core_name || meta.core || ''
  return (
    <div className="max-w-[60%] self-start" data-slot="aui_atlas-prefetch">
      <button
        aria-expanded={open}
        className="flex items-center gap-1.5 rounded-full border border-[rgba(212,179,106,.45)] bg-[rgba(212,179,106,.08)] px-2.5 py-0.5 text-[11px] text-[#D4B36A]"
        onClick={() => setOpen(v => !v)}
        type="button"
      >
        <span aria-hidden>✦</span>
        <span>{t.atlas.prefetched(notes.length, core)}</span>
        <span className="opacity-60">{open ? '▾' : '▸'}</span>
      </button>
      {open ? (
        <ul className="mt-1 ms-2 list-none space-y-0.5 border-s border-[rgba(212,179,106,.25)] ps-3 text-[11px]">
          {notes.map(note => (
            <li className="text-(--ui-text-secondary)" key={note.path}>
              <span className="font-mono text-[#D4B36A]">[[{note.path}]]</span>
              {note.title ? <span> — {note.title}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

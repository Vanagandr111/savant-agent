export type AtlasToolSummary = { reads: number; writes: number; searches: number; total: number }

const ATLAS_LABELS: Record<string, string> = {
  atlas_map: 'обзор ядра',
  atlas_search: 'поиск',
  atlas_read: 'чтение заметки',
  atlas_links: 'связи',
  atlas_core_digest: 'сводка ядра',
  atlas_upsert_note: 'запись заметки',
  atlas_delete_note: 'удаление заметки',
  atlas_file_back: 'возврат файла',
  atlas_generate_architecture: 'архитектура'
}

export function isAtlasTool(name: string | undefined | null): boolean {
  return typeof name === 'string' && name.startsWith('atlas_')
}

export function atlasToolLabel(name: string, args?: Record<string, unknown> | null): string {
  const label = ATLAS_LABELS[name] || name.replace(/^atlas_/, '').replace(/_/g, ' ')
  const rec = args && typeof args === 'object' ? args : {}
  const hint =
    (typeof rec.path === 'string' && rec.path) ||
    (typeof rec.query === 'string' && rec.query) ||
    (typeof rec.id === 'string' && rec.id) ||
    (typeof rec.slug === 'string' && rec.slug) ||
    ''
  return `Атлас · ${label}${hint ? `: ${hint}` : ''}`
}

export function summarizeAtlasTools(parts: readonly { type?: string; toolName?: string }[]): AtlasToolSummary {
  let reads = 0
  let writes = 0
  let searches = 0
  let total = 0
  for (const part of parts) {
    if (part?.type !== 'tool-call' || !isAtlasTool(part.toolName)) continue
    total += 1
    if (part.toolName === 'atlas_search' || part.toolName === 'atlas_map' || part.toolName === 'atlas_core_digest') searches += 1
    else if (part.toolName === 'atlas_upsert_note' || part.toolName === 'atlas_delete_note' || part.toolName === 'atlas_file_back' || part.toolName === 'atlas_generate_architecture') writes += 1
    else reads += 1
  }
  return { reads, writes, searches, total }
}

export function atlasSummaryLabel(summary: AtlasToolSummary): string {
  if (!summary || !summary.total) return ''
  const parts: string[] = []
  if (summary.searches) parts.push(`${summary.searches} ${summary.searches === 1 ? 'поиск' : 'поиска'}`)
  if (summary.reads) parts.push(`${summary.reads} ${summary.reads === 1 ? 'чтение' : 'чтения'}`)
  if (summary.writes) parts.push(`${summary.writes} ${summary.writes === 1 ? 'запись' : 'записи'}`)
  if (!parts.length) return `Атлас: ${summary.total}`
  return `Атлас: ${parts.join(', ')}`
}

export type AtlasPrefetchNote = { path: string; title: string }
export type AtlasPrefetchMeta = { core?: null | string; core_name?: null | string; notes: AtlasPrefetchNote[] }

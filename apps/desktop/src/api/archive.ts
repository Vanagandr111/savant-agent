/**
 * Native Archive memory API client (Savant Desktop).
 *
 * The local archive vault/graph/editor/session-overlay design adapts patterns
 * from brain-graph (MIT, PIR8-Software/hermes-brain-graph) and
 * hermes-memory-wiki (MIT, NousResearch); routes are served natively by
 * hermes_cli/web_routers/archive.py under /api/archive.
 */

import { connectionScoped, hermesApi, profileScoped } from './client'

const scope = () => ({ ...profileScoped(), ...connectionScoped() })

export interface ArchiveCoreMeta {
  slug: string
  name: string
  root?: string
  project_id?: string
  notes: number
  links: number
  color: string
  is_main?: boolean
  is_core_hub?: boolean
  architecture?: string
  architecture_status?: string
}

export interface ArchiveNode {
  id: string
  path: string
  title: string
  core: string
  category: string
  type?: string
  tags?: string[]
  reviewed: boolean
  auto_generated: boolean
  degree: number
  is_core_hub: boolean
  unresolved: boolean
}

export interface ArchiveEdge {
  id?: string
  source: string
  target: string
  raw?: string
  cross_core: boolean
  unresolved: boolean
}

export interface ArchiveActiveCore {
  slug?: string
  name?: string
  root?: string
  core_exists?: boolean
  hint?: string
  architecture_status?: string
}

export interface ArchiveGraph {
  ok: boolean
  scope: 'all' | 'core'
  core: string | null
  q: string
  nodes: ArchiveNode[]
  edges: ArchiveEdge[]
  cores: ArchiveCoreMeta[]
  active_core?: ArchiveActiveCore | null
}

export interface ArchiveTreeItem {
  id: string
  path: string
  name: string
  kind: 'folder' | 'note'
  notes_count: number
  children?: ArchiveTreeItem[]
  title?: string
  core?: string
  type?: string
  category?: string
  reviewed?: boolean
  auto_generated?: boolean
}

export interface ArchiveTreeCore extends ArchiveTreeItem {
  slug: string
  color: string
  root?: string
  project_id?: string
  links_count?: number
  index_path?: string
  architecture?: string
  architecture_status?: string
}

export interface ArchiveTree {
  ok: boolean
  archive_root: string
  main: ArchiveTreeCore
  cores: ArchiveTreeCore[]
}

export interface ArchiveLink {
  raw?: string
  path?: string | null
  title?: string
  resolved?: boolean
}

export interface ArchiveNote {
  ok: boolean
  path: string
  content: string
  frontmatter: Record<string, unknown>
  title: string
  core: string
  category: string
  reviewed: boolean
  auto_generated: boolean
  version: string
  size: number
  backlinks: Array<{ path: string; title?: string; core?: string }>
  outlinks: ArchiveLink[]
  moved?: boolean
  old_path?: string
  rewritten_sources?: string[]
  restored?: boolean
}

export interface ArchiveTrashItem {
  id: string
  trash_id: string
  path: string
  title?: string
  core?: string
  deleted_at?: string
  version?: string
  size?: number
  available?: boolean
}

export interface ArchiveSearchResult {
  ok: boolean
  query: string
  mode: string
  core: string | null
  active_core: string | null
  count: number
  results: Array<{
    path: string
    title: string
    snippet: string
    reason: string
    core?: string
    score?: number
  }>
}

export interface ArchiveLinkSuggestion {
  path: string
  target: string
  title: string
  core: string
}

export interface ArchiveScanJob {
  ok: boolean
  job_id: string
  status: 'queued' | 'running' | 'done' | 'error'
  result?: {
    ok: boolean
    status: string
    slug: string
    architecture_path: string
    core_dir: string
    cards_created: number
    cards_updated: number
    cards_skipped: number
    notes_total: number
    hint?: string
    error?: string
  } | null
  error?: string | null
}

export interface ArchiveSessionsOverlay {
  ok: boolean
  session_count: number
  subjects: Array<{
    slug: string
    name: string
    count: number
    session_count?: number
    sessions: string[]
    snippet?: string
    snippets: Array<{ session_id: string; title: string; text: string; timestamp: number }>
  }>
  days: Array<{
    date: string
    session_count: number
    message_count: number
    sessions: string[]
    snippets: Array<{ session_id: string; title: string; role?: string; text: string; timestamp: number }>
  }>
  recent_sessions: Array<{
    id: string
    title: string
    source: string
    started_at: number
    last_active: number
    preview: string
    message_count?: number
    cwd?: string
  }>
  filter?: { core: string | null; root: string }
  info?: string
}

export interface ArchiveSessionDetail {
  ok: boolean
  date?: string
  slug?: string
  day?: ArchiveSessionsOverlay['days'][number]
  subject?: ArchiveSessionsOverlay['subjects'][number]
  session_ids: string[]
  sessions?: ArchiveSessionsOverlay['recent_sessions']
}

export interface ArchiveAudit {
  ok: boolean
  memory: string[]
  user: string[]
  memory_count: number
  user_count: number
  pending: Array<{ id?: string; action?: string; created_at?: string; summary?: string }>
  pending_count?: number
  memory_path?: string
  user_path?: string
  integration?: {
    memory_provider: string
    vault_present: boolean
    active_cores: Array<{
      slug: string
      name: string
      root: string
      notes: number
      links: number
      architecture?: string
    }>
    cores_count: number
    notes_total: number
    links_total: number
  }
}

export interface ArchiveLogs {
  ok: boolean
  core: string
  path: string
  lines: string[]
  total_lines: number
}

function query(params: Record<string, string | number | boolean | undefined | null>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') {
      continue
    }
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.length ? `?${parts.join('&')}` : ''
}

export function getArchiveGraph(params: {
  scope?: 'all' | 'core'
  core?: string
  q?: string
} = {}): Promise<ArchiveGraph> {
  return hermesApi<ArchiveGraph>({
    ...scope(),
    path: `/api/archive/graph${query({ scope: params.scope || 'all', core: params.core || '', q: params.q || '' })}`
  })
}

export function getArchiveTree(): Promise<ArchiveTree> {
  return hermesApi<ArchiveTree>({ ...scope(), path: '/api/archive/tree' })
}

export function getArchiveNote(path: string): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({ ...scope(), path: `/api/archive/note${query({ path })}` })
}

export function saveArchiveNote(path: string, content: string, expectedVersion: string): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({
    ...scope(),
    path: '/api/archive/note',
    method: 'PUT',
    body: { path, content, expected_version: expectedVersion }
  })
}

export function toggleArchiveReviewed(
  path: string,
  reviewed: boolean,
  expectedVersion?: string
): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({
    ...scope(),
    path: '/api/archive/note/reviewed',
    method: 'PATCH',
    body: { path, reviewed, expected_version: expectedVersion || null }
  })
}

export function createArchiveNote(body: {
  core: string
  category: string
  slug: string
  title: string
  body: string
  tags?: string[]
  links?: string[]
  reviewed?: boolean
}): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({ ...scope(), path: '/api/archive/note', method: 'POST', body })
}

export function moveArchiveNote(
  path: string,
  newPath: string,
  expectedVersion: string,
  rewriteLinks = true
): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({
    ...scope(),
    path: '/api/archive/move',
    method: 'POST',
    body: { path, new_path: newPath, expected_version: expectedVersion, rewrite_links: rewriteLinks }
  })
}

export function deleteArchiveNote(path: string, confirmed: boolean, expectedVersion: string): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({
    ...scope(),
    path: '/api/archive/delete',
    method: 'POST',
    body: { path, confirmed, expected_version: expectedVersion }
  })
}

export function getArchiveTrash(): Promise<{ ok: boolean; items: ArchiveTrashItem[]; count: number }> {
  return hermesApi({ ...scope(), path: '/api/archive/trash' })
}

export function restoreArchiveTrash(trashId: string): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({
    ...scope(),
    path: '/api/archive/restore',
    method: 'POST',
    body: { trash_id: trashId }
  })
}

export function searchArchiveNotes(
  q: string,
  core?: string,
  mode: 'hybrid' | 'fts' = 'hybrid',
  limit = 8
): Promise<ArchiveSearchResult> {
  return hermesApi<ArchiveSearchResult>({
    ...scope(),
    path: `/api/archive/search${query({ q, core: core || '', mode, limit })}`
  })
}

export function completeArchiveLink(
  q: string,
  core?: string
): Promise<{ ok: boolean; suggestions: Array<{ path: string; target: string; title: string; core: string }> }> {
  return hermesApi({
    ...scope(),
    path: `/api/archive/complete-link${query({ q, core: core || '', limit: 16 })}`
  })
}

export function resolveArchiveLink(
  target: string,
  from?: string
): Promise<{ ok: boolean; resolved: boolean; path: string | null; exists: boolean }> {
  return hermesApi({
    ...scope(),
    path: `/api/archive/resolve-link${query({ target, from: from || '' })}`
  })
}

export function startArchiveScan(body: { root_path?: string; slug?: string; force?: boolean }): Promise<ArchiveScanJob> {
  return hermesApi<ArchiveScanJob>({ ...scope(), path: '/api/archive/scan', method: 'POST', body })
}

export function getArchiveScanStatus(jobId: string): Promise<ArchiveScanJob> {
  return hermesApi<ArchiveScanJob>({
    ...scope(),
    path: `/api/archive/scan/status${query({ job_id: jobId })}`
  })
}

export function getArchiveLogs(core = '_core', limit = 100): Promise<ArchiveLogs> {
  return hermesApi<ArchiveLogs>({ ...scope(), path: `/api/archive/logs${query({ core, limit })}` })
}

export function getArchiveSessions(): Promise<ArchiveSessionsOverlay> {
  return getArchiveSessionsOverview()
}

export function getArchiveSessionsOverview(
  params: {
    limit?: number
    subject_limit?: number
    day_limit?: number
    core?: string
    cwd?: string
  } = {}
): Promise<ArchiveSessionsOverlay> {
  return hermesApi<ArchiveSessionsOverlay>({
    ...scope(),
    path: `/api/archive/sessions/overview${query(params)}`
  })
}

export function getArchiveSessionDay(
  date: string,
  params: { core?: string; cwd?: string } = {}
): Promise<ArchiveSessionDetail> {
  return hermesApi<ArchiveSessionDetail>({
    ...scope(),
    path: `/api/archive/sessions/days/${encodeURIComponent(date)}${query(params)}`
  })
}

export function getArchiveSessionSubject(
  slug: string,
  params: { core?: string; cwd?: string } = {}
): Promise<ArchiveSessionDetail> {
  return hermesApi<ArchiveSessionDetail>({
    ...scope(),
    path: `/api/archive/sessions/subjects/${encodeURIComponent(slug)}${query(params)}`
  })
}

export function getArchiveAudit(): Promise<ArchiveAudit> {
  return hermesApi<ArchiveAudit>({ ...scope(), path: '/api/archive/audit' })
}

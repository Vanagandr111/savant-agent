/**
 * Typed client for the native Archive API (`/api/archive/*`).
 *
 * Routes are served natively by `hermes_cli/web_routers/archive.py`. The
 * vault/link-graph contract (optimistic `expected_version`, trash, wikilink
 * completion) adapts brain-graph (MIT, PIR8-Software/hermes-brain-graph);
 * the session overlay + memory audit adapt hermes-memory-wiki (MIT,
 * NousResearch) — both reimplemented natively for Savant.
 */

import { connectionScoped, hermesApi, profileScoped } from '@/api/client'

import type { GraphEdge, GraphNode } from './graph-model'

const scope = () => ({ ...profileScoped(), ...connectionScoped() })

/** One core's row in the graph/tree payloads (server colour included). */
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
  /** `up to date` | `stale` | `missing` (ARCHITECTURE.md freshness). */
  architecture_status?: string
}

/** `GET /api/archive/graph`. */
export interface ArchiveGraph {
  ok: boolean
  scope: 'all' | 'core'
  core: string | null
  q: string
  nodes: GraphNode[]
  edges: GraphEdge[]
  cores: ArchiveCoreMeta[]
  active_core?: ArchiveActiveCore | null
}

export interface ArchiveActiveCore {
  slug?: string
  name?: string
  root?: string
  core_exists?: boolean
  hint?: string
  architecture_status?: string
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
  core?: string
}

/** `GET/PUT/POST /api/archive/note`, PATCH reviewed, move/delete/restore results. */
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
  created?: boolean
  similar_existing?: string[]
  moved?: boolean
  old_path?: string
  rewritten_sources?: string[]
  restored?: boolean
  trash_id?: string
}

/** A refused write: the note changed on disk (HTTP 409). */
export interface ArchiveConflict {
  conflict: true
  /** The version the server holds now — pass it back to overwrite deliberately. */
  server_version: string
}

export type ArchiveWriteResult = ArchiveNote | ArchiveConflict

export function isArchiveConflict(value: ArchiveWriteResult): value is ArchiveConflict {
  return typeof value === 'object' && value !== null && 'conflict' in value && value.conflict === true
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
  query?: string
  mode?: string
  core?: string | null
  active_core?: string | null
  count?: number
  results: Array<{
    path: string
    title: string
    snippet?: string
    reason?: string
    core?: string
    score?: number
  }>
}

export interface ArchiveLinkSuggestion {
  path: string
  target: string
  title: string
  core: string
  rank?: number
}

export interface ArchiveResolveResult {
  ok: boolean
  target: string
  from?: string
  resolved: boolean
  path: string | null
  exists: boolean
}

export interface ArchiveScanJob {
  ok: boolean
  job_id: string
  status: 'queued' | 'running' | 'done' | 'error'
  root_path?: string | null
  slug?: string | null
  force?: boolean
  started_at?: string
  finished_at?: string | null
  result?: {
    ok: boolean
    status?: string
    slug?: string
    root?: string
    architecture_path?: string
    core_dir?: string
    cards_created?: number
    cards_updated?: number
    cards_unchanged?: number
    cards_skipped?: number
    notes_total?: number
    links_total?: number
    hint?: string
    error?: string
  } | null
  error?: string | null
}

export interface ArchiveSessionSlice {
  id: string
  title: string
  source: string
  started_at: number
  last_active: number
  preview: string
  message_count?: number
  cwd?: string
}

export interface ArchiveSessionsOverlay {
  ok: boolean
  session_count: number
  subjects: Array<{
    slug: string
    name: string
    count: number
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
  recent_sessions: ArchiveSessionSlice[]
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
  sessions?: ArchiveSessionSlice[]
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

export interface ArchiveLibrarianJob {
  ok?: boolean
  id?: string
  job_id: string
  kind: 'ingest' | 'fileback' | 'lint' | 'ensure_core'
  status: 'queued' | 'running' | 'done' | 'error'
  progress?: string
  core?: string | null
  session_id?: string | null
  created_at?: string
  updated_at?: string
  started_at?: string | null
  finished_at?: string | null
  attempts?: number
  error?: string | null
  result?: Record<string, unknown> | null
  deduplicated?: boolean
}

export interface ArchiveLintIssue {
  type: string
  path?: string
  target?: string
  other?: string
  core?: string
  reason?: string
  message?: string
  [key: string]: unknown
}

export interface ArchiveLintReport {
  ok?: boolean
  schema?: string
  generated_at?: string
  scope?: string
  core?: string
  cores?: Record<string, ArchiveLintReport>
  issues?: ArchiveLintIssue[]
  total_issues?: number
  fixed_index?: boolean
  llm_used?: boolean
  report_path?: string
}

export interface ArchivePendingProposal {
  id: string
  kind: string
  core: string
  target_paths: string[]
  reason: string
  preview_diff?: string
  payload?: Record<string, unknown>
  created_at?: string
  status: 'pending' | 'approved' | 'rejected' | string
  decided_at?: string
}

export interface ArchivePendingList {
  ok: boolean
  proposals: ArchivePendingProposal[]
  count: number
  pending_count?: number
  path?: string
}

export interface ArchiveLibrarianStatus {
  ok: boolean
  jobs: ArchiveLibrarianJob[]
  active: string[]
  active_count: number
  last_ingest?: ArchiveLibrarianJob | null
  last_lint?: ArchiveLibrarianJob | null
  last_report?: ArchiveLintReport | null
}

export function postLibrarianIngest(body: {
  core?: string
  session_id?: string
  cwd?: string
  source?: string
  use_raw?: boolean
} = {}): Promise<ArchiveLibrarianJob> {
  return hermesApi<ArchiveLibrarianJob>({
    ...scope(),
    path: '/api/archive/librarian/ingest',
    method: 'POST',
    body
  })
}

export function postLibrarianLint(body: {
  core?: string
  all_cores?: boolean
  fix_index?: boolean
  use_llm?: boolean
} = {}): Promise<ArchiveLibrarianJob> {
  return hermesApi<ArchiveLibrarianJob>({
    ...scope(),
    path: '/api/archive/librarian/lint',
    method: 'POST',
    body
  })
}

export function postLibrarianEvolve(body: { core?: string; use_llm?: boolean } = {}): Promise<ArchiveLibrarianJob> {
  return hermesApi<ArchiveLibrarianJob>({
    ...scope(),
    path: '/api/archive/librarian/evolve',
    method: 'POST',
    body
  })
}

export function getLibrarianPending(params: { include_all?: boolean; core?: string } = {}): Promise<ArchivePendingList> {
  return hermesApi<ArchivePendingList>({
    ...scope(),
    path: `/api/archive/librarian/pending${query({
      include_all: params.include_all ? true : undefined,
      core: params.core || ''
    })}`
  })
}

export function postPendingDecision(proposalId: string, action: 'approve' | 'reject'): Promise<Record<string, unknown>> {
  return hermesApi<Record<string, unknown>>({
    ...scope(),
    path: `/api/archive/librarian/pending/${encodeURIComponent(proposalId)}/${action}`,
    method: 'POST'
  })
}

export function getLibrarianStatus(params: { core?: string } = {}): Promise<ArchiveLibrarianStatus> {
  return hermesApi<ArchiveLibrarianStatus>({
    ...scope(),
    path: `/api/archive/librarian/status${query({ core: params.core || '' })}`
  })
}

export interface ArchiveLogs {
  ok: boolean
  core: string
  path: string
  lines: string[]
  total_lines: number
  stage?: string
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

/** The HTTP status a REST error carries (`err.statusCode`), NaN when it carries none. */
function statusOf(error: unknown): number {
  return Number(error && typeof error === 'object' ? (error as { statusCode?: unknown }).statusCode : NaN)
}

/**
 * Run a version-checked write and turn a 409 into a typed conflict carrying the
 * server's current version, so the editor can offer reload/overwrite instead of
 * parsing an error string.
 */
async function withConflict(notePath: string, run: () => Promise<ArchiveNote>): Promise<ArchiveWriteResult> {
  try {
    return await run()
  } catch (error) {
    if (statusOf(error) !== 409) {
      throw error
    }
    const current = await getArchiveNote(notePath)
    return { conflict: true, server_version: current.version }
  }
}

// ── Reads ────────────────────────────────────────────────────────────────────

export function getArchiveGraph(params: { scope?: 'all' | 'core'; core?: string; q?: string } = {}): Promise<ArchiveGraph> {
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

export function getArchiveTrash(): Promise<{ ok: boolean; items: ArchiveTrashItem[]; count: number }> {
  return hermesApi({ ...scope(), path: '/api/archive/trash' })
}

export function searchArchiveNotes(
  q: string,
  options: { core?: string; mode?: 'fts' | 'hybrid'; limit?: number } = {}
): Promise<ArchiveSearchResult> {
  return hermesApi<ArchiveSearchResult>({
    ...scope(),
    path: `/api/archive/search${query({ q, core: options.core || '', mode: options.mode || 'hybrid', limit: options.limit ?? 12 })}`
  })
}

export function completeArchiveLink(
  q: string,
  options: { core?: string; limit?: number } = {}
): Promise<{ ok: boolean; q: string; core?: string | null; suggestions: ArchiveLinkSuggestion[] }> {
  return hermesApi({
    ...scope(),
    path: `/api/archive/complete-link${query({ q, core: options.core || '', limit: options.limit ?? 20 })}`
  })
}

export function resolveArchiveLink(target: string, from?: string): Promise<ArchiveResolveResult> {
  return hermesApi<ArchiveResolveResult>({
    ...scope(),
    path: `/api/archive/resolve-link${query({ target, from: from || '' })}`
  })
}

export function getArchiveLogs(core = '_core', limit = 200): Promise<ArchiveLogs> {
  return hermesApi<ArchiveLogs>({ ...scope(), path: `/api/archive/logs${query({ core, limit })}` })
}

export function getArchiveSessionsOverview(
  params: { limit?: number; subject_limit?: number; day_limit?: number; core?: string; cwd?: string } = {}
): Promise<ArchiveSessionsOverlay> {
  return hermesApi<ArchiveSessionsOverlay>({
    ...scope(),
    path: `/api/archive/sessions/overview${query({
      limit: params.limit ?? 40,
      subject_limit: params.subject_limit ?? 40,
      day_limit: params.day_limit ?? 40,
      core: params.core || '',
      cwd: params.cwd || ''
    })}`
  })
}

export function getArchiveSessions(
  params: { limit?: number; subject_limit?: number; day_limit?: number; core?: string; cwd?: string } = {}
): Promise<ArchiveSessionsOverlay> {
  return getArchiveSessionsOverview(params)
}

export function getArchiveSessionDay(
  date: string,
  params: { core?: string; cwd?: string } = {}
): Promise<ArchiveSessionDetail> {
  return hermesApi<ArchiveSessionDetail>({
    ...scope(),
    path: `/api/archive/sessions/days/${encodeURIComponent(date)}${query({ core: params.core || '', cwd: params.cwd || '' })}`
  })
}

export function getArchiveSessionSubject(
  slug: string,
  params: { core?: string; cwd?: string } = {}
): Promise<ArchiveSessionDetail> {
  return hermesApi<ArchiveSessionDetail>({
    ...scope(),
    path: `/api/archive/sessions/subjects/${encodeURIComponent(slug)}${query({ core: params.core || '', cwd: params.cwd || '' })}`
  })
}

export function getArchiveAudit(): Promise<ArchiveAudit> {
  return hermesApi<ArchiveAudit>({ ...scope(), path: '/api/archive/audit' })
}

// ── Writes (409 → typed conflict) ────────────────────────────────────────────

export function putArchiveNote(path: string, content: string, expectedVersion: string): Promise<ArchiveWriteResult> {
  return withConflict(path, () =>
    hermesApi<ArchiveNote>({
      ...scope(),
      path: '/api/archive/note',
      method: 'PUT',
      body: { path, content, expected_version: expectedVersion }
    })
  )
}

export function patchArchiveReviewed(
  path: string,
  reviewed: boolean,
  expectedVersion?: string
): Promise<ArchiveWriteResult> {
  return withConflict(path, () =>
    hermesApi<ArchiveNote>({
      ...scope(),
      path: '/api/archive/note/reviewed',
      method: 'PATCH',
      body: { path, reviewed, expected_version: expectedVersion || null }
    })
  )
}

export function postArchiveNote(body: {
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

export function postArchiveMove(body: {
  path: string
  new_path: string
  expected_version: string
  rewrite_links?: boolean
}): Promise<ArchiveWriteResult> {
  return withConflict(body.path, () =>
    hermesApi<ArchiveNote>({ ...scope(), path: '/api/archive/move', method: 'POST', body: { ...body, rewrite_links: body.rewrite_links ?? true } })
  )
}

export function postArchiveDelete(body: {
  path: string
  confirmed: boolean
  expected_version: string
}): Promise<ArchiveWriteResult> {
  return withConflict(body.path, () =>
    hermesApi<ArchiveNote>({ ...scope(), path: '/api/archive/delete', method: 'POST', body })
  )
}

export function postArchiveRestore(trashId: string): Promise<ArchiveNote> {
  return hermesApi<ArchiveNote>({
    ...scope(),
    path: '/api/archive/restore',
    method: 'POST',
    body: { trash_id: trashId }
  })
}

export function postArchiveScan(body: { root_path?: string; slug?: string; force?: boolean }): Promise<ArchiveScanJob> {
  return hermesApi<ArchiveScanJob>({ ...scope(), path: '/api/archive/scan', method: 'POST', body })
}

export function getArchiveScanStatus(jobId: string): Promise<ArchiveScanJob> {
  return hermesApi<ArchiveScanJob>({ ...scope(), path: `/api/archive/scan/status${query({ job_id: jobId })}` })
}

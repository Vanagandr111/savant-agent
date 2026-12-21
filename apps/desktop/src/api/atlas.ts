/**
 * Typed client for the native Atlas API (`/api/atlas/*`).
 *
 * Routes are served natively by `hermes_cli/web_routers/atlas.py`. The
 * vault/link-graph contract (optimistic `expected_version`, trash, wikilink
 * completion) adapts brain-graph (MIT, PIR8-Software/hermes-brain-graph);
 * the session overlay + memory audit adapt hermes-memory-wiki (MIT,
 * NousResearch) — both reimplemented natively for Savant.
 */

import { connectionScoped, hermesApi, profileScoped } from '@/api/client'

import type { GraphEdge, GraphNode } from '@/app/atlas/graph-model'

const scope = () => ({ ...profileScoped(), ...connectionScoped() })

/** One core's row in the graph/tree payloads (server colour included). */
export interface AtlasCoreMeta {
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

/** `GET /api/atlas/graph`. */
export interface AtlasGraph {
  ok: boolean
  scope: 'all' | 'core'
  core: string | null
  q: string
  nodes: GraphNode[]
  edges: GraphEdge[]
  cores: AtlasCoreMeta[]
  active_core?: AtlasActiveCore | null
}

export interface AtlasActiveCore {
  slug?: string
  name?: string
  root?: string
  core_exists?: boolean
  hint?: string
  architecture_status?: string
}

export interface AtlasTreeItem {
  id: string
  path: string
  name: string
  kind: 'folder' | 'note'
  notes_count: number
  children?: AtlasTreeItem[]
  title?: string
  core?: string
  type?: string
  category?: string
  reviewed?: boolean
  auto_generated?: boolean
}

export interface AtlasTreeCore extends AtlasTreeItem {
  slug: string
  color: string
  root?: string
  project_id?: string
  links_count?: number
  index_path?: string
  architecture?: string
  architecture_status?: string
}

export interface AtlasTree {
  ok: boolean
  atlas_root: string
  main: AtlasTreeCore
  cores: AtlasTreeCore[]
}

export interface AtlasLink {
  raw?: string
  path?: string | null
  title?: string
  resolved?: boolean
  core?: string
}

/** `GET/PUT/POST /api/atlas/note`, PATCH reviewed, move/delete/restore results. */
export interface AtlasNote {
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
  outlinks: AtlasLink[]
  created?: boolean
  similar_existing?: string[]
  moved?: boolean
  old_path?: string
  rewritten_sources?: string[]
  restored?: boolean
  trash_id?: string
}

/** A refused write: the note changed on disk (HTTP 409). */
export interface AtlasConflict {
  conflict: true
  /** The version the server holds now — pass it back to overwrite deliberately. */
  server_version: string
}

export type AtlasWriteResult = AtlasNote | AtlasConflict

export function isAtlasConflict(value: AtlasWriteResult): value is AtlasConflict {
  return typeof value === 'object' && value !== null && 'conflict' in value && value.conflict === true
}

export interface AtlasTrashItem {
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

export interface AtlasSearchResult {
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

export interface AtlasLinkSuggestion {
  path: string
  target: string
  title: string
  core: string
  rank?: number
}

export interface AtlasResolveResult {
  ok: boolean
  target: string
  from?: string
  resolved: boolean
  path: string | null
  exists: boolean
}

export interface AtlasScanJob {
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

export interface AtlasSessionSlice {
  id: string
  title: string
  source: string
  started_at: number
  last_active: number
  preview: string
  message_count?: number
  cwd?: string
}

export interface AtlasSessionsOverlay {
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
  recent_sessions: AtlasSessionSlice[]
  filter?: { core: string | null; root: string }
  info?: string
}

export interface AtlasSessionDetail {
  ok: boolean
  date?: string
  slug?: string
  day?: AtlasSessionsOverlay['days'][number]
  subject?: AtlasSessionsOverlay['subjects'][number]
  session_ids: string[]
  sessions?: AtlasSessionSlice[]
}

export interface AtlasAudit {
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

export interface AtlasLibrarianJob {
  ok?: boolean
  id?: string
  job_id: string
  kind: 'ingest' | 'fileback' | 'lint' | 'ensure_core' | 'evolve' | 'delegate'
  title?: string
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

export interface AtlasLintIssue {
  type: string
  path?: string
  target?: string
  other?: string
  core?: string
  reason?: string
  message?: string
  [key: string]: unknown
}

export interface AtlasLintReport {
  ok?: boolean
  schema?: string
  generated_at?: string
  scope?: string
  core?: string
  cores?: Record<string, AtlasLintReport>
  issues?: AtlasLintIssue[]
  total_issues?: number
  fixed_index?: boolean
  llm_used?: boolean
  report_path?: string
}

export interface AtlasPendingProposal {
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

export interface AtlasPendingList {
  ok: boolean
  proposals: AtlasPendingProposal[]
  count: number
  pending_count?: number
  path?: string
}

export interface AtlasLibrarianStatus {
  ok: boolean
  jobs: AtlasLibrarianJob[]
  active: string[]
  active_count: number
  last_ingest?: AtlasLibrarianJob | null
  last_lint?: AtlasLibrarianJob | null
  last_report?: AtlasLintReport | null
}

export function postLibrarianIngest(body: {
  core?: string
  session_id?: string
  cwd?: string
  source?: string
  use_raw?: boolean
} = {}): Promise<AtlasLibrarianJob> {
  return hermesApi<AtlasLibrarianJob>({
    ...scope(),
    path: '/api/atlas/librarian/ingest',
    method: 'POST',
    body
  })
}

export function postLibrarianLint(body: {
  core?: string
  all_cores?: boolean
  fix_index?: boolean
  use_llm?: boolean
} = {}): Promise<AtlasLibrarianJob> {
  return hermesApi<AtlasLibrarianJob>({
    ...scope(),
    path: '/api/atlas/librarian/lint',
    method: 'POST',
    body
  })
}

export function postLibrarianEvolve(body: { core?: string; use_llm?: boolean } = {}): Promise<AtlasLibrarianJob> {
  return hermesApi<AtlasLibrarianJob>({
    ...scope(),
    path: '/api/atlas/librarian/evolve',
    method: 'POST',
    body
  })
}

export function getLibrarianPending(params: { include_all?: boolean; core?: string } = {}): Promise<AtlasPendingList> {
  return hermesApi<AtlasPendingList>({
    ...scope(),
    path: `/api/atlas/librarian/pending${query({
      include_all: params.include_all ? true : undefined,
      core: params.core || ''
    })}`
  })
}

export function postPendingDecision(proposalId: string, action: 'approve' | 'reject'): Promise<Record<string, unknown>> {
  return hermesApi<Record<string, unknown>>({
    ...scope(),
    path: `/api/atlas/librarian/pending/${encodeURIComponent(proposalId)}/${action}`,
    method: 'POST'
  })
}

export function getLibrarianStatus(params: { core?: string } = {}): Promise<AtlasLibrarianStatus> {
  return hermesApi<AtlasLibrarianStatus>({
    ...scope(),
    path: `/api/atlas/librarian/status${query({ core: params.core || '' })}`
  })
}

export interface AtlasLogs {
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
async function withConflict(notePath: string, run: () => Promise<AtlasNote>): Promise<AtlasWriteResult> {
  try {
    return await run()
  } catch (error) {
    if (statusOf(error) !== 409) {
      throw error
    }
    const current = await getAtlasNote(notePath)
    return { conflict: true, server_version: current.version }
  }
}

// ── Reads ────────────────────────────────────────────────────────────────────

export function getAtlasGraph(params: { scope?: 'all' | 'core'; core?: string; q?: string } = {}): Promise<AtlasGraph> {
  return hermesApi<AtlasGraph>({
    ...scope(),
    path: `/api/atlas/graph${query({ scope: params.scope || 'all', core: params.core || '', q: params.q || '' })}`
  })
}

export function getAtlasTree(): Promise<AtlasTree> {
  return hermesApi<AtlasTree>({ ...scope(), path: '/api/atlas/tree' })
}

export function getAtlasNote(path: string): Promise<AtlasNote> {
  return hermesApi<AtlasNote>({ ...scope(), path: `/api/atlas/note${query({ path })}` })
}

export function getAtlasTrash(): Promise<{ ok: boolean; items: AtlasTrashItem[]; count: number }> {
  return hermesApi({ ...scope(), path: '/api/atlas/trash' })
}

export function searchAtlasNotes(
  q: string,
  options: { core?: string; mode?: 'fts' | 'hybrid'; limit?: number } = {}
): Promise<AtlasSearchResult> {
  return hermesApi<AtlasSearchResult>({
    ...scope(),
    path: `/api/atlas/search${query({ q, core: options.core || '', mode: options.mode || 'hybrid', limit: options.limit ?? 12 })}`
  })
}

export function completeAtlasLink(
  q: string,
  options: { core?: string; limit?: number } = {}
): Promise<{ ok: boolean; q: string; core?: string | null; suggestions: AtlasLinkSuggestion[] }> {
  return hermesApi({
    ...scope(),
    path: `/api/atlas/complete-link${query({ q, core: options.core || '', limit: options.limit ?? 20 })}`
  })
}

export function resolveAtlasLink(target: string, from?: string): Promise<AtlasResolveResult> {
  return hermesApi<AtlasResolveResult>({
    ...scope(),
    path: `/api/atlas/resolve-link${query({ target, from: from || '' })}`
  })
}

export function getAtlasLogs(core = '_core', limit = 200): Promise<AtlasLogs> {
  return hermesApi<AtlasLogs>({ ...scope(), path: `/api/atlas/logs${query({ core, limit })}` })
}

export function getAtlasSessionsOverview(
  params: { limit?: number; subject_limit?: number; day_limit?: number; core?: string; cwd?: string } = {}
): Promise<AtlasSessionsOverlay> {
  return hermesApi<AtlasSessionsOverlay>({
    ...scope(),
    path: `/api/atlas/sessions/overview${query({
      limit: params.limit ?? 40,
      subject_limit: params.subject_limit ?? 40,
      day_limit: params.day_limit ?? 40,
      core: params.core || '',
      cwd: params.cwd || ''
    })}`
  })
}

export function getAtlasSessions(
  params: { limit?: number; subject_limit?: number; day_limit?: number; core?: string; cwd?: string } = {}
): Promise<AtlasSessionsOverlay> {
  return getAtlasSessionsOverview(params)
}

export function getAtlasSessionDay(
  date: string,
  params: { core?: string; cwd?: string } = {}
): Promise<AtlasSessionDetail> {
  return hermesApi<AtlasSessionDetail>({
    ...scope(),
    path: `/api/atlas/sessions/days/${encodeURIComponent(date)}${query({ core: params.core || '', cwd: params.cwd || '' })}`
  })
}

export function getAtlasSessionSubject(
  slug: string,
  params: { core?: string; cwd?: string } = {}
): Promise<AtlasSessionDetail> {
  return hermesApi<AtlasSessionDetail>({
    ...scope(),
    path: `/api/atlas/sessions/subjects/${encodeURIComponent(slug)}${query({ core: params.core || '', cwd: params.cwd || '' })}`
  })
}

export function getAtlasAudit(): Promise<AtlasAudit> {
  return hermesApi<AtlasAudit>({ ...scope(), path: '/api/atlas/audit' })
}

// ── Writes (409 → typed conflict) ────────────────────────────────────────────

export function putAtlasNote(path: string, content: string, expectedVersion: string): Promise<AtlasWriteResult> {
  return withConflict(path, () =>
    hermesApi<AtlasNote>({
      ...scope(),
      path: '/api/atlas/note',
      method: 'PUT',
      body: { path, content, expected_version: expectedVersion }
    })
  )
}

export function patchAtlasReviewed(
  path: string,
  reviewed: boolean,
  expectedVersion?: string
): Promise<AtlasWriteResult> {
  return withConflict(path, () =>
    hermesApi<AtlasNote>({
      ...scope(),
      path: '/api/atlas/note/reviewed',
      method: 'PATCH',
      body: { path, reviewed, expected_version: expectedVersion || null }
    })
  )
}

export function postAtlasNote(body: {
  core: string
  category: string
  slug: string
  title: string
  body: string
  tags?: string[]
  links?: string[]
  reviewed?: boolean
}): Promise<AtlasNote> {
  return hermesApi<AtlasNote>({ ...scope(), path: '/api/atlas/note', method: 'POST', body })
}

export function postAtlasMove(body: {
  path: string
  new_path: string
  expected_version: string
  rewrite_links?: boolean
}): Promise<AtlasWriteResult> {
  return withConflict(body.path, () =>
    hermesApi<AtlasNote>({ ...scope(), path: '/api/atlas/move', method: 'POST', body: { ...body, rewrite_links: body.rewrite_links ?? true } })
  )
}

export function postAtlasDelete(body: {
  path: string
  confirmed: boolean
  expected_version: string
}): Promise<AtlasWriteResult> {
  return withConflict(body.path, () =>
    hermesApi<AtlasNote>({ ...scope(), path: '/api/atlas/delete', method: 'POST', body })
  )
}

export function postAtlasRestore(trashId: string): Promise<AtlasNote> {
  return hermesApi<AtlasNote>({
    ...scope(),
    path: '/api/atlas/restore',
    method: 'POST',
    body: { trash_id: trashId }
  })
}

export function postAtlasScan(body: { root_path?: string; slug?: string; force?: boolean }): Promise<AtlasScanJob> {
  return hermesApi<AtlasScanJob>({ ...scope(), path: '/api/atlas/scan', method: 'POST', body })
}

export function getAtlasScanStatus(jobId: string): Promise<AtlasScanJob> {
  return hermesApi<AtlasScanJob>({ ...scope(), path: `/api/atlas/scan/status${query({ job_id: jobId })}` })
}

// ── Guide, translation and unseen counters ───────────────────────────────────

export interface AtlasGuideFocus {
  type: 'node' | 'core' | 'none'
  path: string
  core: string
}

export interface AtlasGuideReference {
  path: string
  title: string
  core: string
}

export type AtlasGuideAction =
  | { type: 'focus_node'; path: string; core?: string }
  | { type: 'focus_core'; core: string }
  | { type: 'open_card'; path: string; core?: string }
  | { type: 'open_tab'; path: string; core?: string }

export interface AtlasMutations {
  added: string[]
  updated: string[]
  deleted: string[]
}

export interface AtlasGuideDelegate {
  job_id: string
  title: string
  status: string
}

export interface AtlasGuideResponse {
  ok: boolean
  query: string
  answer: string
  focus: AtlasGuideFocus
  actions?: AtlasGuideAction[]
  mutations?: AtlasMutations
  delegated?: AtlasGuideDelegate[]
  highlights: string[]
  references: AtlasGuideReference[]
  conversational?: boolean
  model_error?: string | null
}

export interface AtlasGuideTask {
  job_id: string
  title: string
  status: string
  created_at?: string
  finished_at?: string
  error?: string | null
  report?: string
  mutations?: AtlasMutations
}

export interface AtlasGuideTasks {
  ok: boolean
  active: AtlasGuideTask[]
  completed: AtlasGuideTask[]
  active_count: number
}

export interface AtlasTranslationResponse {
  ok: boolean
  path: string
  lang: string
  translated: string
  cached: boolean
  stale: boolean
  delta_blocks?: number
  chunks?: number
  model_id?: string
  file_hash?: string
  updated_at?: string
}

export interface AtlasTranslationProgress {
  done_chunks: number
  total_chunks: number
  partial_markdown: string | null
}

export interface AtlasTranslationJob {
  ok: boolean
  job_id: string
  status: 'running' | 'done' | 'error'
  path: string
  lang: string
  error?: string | null
  progress: AtlasTranslationProgress
  result?: AtlasTranslationResponse | null
}

/** Chunked translation can legitimately take minutes on large notes. */
export const ATLAS_TRANSLATE_TIMEOUT_MS = 180_000

export interface AtlasUnseen {
  ok: boolean
  count: number
  new_paths?: string[]
  deleted_count?: number
  pending: number
  last_seen_at: number
}

export function getAtlasGuideTasks(): Promise<AtlasGuideTasks> {
  return hermesApi<AtlasGuideTasks>({ ...scope(), path: '/api/atlas/guide/tasks' })
}

export function postAtlasGuide(body: {
  query: string
  history?: Array<{ role: string; content: string }>
  active_core?: string
  active_path?: string
}): Promise<AtlasGuideResponse> {
  return hermesApi<AtlasGuideResponse>({ ...scope(), path: '/api/atlas/guide', method: 'POST', body })
}

export function getAtlasTranslation(path: string, lang: 'ru' | 'en'): Promise<AtlasTranslationResponse> {
  return hermesApi<AtlasTranslationResponse>({
    ...scope(),
    path: `/api/atlas/note/translate${query({ path, lang })}`,
    timeoutMs: ATLAS_TRANSLATE_TIMEOUT_MS
  })
}

export function startAtlasTranslation(body: {
  path: string
  lang: 'ru' | 'en'
  force?: boolean
}): Promise<AtlasTranslationJob> {
  return hermesApi<AtlasTranslationJob>({
    ...scope(),
    path: '/api/atlas/note/translate/start',
    method: 'POST',
    body,
    timeoutMs: 60_000
  })
}

export function getAtlasTranslationJob(jobId: string): Promise<AtlasTranslationJob> {
  return hermesApi<AtlasTranslationJob>({
    ...scope(),
    path: `/api/atlas/note/translate/job${query({ job_id: jobId })}`,
    timeoutMs: 30_000
  })
}

export function postAtlasNoteTranslate(body: {
  path: string
  lang: 'ru' | 'en'
  force?: boolean
}): Promise<AtlasTranslationResponse> {
  return hermesApi<AtlasTranslationResponse>({
    ...scope(),
    path: '/api/atlas/note/translate',
    method: 'POST',
    body,
    timeoutMs: ATLAS_TRANSLATE_TIMEOUT_MS
  })
}

export function getAtlasUnseen(): Promise<AtlasUnseen> {
  return hermesApi<AtlasUnseen>({ ...scope(), path: '/api/atlas/unseen' })
}

export function postAtlasMarkSeen(): Promise<{ ok: boolean; count: number; last_seen_at: number }> {
  return hermesApi<{ ok: boolean; count: number; last_seen_at: number }>({
    ...scope(),
    path: '/api/atlas/mark-seen',
    method: 'POST'
  })
}

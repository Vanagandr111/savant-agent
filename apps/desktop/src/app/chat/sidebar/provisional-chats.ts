import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useMemo } from 'react'

import { $workspaceIsPage } from '@/app/routes'
import { findGroupOfPane } from '@/components/pane-shell/tree/model'
import { $layoutTree, closeTabPane, noteActiveTreeGroup, revealTreePane } from '@/components/pane-shell/tree/store'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { $activeConnectionId } from '@/store/connections'
import {
  $activeGatewayProfile,
  $newChatConnectionId,
  $newChatProfile,
  $freshSessionRequest,
  $newChatRoute,
  type AgentProfileRoute,
  normalizeProfileKey,
  resolveNewChatOwnerRoute
} from '@/store/profile'
import {
  $activeSessionId,
  $cronSessions,
  $freshDraftReady,
  $messagingSessions,
  $selectedStoredSessionId,
  $sessions,
  $unlistedSessionOwnerRows,
  setUnlistedSessionOwnerRows
} from '@/store/session'
import { TILE_PANE_PREFIX } from '@/store/session-focus'
import { $removedSessionIds } from '@/store/session-removal'
import { $sessionTiles, discardSessionTile, type SessionTile } from '@/store/session-states'

import { sessionRowKey } from './simplified-session-identity'

/** A synthetic identity for the sessionless fresh draft the main tab shows. Real
 *  ids never start with this prefix, and nothing sends it to a backend: the row
 *  only focuses the main pane and vanishes when its first send mints a session. */
export const NEW_SESSION_DRAFT_ID = '__hermes-new-session-draft__'

/** Unsent draft rows the user hid from the sidebar; a fresh New chat request
 *  clears the main draft's entry so a new draft paints again. Stub entries are
 *  keyed like sidebar rows (owner-qualified), so twins can be hidden separately. */
export const $hiddenProvisionalIds = atom<ReadonlySet<string>>(new Set())

function provisionalRowKey(row: Pick<SessionInfo, 'connection_id' | 'id' | 'profile'>): string {
  return row.id === NEW_SESSION_DRAFT_ID ? NEW_SESSION_DRAFT_ID : sessionRowKey(row)
}

interface DraftOwner {
  connectionId: string | null
  profile: string
}

interface ProvisionalChatInput {
  /** A chat that must look like a real row but is not in `$sessions` yet. */
  mainDraft: DraftOwner | null
  realIds: ReadonlySet<string>
  removed: ReadonlySet<string>
  hidden: ReadonlySet<string>
  stubs: readonly SessionInfo[]
  tiles: readonly SessionTile[]
  /** The localized "Untitled chat" copy for this shell. */
  untitledLabel: string
}

/** One owner resolution for every provisional row: the exact registry route
 *  `resolveNewChatOwnerRoute` reports, with the route's backend alias
 *  (`targetProfile`) winning over its display name. A row keyed by the alias
 *  lands under the agent card the backend serves; keying it by the display
 *  name would mint a phantom second card for the same agent. */
function ownerFromRoute(route: AgentProfileRoute | null, fallbackProfile: null | string): DraftOwner {
  return {
    connectionId: route?.connectionId ?? null,
    profile: normalizeProfileKey(route?.targetProfile || route?.profile || fallbackProfile)
  }
}

/** The provisional rows a new-chat state contributes to the sidebar:
 *
 *  - one for the main tab's sessionless fresh draft, and
 *  - one per OPEN unlisted draft tab (its stub in `$unlistedSessionOwnerRows`).
 *
 *  A stub is dropped the moment its first send lists a real row, so the same id
 *  promotes in place instead of duplicating. A stub whose tab has been closed is
 *  never rendered: an unsent chat has no history and no agent chat count. A
 *  hidden (bot/messaging), archived, archived-adjacent, or already-titled row is
 *  not a draft at all: it lives in this atom only so owner lookups can reach it,
 *  and painting it as "Untitled chat" would masquerade a real chat as unsent. */
export function collectProvisionalChats(input: ProvisionalChatInput): SessionInfo[] {
  const rows: SessionInfo[] = []
  const openTileIds = new Set(input.tiles.map(tile => tile.storedSessionId))
  const now = Date.now() / 1000

  if (input.mainDraft && !input.hidden.has(NEW_SESSION_DRAFT_ID)) {
    rows.push({
      connection_id: input.mainDraft.connectionId || undefined,
      ended_at: null,
      id: NEW_SESSION_DRAFT_ID,
      input_tokens: 0,
      is_active: true,
      is_default_profile: input.mainDraft.profile === 'default',
      last_active: now,
      message_count: 0,
      model: null,
      output_tokens: 0,
      preview: null,
      profile: input.mainDraft.profile,
      provisional: true,
      source: 'desktop',
      started_at: now,
      title: input.untitledLabel,
      tool_call_count: 0
    })
  }

  for (const stub of input.stubs) {
    if (!openTileIds.has(stub.id) || input.realIds.has(stub.id)) {
      continue
    }

    if (
      input.removed.has(stub.id) ||
      input.removed.has(sessionRowKey(stub)) ||
      input.hidden.has(stub.id) ||
      input.hidden.has(sessionRowKey(stub))
    ) {
      continue
    }

    if (
      stub.hidden ||
      stub.is_internal_child ||
      stub.archived ||
      stub.title?.trim() ||
      stub.preview?.trim() ||
      stub.message_count > 0 ||
      stub.tool_call_count > 0
    ) {
      continue
    }

    rows.push({ ...stub, preview: null, provisional: true, title: input.untitledLabel })
  }

  return rows
}

/** The owner a sessionless main draft would send under: its pinned route first,
 *  then the profile pick, then the ambient gateway (matching
 *  `resolveNewChatOwnerRoute`). Null when main is not showing a fresh draft. */
export function mainDraftOwner(): DraftOwner | null {
  if (
    !$freshDraftReady.get() ||
    $selectedStoredSessionId.get() ||
    $activeSessionId.get() ||
    $workspaceIsPage.get()
  ) {
    return null
  }

  const route = resolveNewChatOwnerRoute()

  return ownerFromRoute(route, $newChatProfile.get() || $activeGatewayProfile.get())
}

/** Live store snapshot for non-React callers and tests. */
export function collectCurrentProvisionalChats(untitledLabel: string): SessionInfo[] {
  return collectProvisionalChats({
    hidden: $hiddenProvisionalIds.get(),
    mainDraft: mainDraftOwner(),
    realIds: new Set(
      [...$sessions.get(), ...$cronSessions.get(), ...$messagingSessions.get()].map(row => row.id)
    ),
    removed: $removedSessionIds.get(),
    stubs: $unlistedSessionOwnerRows.get(),
    tiles: $sessionTiles.get(),
    untitledLabel
  })
}

/** The current draft owner, subscribed to every input `resolveNewChatOwnerRoute`
 *  reads: the explicit agent route, the profile pick, the source captured with
 *  that pick (`$newChatConnectionId`), and the ambient gateway/profile. */
function useDraftOwner(): DraftOwner {
  const route = useStore($newChatRoute)
  const newChatProfile = useStore($newChatProfile)
  const newChatConnection = useStore($newChatConnectionId)
  const activeProfile = useStore($activeGatewayProfile)
  const activeConnection = useStore($activeConnectionId)

  return useMemo(() => {
    // These subscribed values all feed `resolveNewChatOwnerRoute()`; naming
    // them here keys the memo on an intent the resolver reads without params.
    void route
    void newChatConnection
    void activeConnection

    return ownerFromRoute(resolveNewChatOwnerRoute(), newChatProfile || activeProfile)
  }, [activeConnection, activeProfile, newChatConnection, newChatProfile, route])
}

/** The sidebar's provisional rows, subscribed to the stores that move them. */
export function useProvisionalChats(): SessionInfo[] {
  const { t } = useI18n()
  const untitledLabel = t.sidebar.row.untitledPlaceholder
  const draftOwner = useDraftOwner()
  const stubs = useStore($unlistedSessionOwnerRows)
  const tiles = useStore($sessionTiles)
  const sessions = useStore($sessions)
  const cron = useStore($cronSessions)
  const messaging = useStore($messagingSessions)
  const removed = useStore($removedSessionIds)
  const hidden = useStore($hiddenProvisionalIds)
  const freshDraftReady = useStore($freshDraftReady)
  const selectedStoredSessionId = useStore($selectedStoredSessionId)
  const activeSessionId = useStore($activeSessionId)
  const workspaceIsPage = useStore($workspaceIsPage)

  return useMemo(() => {
    // The envelope (fresh draft, page, pin) lives in the same atoms the hook
    // subscribes to, so a session picked mid-render already closes the row.
    const mainDraft =
      freshDraftReady && !selectedStoredSessionId && !activeSessionId && !workspaceIsPage ? draftOwner : null

    return collectProvisionalChats({
      hidden,
      mainDraft,
      realIds: new Set([...sessions, ...cron, ...messaging].map(row => row.id)),
      removed,
      stubs,
      tiles,
      untitledLabel
    })
  }, [
    activeSessionId,
    cron,
    draftOwner,
    freshDraftReady,
    hidden,
    messaging,
    removed,
    selectedStoredSessionId,
    sessions,
    stubs,
    tiles,
    untitledLabel,
    workspaceIsPage
  ])
}

/** Switch to a provisional chat's own surface: its draft tab, or the main
 *  workspace for the fresh draft that has no session yet. */
export function openProvisionalChat(id: string): void {
  if (id === NEW_SESSION_DRAFT_ID) {
    revealTreePane('workspace')
    noteActiveTreeGroup(null)
    return
  }

  const tile = $sessionTiles.get().find(entry => entry.storedSessionId === id)

  if (!tile) {
    return
  }

  const paneId = `${TILE_PANE_PREFIX}${tile.storedSessionId}`
  revealTreePane(paneId)
  const tree = $layoutTree.get()
  const group = tree ? findGroupOfPane(tree, paneId) : null

  if (group) {
    noteActiveTreeGroup(group.id)
  }
}

/** Hide a provisional row from the sidebar without touching any stored chat.
 *  For a draft tab, the tab itself stays open; for the main fresh draft, the
 *  row returns on the next explicit New chat request. */
export function hideProvisionalChat(row: SessionInfo): void {
  const key = provisionalRowKey(row)
  const current = $hiddenProvisionalIds.get()

  if (!current.has(key)) {
    $hiddenProvisionalIds.set(new Set([...current, key]))
  }
}

/** Destructive cleanup for an unsent provisional row. A draft tab is closed
 *  and discarded (no history exists to lose); the sessionless main draft is
 *  only hidden from the sidebar. */
export function discardProvisionalChat(row: SessionInfo): void {
  if (row.id === NEW_SESSION_DRAFT_ID) {
    hideProvisionalChat(row)
    return
  }

  closeTabPane(`${TILE_PANE_PREFIX}${row.id}`)
  discardSessionTile(row.id)
  setUnlistedSessionOwnerRows(prev => prev.filter(stub => stub.id !== row.id))

  const key = provisionalRowKey(row)
  const hidden = $hiddenProvisionalIds.get()

  if (hidden.has(key)) {
    const next = new Set(hidden)
    next.delete(key)
    $hiddenProvisionalIds.set(next)
  }
}

// A deliberate New chat brings the main fresh draft back even if its row was hidden.
$freshSessionRequest.listen(() => {
  const hidden = $hiddenProvisionalIds.get()

  if (hidden.has(NEW_SESSION_DRAFT_ID)) {
    const next = new Set(hidden)
    next.delete(NEW_SESSION_DRAFT_ID)
    $hiddenProvisionalIds.set(next)
  }
})

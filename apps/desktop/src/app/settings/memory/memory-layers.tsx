import { useStore } from '@nanostores/react'
import { useCallback, useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { getMemoryStatus, resetMemory } from '@/hermes'
import { useI18n } from '@/i18n'
import type { MemoryLayersTranslations } from '@/i18n/types_memory_layers'
import { confirm } from '@/store/confirm'
import { $memoryStatusRevision } from '@/store/memory-status'
import { notify, notifyError } from '@/store/notifications'
import type { MemoryProviderStatus, MemoryStatusResponse } from '@/types/hermes'

import { isExternalMemoryProvider } from '../helpers'
import { ListRow, Pill } from '../primitives'
import { type SettingsOwner, useSettingsRequestScope } from '../profile-scope'
import { SettingsCard } from '../settings-card'

const STATUS_TONE: Record<MemoryProviderStatus, 'destructive' | 'success' | 'warn'> = {
  missing: 'destructive',
  needs_config: 'warn',
  ready: 'success',
  unavailable: 'destructive'
}

interface ProviderRow {
  name: string
  status?: MemoryProviderStatus
}

/** Whether MEMORY.md / USER.md enter sessions (`memory.memory_enabled` /
 *  `memory.user_profile_enabled`); omitted where the config isn't loaded. */
export interface BuiltinToggles {
  memory: boolean
  user: boolean
}

function providerRow(status: MemoryStatusResponse | null, name: unknown): null | ProviderRow {
  if (!isExternalMemoryProvider(name)) {
    return null
  }

  const trimmed = name.trim()

  return { name: trimmed, status: status?.providers.find(row => row.name === trimmed)?.status }
}

/** `active` is what GET /api/memory reports (the saved provider); `selected`
 *  is the Settings draft, set only while it differs from `active` or the
 *  status is unknown. Built-in aliases (`''`, `builtin`, `default`, ...) read
 *  as no external provider. */
export function memoryProviderRows(
  status: MemoryStatusResponse | null,
  provider?: string
): { active: null | ProviderRow; selected?: null | ProviderRow } {
  const active = status ? providerRow(status, status.active) : null

  if (provider === undefined) {
    return { active }
  }

  const selected = providerRow(status, provider)

  return status && selected?.name === active?.name ? { active } : { active, selected }
}

function ProviderName({ m, row }: { m: MemoryLayersTranslations; row: null | ProviderRow }) {
  if (!row) {
    return (
      <span className="text-[length:var(--conversation-text-font-size)] text-(--ui-text-secondary)">
        {m.noProvider}
      </span>
    )
  }

  return (
    <span className="flex min-w-0 items-center gap-2">
      <span className="truncate font-mono text-[length:var(--conversation-text-font-size)]">{row.name}</span>
      {row.status ? <Pill tone={STATUS_TONE[row.status]}>{m.status[row.status]}</Pill> : null}
    </span>
  )
}

// Recall is claimed only for a saved provider the status calls ready.
function activeDescription(m: MemoryLayersTranslations, row: null | ProviderRow): string {
  if (!row) {
    return m.noProviderDesc
  }

  if (!row.status) {
    return m.providerUnknownDesc(row.name)
  }

  return row.status === 'ready' ? m.providerDesc(row.name) : m.providerNotReadyDesc(row.name)
}

function builtinPill(m: MemoryLayersTranslations, builtin?: BuiltinToggles) {
  if (!builtin) {
    return <Pill tone="success">{m.onByDefault}</Pill>
  }

  if (builtin.memory && builtin.user) {
    return <Pill tone="success">{m.on}</Pill>
  }

  if (!builtin.memory && !builtin.user) {
    return <Pill>{m.off}</Pill>
  }

  return <Pill tone="warn">{m.onlyFile(builtin.memory ? 'MEMORY.md' : 'USER.md')}</Pill>
}

interface MemoryLayersSummaryProps {
  builtin?: BuiltinToggles
  onRetry?: () => void
  provider?: string
  status: MemoryStatusResponse | null
  statusFailed?: boolean
}

/** Which memory provider is active (and, in Settings, which one is selected
 *  but not saved yet), plus the built-in MEMORY.md / USER.md layer that no
 *  provider replaces (#145175). */
export function MemoryLayersSummary({ builtin, onRetry, provider, status, statusFailed }: MemoryLayersSummaryProps) {
  const { t } = useI18n()
  const m = t.settings.memoryLayers
  const { active, selected } = memoryProviderRows(status, provider)

  return (
    <SettingsCard classicClassName="grid gap-1" data-testid="memory-layers">
      {selected !== undefined ? (
        <ListRow
          action={<ProviderName m={m} row={selected} />}
          description={status ? m.selectedDesc(active?.name ?? m.builtinMemory) : undefined}
          title={m.selectedProvider}
        />
      ) : null}
      {status ? (
        <ListRow
          action={<ProviderName m={m} row={active} />}
          description={activeDescription(m, active)}
          title={m.activeProvider}
        />
      ) : null}
      {statusFailed ? (
        <ListRow
          action={
            onRetry ? (
              <Button onClick={onRetry} size="xs" type="button" variant="textStrong">
                {m.retry}
              </Button>
            ) : null
          }
          description={m.statusUnavailableDesc}
          title={m.statusUnavailable}
        />
      ) : null}
      <ListRow action={builtinPill(m, builtin)} description={m.builtinDesc} title={m.builtinLayer} />
    </SettingsCard>
  )
}

export interface BuiltinMemoryLimits {
  memory?: number
  user?: number
}

interface BuiltinMemoryDetailsProps {
  limits?: BuiltinMemoryLimits
  onLimitChange?: (key: 'memory' | 'user', value: number) => void
  onRefresh: () => Promise<void> | void
  profile?: SettingsOwner | string | null
  status: MemoryStatusResponse | null
}

function BuiltinMemoryDetails({
  limits,
  onLimitChange,
  onRefresh,
  profile,
  status
}: BuiltinMemoryDetailsProps) {
  const { t } = useI18n()
  const m = t.settings.memoryLayers
  const info = status?.builtin
  const [open, setOpen] = useState<{ memory: boolean; user: boolean }>({ memory: false, user: false })
  const [busy, setBusy] = useState<'memory' | 'user' | null>(null)
  const [limitDraft, setLimitDraft] = useState<{ memory: string; user: string }>({
    memory: '',
    user: ''
  })

  useEffect(() => {
    if (!info) {
      return
    }

    setLimitDraft({
      memory: String(limits?.memory ?? info.memory_char_limit),
      user: String(limits?.user ?? info.user_char_limit)
    })
  }, [info, limits?.memory, limits?.user])

  if (!info) {
    return null
  }

  const files = [
    {
      key: 'memory' as const,
      file: 'MEMORY.md',
      entries: info.entries.memory,
      used: info.used.memory,
      limit: limits?.memory ?? info.memory_char_limit,
      enabled: info.memory_enabled
    },
    {
      key: 'user' as const,
      file: 'USER.md',
      entries: info.entries.user,
      used: info.used.user,
      limit: limits?.user ?? info.user_char_limit,
      enabled: info.user_profile_enabled
    }
  ]

  const commitLimit = (key: 'memory' | 'user', current: number, raw: string) => {
    if (!onLimitChange) {
      return
    }

    const parsed = Math.floor(Number(raw))

    if (!Number.isFinite(parsed) || parsed < 1) {
      setLimitDraft(value => ({ ...value, [key]: String(current) }))

      return
    }

    if (parsed !== current) {
      onLimitChange(key, parsed)
    }
  }

  const clear = async (key: 'memory' | 'user', file: string) => {
    if (!(await confirm({ destructive: true, title: m.clearConfirm(file) }))) {
      return
    }
    setBusy(key)
    try {
      await resetMemory(key, profile ?? undefined)
      notify({ kind: 'success', title: m.clearDone(file), message: '' })
      await onRefresh()
    } catch (err) {
      notifyError(err, m.clearFailed)
    } finally {
      setBusy(null)
    }
  }

  return (
    <SettingsCard classicClassName="grid gap-1" data-testid="builtin-memory-files">
      {files.map(item => (
        <div data-testid={`builtin-memory-row-${item.key}`} key={item.key}>
          <ListRow
            action={
              <span className="flex items-center gap-2">
                {!item.enabled ? <Pill>{m.off}</Pill> : null}
                <Button
                  data-testid={`builtin-memory-clear-${item.key}`}
                  disabled={busy === item.key || item.used === 0}
                  onClick={() => void clear(item.key, item.file)}
                  size="xs"
                  type="button"
                  variant="ghost"
                >
                  {m.clearFile(item.file)}
                </Button>
              </span>
            }
            below={
              <>
                {onLimitChange ? (
                  <label className="mt-1 flex items-center gap-2 text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                    <span>{m.charLimit}</span>
                    <Input
                      aria-label={`${item.file}: ${m.charLimit}`}
                      className="h-7 w-28"
                      data-testid={`builtin-memory-limit-${item.key}`}
                      disabled={busy === item.key}
                      min={1}
                      onBlur={e => commitLimit(item.key, item.limit, e.currentTarget.value)}
                      onChange={e =>
                        setLimitDraft(value => ({ ...value, [item.key]: e.target.value }))
                      }
                      onKeyDown={e => {
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          e.currentTarget.blur()
                        }
                      }}
                      step={1}
                      type="number"
                      value={limitDraft[item.key]}
                    />
                  </label>
                ) : null}
                <Button
                  aria-expanded={open[item.key]}
                  className="mt-1"
                  data-testid={`builtin-memory-toggle-${item.key}`}
                  onClick={() => setOpen(current => ({ ...current, [item.key]: !current[item.key] }))}
                  size="xs"
                  type="button"
                  variant="textStrong"
                >
                  {open[item.key] ? m.hideEntries : m.showEntries}
                </Button>
                {open[item.key] ? (
                  <div
                    className="mt-1 flex flex-col gap-1 rounded-md border border-(--ui-stroke-tertiary) p-2"
                    data-testid={`builtin-memory-entries-${item.key}`}
                  >
                    {item.entries.length ? (
                      item.entries.map((entry, index) => (
                        <p className="whitespace-pre-wrap break-words text-[length:var(--conversation-caption-font-size)] text-(--ui-text-secondary)" key={`${item.key}-${index}`}>
                          {entry}
                        </p>
                      ))
                    ) : (
                      <span className="text-[length:var(--conversation-caption-font-size)] text-(--ui-text-tertiary)">
                        {m.noEntries}
                      </span>
                    )}
                  </div>
                ) : null}
              </>
            }
            description={
              <span data-testid={`builtin-memory-usage-${item.key}`}>{m.usage(item.used, item.limit)}</span>
            }
            title={item.file}
            wide
          />
        </div>
      ))}
    </SettingsCard>
  )
}

interface MemoryLayersPanelProps {
  builtin?: BuiltinToggles
  limits?: BuiltinMemoryLimits
  onLimitChange?: (key: 'memory' | 'user', value: number) => void
  profile?: string
  provider: string
  variant?: 'files' | 'full'
}

interface MemoryLayersSlotProps extends MemoryLayersPanelProps {
  sectionId: string
  subpage?: string
}

/** Settings > Memory & Context > Persistent memory (or the whole section). */
export function MemoryLayersSlot({ sectionId, subpage, ...panel }: MemoryLayersSlotProps) {
  if (sectionId !== 'memory' || (subpage !== undefined && subpage !== 'persistent')) {
    return null
  }

  return <MemoryLayersPanel {...panel} />
}

/** `provider` is the page's live `memory.provider` draft; the active provider
 *  and readiness come from GET /api/memory, refetched whenever
 *  `$memoryStatusRevision` moves (config autosave, provider setup, OAuth). */
export function MemoryLayersPanel({
  builtin,
  limits,
  onLimitChange,
  profile: requestedProfile,
  provider,
  variant = 'full'
}: MemoryLayersPanelProps) {
  const profile = useSettingsRequestScope(requestedProfile)
  const revision = useStore($memoryStatusRevision)
  const [status, setStatus] = useState<MemoryStatusResponse | null>(null)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const refreshStatus = useCallback(async () => {
    try {
      const next = await getMemoryStatus(profile)
      setStatus(next)
      setFailed(false)
    } catch {
      setStatus(null)
      setFailed(true)
    }
  }, [profile])

  useEffect(() => {
    let cancelled = false

    getMemoryStatus(profile)
      .then(next => {
        if (!cancelled) {
          setStatus(next)
          setFailed(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(null)
          setFailed(true)
        }
      })

    return () => {
      cancelled = true
    }
  }, [attempt, profile, revision])

  return (
    <>
      {variant === 'full' ? (
        <MemoryLayersSummary
          builtin={builtin}
          onRetry={() => setAttempt(n => n + 1)}
          provider={provider}
          status={status}
          statusFailed={failed}
        />
      ) : null}
      <BuiltinMemoryDetails
        limits={limits}
        onLimitChange={onLimitChange}
        onRefresh={refreshStatus}
        profile={profile}
        status={status}
      />
    </>
  )
}

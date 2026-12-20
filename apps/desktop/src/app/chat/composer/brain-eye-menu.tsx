import { useStore } from '@nanostores/react'
import type { ModelOptionProvider, ModelOptionsResult } from '@hermes/shared'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getAuxiliaryModels, setModelAssignment } from '@/api/models'
import { useSessionView } from '@/app/chat/session-view'
import { useGatewayRequest } from '@/app/gateway/hooks/use-gateway-request'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { SegmentedControl } from '@/components/ui/segmented-control'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useI18n } from '@/i18n'
import {
  DEFAULT_VISION_MODE,
  EMPTY_GENERATION,
  type GenerationKey,
  type GenerationOverrides,
  hasCustomGeneration,
  hasCustomVisionMode,
  isVisionMode,
  normalizeGeneration,
  sameGeneration,
  type VisionMode
} from '@/lib/chat-generation'
import { AlertTriangle, Brain, Eye, RefreshCw } from '@/lib/icons'
import { requestModelOptions } from '@/lib/model-options'
import { cn } from '@/lib/utils'
import { $activeGatewayProfile } from '@/store/profile'
import { $currentGeneration, $currentVisionMode } from '@/store/session'

const PILL = cn(
  'relative h-(--composer-control-size) shrink-0 gap-1 rounded-md px-2 text-xs font-normal',
  'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
)

const MAX_TOKENS_DEBOUNCE_MS = 400

type BrainEyeTab = 'brain' | 'eyes'

interface SliderSpec {
  key: Exclude<GenerationKey, 'max_tokens'>
  zone: 'frontal' | 'parietal' | 'temporal' | 'cerebellum'
  min: number
  max: number
  step: number
  autoValue: number
  digits: number
  /** Human label key inside `t.shell.brainEye`. */
  label: 'paramTopP' | 'paramTemperature' | 'paramPresence' | 'paramFrequency'
  hint: 'hintTopP' | 'hintTemperature' | 'hintPresence' | 'hintFrequency'
}

const SLIDERS: readonly SliderSpec[] = [
  {
    key: 'top_p',
    zone: 'frontal',
    min: 0,
    max: 1,
    step: 0.05,
    autoValue: 1,
    digits: 2,
    label: 'paramTopP',
    hint: 'hintTopP'
  },
  {
    key: 'temperature',
    zone: 'parietal',
    min: 0,
    max: 2,
    step: 0.05,
    autoValue: 1,
    digits: 2,
    label: 'paramTemperature',
    hint: 'hintTemperature'
  },
  {
    key: 'presence_penalty',
    zone: 'temporal',
    min: -2,
    max: 2,
    step: 0.1,
    autoValue: 0,
    digits: 1,
    label: 'paramPresence',
    hint: 'hintPresence'
  },
  {
    key: 'frequency_penalty',
    zone: 'cerebellum',
    min: -2,
    max: 2,
    step: 0.1,
    autoValue: 0,
    digits: 1,
    label: 'paramFrequency',
    hint: 'hintFrequency'
  }
] as const

/** The four interactive zones of the side-profile brain silhouette. */
const BRAIN_ZONES: Record<SliderSpec['zone'], string> = {
  frontal:
    'M 18 72 C 14 52 24 34 44 26 C 54 22 64 22 73 26 C 78 38 78 54 74 68 C 68 82 56 92 42 94 C 28 94 20 86 18 72 Z',
  parietal:
    'M 73 26 C 84 16 100 10 118 9 C 146 7 174 14 194 32 C 204 42 210 54 208 66 C 184 60 158 56 130 52 C 108 49 88 46 74 42 Z',
  temporal:
    'M 74 66 C 98 62 128 64 162 72 C 170 74 176 78 180 82 C 176 98 162 110 142 118 C 120 126 94 126 74 118 C 60 112 54 100 56 86 C 58 76 64 70 74 66 Z',
  cerebellum:
    'M 182 84 C 198 80 218 86 228 100 C 236 114 230 130 212 134 C 194 138 178 128 174 112 C 172 102 176 92 182 84 Z'
}

function isDigits(value: string): boolean {
  return /^\d+$/.test(value)
}

/** Parse the max_tokens field. `'invalid'` keeps the write blocked. */
function parseMaxTokens(text: string): number | null | 'invalid' {
  const trimmed = text.trim()

  if (!trimmed) {
    return null
  }

  if (!isDigits(trimmed)) {
    return 'invalid'
  }

  const value = Number(trimmed)

  return Number.isSafeInteger(value) && value > 0 ? value : 'invalid'
}

function formattedValue(value: number | null, digits: number): string {
  return value === null ? '' : value.toFixed(digits)
}

export function BrainEyeMenu({ disabled = false }: { disabled?: boolean }) {
  const copy = useI18n().t.shell.brainEye
  const view = useSessionView()
  const { requestGateway } = useGatewayRequest()
  const profile = useStore($activeGatewayProfile)
  const runtimeId = useStore(view.$runtimeId)
  const mainModel = useStore(view.$model)
  const mainProvider = useStore(view.$provider)
  const rawStoredGeneration = useStore(view.$generation ?? $currentGeneration)
  const storedGeneration = useMemo(() => normalizeGeneration(rawStoredGeneration), [rawStoredGeneration])
  const rawStoredVisionMode = useStore(view.$visionMode ?? $currentVisionMode)
  const storedVisionMode = isVisionMode(rawStoredVisionMode) ? rawStoredVisionMode : DEFAULT_VISION_MODE

  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<BrainEyeTab>('brain')
  const [draft, setDraft] = useState<GenerationOverrides>(() => ({ ...storedGeneration }))
  const draftRef = useRef<GenerationOverrides>(draft)
  const syncedRef = useRef<GenerationOverrides>(storedGeneration)
  const draggingRef = useRef<GenerationKey | null>(null)
  const lastSentRef = useRef<GenerationOverrides | null>(storedGeneration)
  const [hoveredKey, setHoveredKey] = useState<GenerationKey | null>(null)
  const [focusedKey, setFocusedKey] = useState<GenerationKey | null>(null)
  const [saveError, setSaveError] = useState(false)

  const [maxTokensText, setMaxTokensText] = useState(() =>
    storedGeneration.max_tokens === null ? '' : String(storedGeneration.max_tokens)
  )
  const [maxTokensInvalid, setMaxTokensInvalid] = useState(false)
  const maxTokensFocusedRef = useRef(false)
  const maxTokensTimerRef = useRef<number | null>(null)

  const [optimisticVisionMode, setOptimisticVisionMode] = useState<VisionMode | null>(null)
  const visionMode = optimisticVisionMode ?? storedVisionMode

  const [modelOptions, setModelOptions] = useState<ModelOptionsResult | null>(null)
  const [visionAssignment, setVisionAssignment] = useState({ provider: 'auto', model: '' })
  const [loadingModels, setLoadingModels] = useState(false)

  const replaceDraft = useCallback((next: GenerationOverrides) => {
    draftRef.current = next
    setDraft(next)
  }, [])

  // Keep local slider state in sync with session.info without yanking a thumb
  // during a drag or repainting equivalent heartbeat objects.
  useEffect(() => {
    if (sameGeneration(syncedRef.current, storedGeneration)) {
      return
    }

    syncedRef.current = storedGeneration
    lastSentRef.current = storedGeneration

    if (draggingRef.current) {
      return
    }

    replaceDraft({ ...storedGeneration })
    setMaxTokensInvalid(false)

    if (!maxTokensFocusedRef.current && maxTokensTimerRef.current === null) {
      setMaxTokensText(storedGeneration.max_tokens === null ? '' : String(storedGeneration.max_tokens))
    }
  }, [replaceDraft, storedGeneration])

  useEffect(() => {
    setOptimisticVisionMode(null)
  }, [storedVisionMode])

  useEffect(
    () => () => {
      if (maxTokensTimerRef.current !== null) {
        window.clearTimeout(maxTokensTimerRef.current)
      }
    },
    []
  )

  useEffect(() => {
    if (!open || tab !== 'eyes') {
      return
    }

    let cancelled = false
    setLoadingModels(true)

    void Promise.allSettled([
      requestModelOptions({ request: requestGateway, profile: profile || undefined, sessionId: runtimeId }),
      getAuxiliaryModels(profile || undefined)
    ]).then(([optionsResult, auxiliaryResult]) => {
      if (cancelled) {
        return
      }

      if (optionsResult.status === 'fulfilled') {
        setModelOptions(optionsResult.value)
      }

      if (auxiliaryResult.status === 'fulfilled') {
        const vision = auxiliaryResult.value.tasks?.find(task => task.task === 'vision')
        const provider = vision?.provider?.trim() || 'auto'

        setVisionAssignment(
          provider !== 'auto' && vision?.model
            ? { provider, model: vision.model }
            : { provider: 'auto', model: '' }
        )
      }

      setLoadingModels(false)
    })

    return () => {
      cancelled = true
    }
  }, [open, profile, requestGateway, runtimeId, tab])

  const generationHasCustom = hasCustomGeneration(draft)
  const visionHasCustom = hasCustomVisionMode(visionMode)
  const active = generationHasCustom || visionHasCustom
  const activeKey = hoveredKey ?? focusedKey

  const clearMaxTokensTimer = useCallback(() => {
    if (maxTokensTimerRef.current !== null) {
      window.clearTimeout(maxTokensTimerRef.current)
      maxTokensTimerRef.current = null
    }
  }, [])

  const setConfigValue = useCallback(
    async (key: 'generation' | 'vision_mode', value: unknown) => {
      const params: Record<string, unknown> = { key, value }

      if (runtimeId) {
        params.session_id = runtimeId
      }

      return requestGateway('config.set', params)
    },
    [requestGateway, runtimeId]
  )

  const pushGeneration = useCallback(
    async (next: GenerationOverrides) => {
      const payload: GenerationOverrides = {
        temperature: next.temperature,
        top_p: next.top_p,
        frequency_penalty: next.frequency_penalty,
        presence_penalty: next.presence_penalty,
        max_tokens: next.max_tokens
      }

      if (sameGeneration(lastSentRef.current ?? EMPTY_GENERATION, payload)) {
        return
      }

      lastSentRef.current = payload
      setSaveError(false)

      try {
        await setConfigValue('generation', payload)
      } catch {
        lastSentRef.current = null
        setSaveError(true)
        replaceDraft({ ...storedGeneration })
      }
    },
    [replaceDraft, setConfigValue, storedGeneration]
  )

  const commitSlider = useCallback(
    (key: SliderSpec['key'], rawValue: string) => {
      const next: GenerationOverrides = {
        ...draftRef.current,
        [key]: Number(rawValue)
      }

      draggingRef.current = null
      replaceDraft(next)
      void pushGeneration(next)
    },
    [pushGeneration, replaceDraft]
  )

  const commitMaxTokens = useCallback(
    (parsed: number | null) => {
      if (parsed === draftRef.current.max_tokens) {
        return
      }

      const next: GenerationOverrides = { ...draftRef.current, max_tokens: parsed }
      replaceDraft(next)
      void pushGeneration(next)
    },
    [pushGeneration, replaceDraft]
  )

  const resetParam = useCallback(
    (key: GenerationKey) => {
      clearMaxTokensTimer()

      const next: GenerationOverrides = { ...draftRef.current, [key]: null }
      replaceDraft(next)

      if (key === 'max_tokens') {
        setMaxTokensText('')
        setMaxTokensInvalid(false)
      }

      void pushGeneration(next)
    },
    [clearMaxTokensTimer, pushGeneration, replaceDraft]
  )

  const resetAll = useCallback(async () => {
    clearMaxTokensTimer()
    const empty: GenerationOverrides = { ...EMPTY_GENERATION }

    replaceDraft(empty)
    setMaxTokensText('')
    setMaxTokensInvalid(false)
    setSaveError(false)
    lastSentRef.current = empty

    try {
      await setConfigValue('generation', 'reset')
    } catch {
      lastSentRef.current = null
      setSaveError(true)
    }
  }, [clearMaxTokensTimer, replaceDraft, setConfigValue])

  const handleMaxTokensChange = (nextText: string) => {
    setMaxTokensText(nextText)
    const parsed = parseMaxTokens(nextText)
    clearMaxTokensTimer()

    if (parsed === 'invalid') {
      setMaxTokensInvalid(true)

      return
    }

    setMaxTokensInvalid(false)
    maxTokensTimerRef.current = window.setTimeout(() => {
      maxTokensTimerRef.current = null
      commitMaxTokens(parsed)
    }, MAX_TOKENS_DEBOUNCE_MS)
  }

  const commitMaxTokensNow = () => {
    clearMaxTokensTimer()
    const parsed = parseMaxTokens(maxTokensText)

    if (parsed === 'invalid') {
      setMaxTokensInvalid(true)

      return
    }

    setMaxTokensInvalid(false)
    commitMaxTokens(parsed)
  }

  const handleVisionMode = useCallback(
    async (next: VisionMode) => {
      if (disabled || next === visionMode) {
        return
      }

      setOptimisticVisionMode(next)
      setSaveError(false)

      try {
        await setConfigValue('vision_mode', next)
      } catch {
        setOptimisticVisionMode(null)
        setSaveError(true)
      }
    },
    [disabled, setConfigValue, visionMode]
  )

  const applyVisionModel = useCallback(
    async (value: string) => {
      setSaveError(false)
      let next = { provider: 'auto', model: '' }

      if (value !== 'auto') {
        const separator = value.indexOf('::')

        if (separator > 0) {
          next = { provider: value.slice(0, separator), model: value.slice(separator + 2) }
        }
      }

      const providerRow = modelOptions?.providers?.find(provider => provider.slug === next.provider)

      try {
        await setModelAssignment(
          {
            scope: 'auxiliary',
            task: 'vision',
            provider: next.provider,
            model: next.model,
            ...(providerRow?.api_url ? { base_url: providerRow.api_url } : {})
          },
          profile || undefined
        )
        setVisionAssignment(next)

        try {
          const refreshed = await getAuxiliaryModels(profile || undefined)
          const vision = refreshed.tasks?.find(task => task.task === 'vision')
          const provider = vision?.provider?.trim() || 'auto'

          if (vision) {
            setVisionAssignment(
              provider !== 'auto' && vision.model
                ? { provider, model: vision.model }
                : { provider: 'auto', model: '' }
            )
          }
        } catch {
          // The assignment already succeeded; keep the optimistic local state.
        }
      } catch {
        setSaveError(true)
      }
    },
    [modelOptions, profile]
  )

  const selectedVisionValue =
    visionAssignment.provider !== 'auto' && visionAssignment.model
      ? `${visionAssignment.provider}::${visionAssignment.model}`
      : 'auto'

  const selectedVisionLabel =
    visionAssignment.provider !== 'auto' && visionAssignment.model
      ? visionAssignment.model
      : copy.visionModelAuto

  const providerGroups = useMemo(
    () =>
      (modelOptions?.providers ?? [])
        .map(provider => ({
          provider,
          models: (provider.models ?? [])
            .map(model => ({
              model,
              supportsVision: provider.capabilities?.[model]?.supports_vision === true
            }))
            .sort((a, b) => Number(b.supportsVision) - Number(a.supportsVision))
        }))
        .filter(group => group.models.length > 0),
    [modelOptions]
  )

  const currentModelTextOnly = useMemo(() => {
    const model = modelOptions?.model || mainModel
    const providerSlug = modelOptions?.provider || mainProvider
    const providers = modelOptions?.providers ?? []
    const row =
      providers.find(provider => provider.slug === providerSlug) ??
      providers.find(provider => Object.prototype.hasOwnProperty.call(provider.capabilities ?? {}, model))

    return row?.capabilities?.[model]?.supports_vision === false
  }, [mainModel, mainProvider, modelOptions])

  const hint = activeKey
    ? activeKey === 'max_tokens'
      ? copy.hintMaxTokens
      : copy[SLIDERS.find(spec => spec.key === activeKey)?.hint ?? 'hintTopP']
    : copy.hintDefault

  const zoneLabel = (spec: SliderSpec) => `${copy[spec.label]} — ${copy[spec.hint]}`

  const selectVisionModel = (provider: ModelOptionProvider, model: string) => `${provider.slug}::${model}`

  return (
    <Popover onOpenChange={setOpen} open={open}>
      <PopoverTrigger asChild>
        <Button
          aria-label={copy.trigger}
          className={PILL}
          data-active={active}
          data-slot="brain-eye-trigger"
          data-testid="brain-eye-trigger"
          disabled={disabled}
          size="sm"
          title={copy.trigger}
          type="button"
          variant="ghost"
        >
          <Brain className="size-3.5" />
          <Eye className="size-3.5" />
          {active ? (
            <span
              className="absolute top-1 right-1 size-1.5 rounded-full bg-(--dt-primary)"
              data-slot="brain-eye-dot"
              data-testid="brain-eye-dot"
            />
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="w-[360px] p-3"
        data-slot="brain-eye-popover"
        side="top"
        sideOffset={8}
      >
        <Tabs className="gap-2" onValueChange={value => setTab(value as BrainEyeTab)} value={tab}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="brain">{copy.brainTab}</TabsTrigger>
            <TabsTrigger value="eyes">{copy.eyesTab}</TabsTrigger>
          </TabsList>

          <TabsContent className="flex flex-col gap-2" value="brain">
            <svg
              aria-label={copy.brainZonesLabel}
              className="h-[128px] w-full"
              data-slot="brain-eye-svg"
              role="img"
              viewBox="0 0 248 142"
            >
              {SLIDERS.map(spec => {
                const zoneActive = activeKey === spec.key

                return (
                  <path
                    aria-label={zoneLabel(spec)}
                    className={cn(
                      'cursor-pointer transition-[fill,stroke,opacity] duration-150 focus-visible:outline-none',
                      zoneActive ? 'opacity-100' : 'opacity-80 hover:opacity-100'
                    )}
                    d={BRAIN_ZONES[spec.zone]}
                    data-active={zoneActive}
                    data-parameter={spec.key}
                    data-slot="brain-zone"
                    data-zone={spec.zone}
                    fill={
                      zoneActive
                        ? 'color-mix(in srgb, var(--dt-primary) 34%, var(--ui-bg-tertiary))'
                        : 'color-mix(in srgb, var(--dt-primary) 10%, var(--ui-bg-tertiary))'
                    }
                    key={spec.key}
                    onBlur={() => setFocusedKey(current => (current === spec.key ? null : current))}
                    onFocus={() => setFocusedKey(spec.key)}
                    onMouseEnter={() => setHoveredKey(spec.key)}
                    onMouseLeave={() => setHoveredKey(current => (current === spec.key ? null : current))}
                    role="button"
                    stroke={zoneActive ? 'var(--dt-primary)' : 'var(--ui-stroke-secondary)'}
                    strokeLinejoin="round"
                    strokeWidth={zoneActive ? 2 : 1.5}
                    tabIndex={0}
                  />
                )
              })}
            </svg>

            <p
              className="flex min-h-[2.75rem] items-center rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-bg-tertiary) px-2.5 py-1.5 text-[11px] leading-snug text-(--ui-text-secondary)"
              data-slot="brain-eye-hint"
              role="status"
            >
              {hint}
            </p>

            <div className="flex flex-col gap-2.5">
              {SLIDERS.map(spec => {
                const value = draft[spec.key]
                const highlighted = activeKey === spec.key
                const label = copy[spec.label]

                return (
                  <div
                    className={cn(
                      'rounded-md border border-transparent px-1.5 py-1 transition-colors',
                      highlighted && 'border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)'
                    )}
                    data-highlighted={highlighted}
                    data-parameter={spec.key}
                    data-slot="brain-eye-row"
                    key={spec.key}
                    onMouseEnter={() => setHoveredKey(spec.key)}
                    onMouseLeave={() => setHoveredKey(current => (current === spec.key ? null : current))}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-medium text-foreground">{label}</span>
                      <div className="flex shrink-0 items-center gap-1">
                        <span
                          className={cn(
                            'min-w-8 text-right font-mono text-[11px] tabular-nums',
                            value === null ? 'text-muted-foreground' : 'text-foreground'
                          )}
                          data-slot="brain-eye-value"
                        >
                          {value === null ? copy.auto : formattedValue(value, spec.digits)}
                        </span>
                        <Button
                          aria-label={copy.resetParam(label)}
                          className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                          data-parameter={spec.key}
                          data-slot="brain-eye-reset"
                          disabled={value === null}
                          onClick={() => resetParam(spec.key)}
                          size="icon-sm"
                          title={copy.resetParam(label)}
                          type="button"
                          variant="ghost"
                        >
                          <RefreshCw className="size-3" />
                        </Button>
                      </div>
                    </div>
                    <Slider
                      aria-label={label}
                      aria-valuetext={value === null ? copy.auto : formattedValue(value, spec.digits)}
                      className={cn(
                        'mt-2 w-full',
                        value === null && 'opacity-40',
                        highlighted && 'accent-(--dt-primary)'
                      )}
                      data-parameter={spec.key}
                      data-slot="brain-eye-slider"
                      max={spec.max}
                      min={spec.min}
                      onBlur={event => {
                        setFocusedKey(current => (current === spec.key ? null : current))

                        if (draggingRef.current === spec.key) {
                          commitSlider(spec.key, event.currentTarget.value)
                        }
                      }}
                      onChange={event => {
                        const nextValue = Number(event.currentTarget.value)
                        draggingRef.current = spec.key
                        replaceDraft({ ...draftRef.current, [spec.key]: nextValue })
                      }}
                      onFocus={() => setFocusedKey(spec.key)}
                      onKeyUp={event => {
                        if (draggingRef.current === spec.key) {
                          commitSlider(spec.key, event.currentTarget.value)
                        }
                      }}
                      onPointerUp={event => {
                        if (draggingRef.current === spec.key) {
                          commitSlider(spec.key, event.currentTarget.value)
                        }
                      }}
                      onMouseUp={event => {
                        if (draggingRef.current === spec.key) {
                          commitSlider(spec.key, event.currentTarget.value)
                        }
                      }}
                      onTouchEnd={event => {
                        if (draggingRef.current === spec.key) {
                          commitSlider(spec.key, event.currentTarget.value)
                        }
                      }}
                      step={spec.step}
                      value={value === null ? spec.autoValue : value}
                    />
                  </div>
                )
              })}
            </div>

            <div className="flex items-end justify-between gap-3 border-t border-(--ui-stroke-tertiary) pt-2.5">
              <label className="flex min-w-0 flex-col gap-1">
                <span className="text-[11px] font-medium text-muted-foreground">{copy.maxTokens}</span>
                <Input
                  aria-invalid={maxTokensInvalid}
                  aria-label={copy.maxTokens}
                  className={cn(
                    'h-7 w-28 font-mono text-xs',
                    maxTokensInvalid && 'border-destructive text-destructive'
                  )}
                  data-parameter="max_tokens"
                  data-slot="brain-eye-max-tokens"
                  inputMode="numeric"
                  onBlur={() => {
                    maxTokensFocusedRef.current = false
                    commitMaxTokensNow()
                  }}
                  onChange={event => handleMaxTokensChange(event.target.value)}
                  onFocus={() => {
                    maxTokensFocusedRef.current = true
                  }}
                  onKeyDown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      commitMaxTokensNow()
                    }
                  }}
                  placeholder={copy.auto}
                  value={maxTokensText}
                />
              </label>
              <Button
                className="h-7 text-xs"
                data-slot="brain-eye-reset-all"
                onClick={() => void resetAll()}
                size="sm"
                type="button"
                variant="outline"
              >
                {copy.resetAll}
              </Button>
            </div>

            <p className="text-[10px] leading-snug text-muted-foreground">{copy.brainFootnote}</p>

            {saveError ? (
              <p className="text-[11px] text-destructive" data-slot="brain-eye-error" role="alert">
                {copy.saveError}
              </p>
            ) : null}
          </TabsContent>

          <TabsContent className="flex flex-col gap-3" value="eyes">
            <div className="flex flex-col gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">{copy.eyesMode}</span>
              <SegmentedControl
                className="w-full [&>button]:px-1.5 [&>button]:text-[10.5px] [&>button]:whitespace-nowrap"
                disabled={disabled}
                onChange={mode => void handleVisionMode(mode)}
                options={[
                  { id: 'native', label: copy.modeNative },
                  { id: 'aux_fast', label: copy.modeAuxFast },
                  { id: 'aux_detailed', label: copy.modeAuxDetailed }
                ]}
                value={visionMode}
              />
              <p className="text-[11px] leading-snug text-muted-foreground">
                {visionMode === 'native'
                  ? copy.eyesNativeHint
                  : visionMode === 'aux_fast'
                    ? copy.eyesAuxFastHint
                    : copy.eyesAuxDetailedHint}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">{copy.visionModel}</span>
              {visionMode === 'native' ? (
                <>
                  <p
                    className="rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-bg-tertiary) px-2.5 py-2 text-xs text-muted-foreground"
                    data-slot="brain-eye-vision-native"
                  >
                    {copy.visionModelMain(mainModel)}
                  </p>
                  {currentModelTextOnly ? (
                    <Badge
                      className="flex w-full items-start gap-1.5 rounded-md px-2 py-1.5 text-[11px] leading-snug whitespace-normal"
                      data-slot="brain-eye-native-warning"
                      variant="warn"
                    >
                      <AlertTriangle aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
                      <span>{copy.nativeTextWarning}</span>
                    </Badge>
                  ) : null}
                </>
              ) : (
                <Select disabled={disabled} onValueChange={value => void applyVisionModel(value)} value={selectedVisionValue}>
                  <SelectTrigger aria-label={copy.visionModel} data-slot="brain-eye-vision-model" size="sm">
                    <SelectValue placeholder={loadingModels ? copy.visionModelsLoading : copy.visionModelAuto}>
                      {loadingModels && !modelOptions ? copy.visionModelsLoading : selectedVisionLabel}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="auto">{copy.visionModelAuto}</SelectItem>
                    {providerGroups.map(({ provider, models }) => (
                      <SelectGroup key={provider.slug}>
                        <SelectLabel>{provider.name || provider.slug}</SelectLabel>
                        {models.map(({ model, supportsVision }) => (
                          <SelectItem
                            data-vision={supportsVision ? 'true' : 'false'}
                            key={selectVisionModel(provider, model)}
                            value={selectVisionModel(provider, model)}
                          >
                            <span className="flex items-center gap-1.5">
                              <span>{model}</span>
                              {supportsVision ? (
                                <Eye
                                  aria-hidden="true"
                                  className="size-3 shrink-0 text-(--ui-text-tertiary)"
                                  data-slot="vision-capable-icon"
                                />
                              ) : null}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {loadingModels ? (
                <span className="text-[10px] text-muted-foreground">{copy.visionModelsLoading}</span>
              ) : null}
            </div>

            {saveError ? (
              <p className="text-[11px] text-destructive" data-slot="brain-eye-error" role="alert">
                {copy.saveError}
              </p>
            ) : null}

            <p className="text-[10px] leading-snug text-muted-foreground" data-slot="brain-eye-eyes-footnote">
              {copy.eyesFootnote}
            </p>
          </TabsContent>
        </Tabs>
      </PopoverContent>
    </Popover>
  )
}

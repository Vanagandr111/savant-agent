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
import { Switch } from '@/components/ui/switch'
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

interface BrainLobeGeometry {
  contour: string
  gyri: readonly string[]
}

/** Exact shared-boundary geometry for the side-profile brain (260x156). */
const BRAIN_GEOMETRY: Record<SliderSpec['zone'], BrainLobeGeometry> = {
  frontal: {
    contour:
      'M 78,90 C 66,94 48,94 40,84 C 30,72 34,48 52,34 C 72,20 98,17 122,20 C 117,38 112,56 108,72 C 98,78 88,85 78,90 Z',
    gyri: [
      'M 54,48 C 66,38 86,34 104,38',
      'M 46,70 C 58,62 72,62 84,68 C 92,72 98,64 102,54',
      'M 86,35 C 88,46 84,54 76,58',
      'M 52,82 C 60,78 68,78 74,82'
    ]
  },
  parietal: {
    contour:
      'M 122,20 C 154,17 186,25 206,44 C 224,61 224,80 210,92 C 202,84 195,74 186,68 C 162,74 134,76 108,72 C 112,56 117,38 122,20 Z',
    gyri: [
      'M 134,30 C 130,44 128,56 134,64',
      'M 132,48 C 150,42 168,44 184,52',
      'M 156,28 C 172,32 186,40 198,54',
      'M 184,52 C 194,58 204,68 206,78',
      'M 148,64 C 158,58 170,58 178,64'
    ]
  },
  temporal: {
    contour:
      'M 78,90 C 88,85 98,78 108,72 C 134,76 162,74 186,68 C 195,74 202,84 210,92 C 192,98 172,102 152,106 C 128,113 100,114 86,105 C 79,100 76,95 78,90 Z',
    gyri: [
      'M 92,94 C 118,88 148,86 178,80',
      'M 106,104 C 128,100 150,96 172,92',
      'M 118,88 C 122,94 120,98 114,101'
    ]
  },
  cerebellum: {
    contour:
      'M 152,106 C 172,102 192,98 210,92 C 214,106 206,126 186,133 C 168,139 152,130 148,118 C 146,113 148,108 152,106 Z',
    gyri: [
      'M 156,112 C 172,110 190,106 204,100',
      'M 155,119 C 172,118 190,114 205,108',
      'M 160,126 C 175,126 190,122 201,116',
      'M 170,131 C 180,131 190,128 196,124'
    ]
  }
}

const BRAIN_STEM = {
  outline: 'M 118,109 C 120,120 127,128 131,136 L 134,148 L 151,148 C 149,136 148,126 149,117',
  pons: 'M 129,122 C 134,128 138,136 140,145'
} as const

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

/** Side-on eye diagram for the «Глаза» tab; all inks come from theme tokens. */
function EyesDiagram({ label, mode, textOnly }: { label: string; mode: VisionMode; textOnly: boolean }) {
  const pupilR = mode === 'native' ? 13 : mode === 'aux_fast' ? 9 : mode === 'aux_detailed' ? 11 : 13
  const dimIris = (mode === 'native' && textOnly) || mode === 'off'

  return (
    <svg
      aria-label={label}
      className="w-full max-w-[228px] h-auto mx-auto select-none overflow-visible"
      data-slot="brain-eye-eyes-svg"
      role="img"
      viewBox="0 0 260 112"
    >
      <defs>
        <filter height="160%" id="eye-iris-glow" width="160%" x="-30%" y="-30%">
          <feGaussianBlur result="blur" stdDeviation="3" />
          <feMerge>
            <feMergeNode in="blur" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <clipPath id="eye-aperture">
          <path d="M 36,56 C 72,18 188,18 224,56 C 188,94 72,94 36,56 Z" />
        </clipPath>
      </defs>

      {/* Sclera, lid crease and inner corner */}
      <path
        d="M 36,56 C 72,18 188,18 224,56 C 188,94 72,94 36,56 Z"
        fill="currentColor"
        fillOpacity={0.04}
        stroke="var(--dt-primary)"
        strokeOpacity={0.55}
        strokeWidth={1.4}
      />
      <path
        d="M 52,37 C 88,10 172,10 208,37"
        fill="none"
        opacity={0.35}
        stroke="var(--ui-text-tertiary)"
        strokeLinecap="round"
        strokeWidth={1.1}
      />
      <path
        d="M 44,56 C 48,53 52,53 55,56 C 52,59 48,59 44,56 Z"
        fill="none"
        opacity={0.35}
        stroke="var(--ui-text-tertiary)"
        strokeLinecap="round"
        strokeWidth={1.1}
      />

      <g clipPath="url(#eye-aperture)">
        <circle
          cx="130"
          cy="56"
          data-slot="eye-iris"
          fill="var(--dt-primary)"
          fillOpacity={0.16}
          filter={dimIris ? undefined : 'url(#eye-iris-glow)'}
          opacity={dimIris ? 0.45 : 1}
          r="27"
          stroke="var(--dt-primary)"
          strokeOpacity={0.7}
          strokeWidth={1.5}
        />
        <circle
          cx="130"
          cy="56"
          fill="none"
          opacity={0.45}
          r="21"
          stroke="var(--dt-primary)"
          strokeWidth={0.9}
        />
        <path
          d="M 143,56 L 156,56 M 141,62.5 L 152.5,69 M 136.5,67.3 L 143,78.5 M 130,69 L 130,82 M 123.5,67.3 L 117,78.5 M 119,62.5 L 107.5,69 M 117,56 L 104,56 M 119,49.5 L 107.5,43 M 123.5,44.7 L 117,33.5 M 130,43 L 130,30 M 136.5,44.7 L 143,33.5 M 141,49.5 L 152.5,43"
          fill="none"
          opacity={0.35}
          stroke="var(--dt-primary)"
          strokeLinecap="round"
          strokeWidth={1}
        />
        <circle
          className="transition-all duration-200"
          cx="130"
          cy="56"
          data-slot="eye-pupil"
          fill="var(--ui-bg-tertiary)"
          r={pupilR}
          stroke="var(--dt-primary)"
          strokeOpacity={0.85}
          strokeWidth={1.2}
        />
        <circle cx="123" cy="49" fill="currentColor" opacity={0.7} pointerEvents="none" r="3.2" />
        <circle cx="136" cy="61" fill="currentColor" opacity={0.4} pointerEvents="none" r="1.4" />

        {mode === 'aux_detailed' ? (
          <g
            className="transition-all duration-200"
            data-slot="eye-mode-detailed"
            fill="none"
            stroke="var(--dt-primary)"
          >
            <circle cx="130" cy="56" opacity={0.55} r="35" strokeDasharray="4 3" strokeWidth={1.1} />
            <path d="M 48,44 L 212,44 M 40,56 L 220,56 M 48,68 L 212,68" opacity={0.22} strokeWidth={0.8} />
          </g>
        ) : null}
      </g>

      {mode === 'aux_fast' ? (
        <path
          className="transition-all duration-200"
          d="M 84,36 L 84,28 L 92,28 M 176,36 L 176,28 L 168,28 M 84,76 L 84,84 L 92,84 M 176,76 L 176,84 L 168,84"
          data-slot="eye-mode-fast"
          fill="none"
          opacity={0.9}
          stroke="var(--dt-primary)"
          strokeLinecap="round"
          strokeWidth={1.4}
        />
      ) : null}

      {mode === 'native' ? (
        <path
          className="transition-all duration-200"
          d="M 20,56 L 30,56 M 230,56 L 240,56"
          data-slot="eye-mode-native"
          fill="none"
          opacity={0.5}
          stroke="var(--dt-primary)"
          strokeLinecap="round"
          strokeWidth={1.4}
        />
      ) : null}
    </svg>
  )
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
  const popoverBodyRef = useRef<HTMLDivElement>(null)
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
  const [hoveredVisionMode, setHoveredVisionMode] = useState<VisionMode | null>(null)
  const visionMode = optimisticVisionMode ?? storedVisionMode
  const visionEnabled = visionMode !== 'off'
  const lastActiveVisionModeRef = useRef<VisionMode>(
    visionMode === 'off' ? DEFAULT_VISION_MODE : visionMode
  )
  const eyeMode = visionMode === 'off' ? 'off' : hoveredVisionMode ?? visionMode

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

  useEffect(() => {
    if (visionMode !== 'off') {
      lastActiveVisionModeRef.current = visionMode
    }
  }, [visionMode])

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

  const currentModelTextOnly = useMemo(() => {
    const model = modelOptions?.model || mainModel
    const providerSlug = modelOptions?.provider || mainProvider
    const providers = modelOptions?.providers ?? []
    const row =
      providers.find(provider => provider.slug === providerSlug) ??
      providers.find(provider => Object.prototype.hasOwnProperty.call(provider.capabilities ?? {}, model))

    return row?.capabilities?.[model]?.supports_vision === false
  }, [mainModel, mainProvider, modelOptions])

  const handleVisionMode = useCallback(
    async (next: VisionMode) => {
      if (disabled || next === visionMode) {
        return
      }

      if (next === 'native' && currentModelTextOnly) {
        return
      }

      if (next !== 'off') {
        lastActiveVisionModeRef.current = next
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
    [currentModelTextOnly, disabled, setConfigValue, visionMode]
  )

  const handleVisionEnabledChange = useCallback(
    (nextEnabled: boolean) => {
      if (disabled) {
        return
      }

      if (!nextEnabled) {
        void handleVisionMode('off')

        return
      }

      const preferred = lastActiveVisionModeRef.current
      void handleVisionMode(currentModelTextOnly && preferred === 'native' ? 'aux_fast' : preferred)
    },
    [currentModelTextOnly, disabled, handleVisionMode]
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

  const focusSlider = useCallback((key: SliderSpec['key']) => {
    const input = popoverBodyRef.current?.querySelector<HTMLInputElement>(
      `[data-slot="brain-eye-slider"][data-parameter="${key}"]`
    )

    input?.focus()
  }, [])

  const resetDefaults = useCallback(async () => {
    clearMaxTokensTimer()

    const previousGeneration = draftRef.current
    const previousAssignment = visionAssignment
    const empty: GenerationOverrides = { ...EMPTY_GENERATION }

    replaceDraft(empty)
    setMaxTokensText('')
    setMaxTokensInvalid(false)
    setSaveError(false)
    lastSentRef.current = empty
    setOptimisticVisionMode(DEFAULT_VISION_MODE)
    setVisionAssignment({ provider: 'auto', model: '' })

    try {
      await setConfigValue('generation', 'reset')
      await setConfigValue('vision_mode', DEFAULT_VISION_MODE)
      await setModelAssignment(
        { scope: 'auxiliary', task: 'vision', provider: 'auto', model: '' },
        profile || undefined
      )
    } catch {
      lastSentRef.current = null
      replaceDraft(previousGeneration)
      setOptimisticVisionMode(null)
      setVisionAssignment(previousAssignment)
      setSaveError(true)
    }
  }, [clearMaxTokensTimer, profile, replaceDraft, setConfigValue, visionAssignment])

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
        <div ref={popoverBodyRef}>
        <Tabs className="gap-2" onValueChange={value => setTab(value as BrainEyeTab)} value={tab}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="brain">{copy.brainTab}</TabsTrigger>
            <TabsTrigger value="eyes">{copy.eyesTab}</TabsTrigger>
          </TabsList>

          <TabsContent className="flex flex-col gap-2" value="brain">
            <svg
              aria-label={copy.brainZonesLabel}
              className="w-full max-w-[205px] h-auto mx-auto select-none overflow-visible"
              data-slot="brain-eye-svg"
              role="img"
              viewBox="0 0 260 156"
            >
              <defs>
                <filter height="140%" id="brain-lobe-glow" width="140%" x="-20%" y="-20%">
                  <feGaussianBlur result="blur" stdDeviation="3.5" />
                  <feMerge>
                    <feMergeNode in="blur" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>

              <g
                aria-hidden="true"
                data-slot="brain-stem"
                fill="var(--ui-bg-tertiary)"
                opacity={0.45}
                pointerEvents="none"
                stroke="var(--ui-stroke-secondary)"
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={1.3}
              >
                <path d={BRAIN_STEM.outline} />
                <path d={BRAIN_STEM.pons} fill="none" />
              </g>

              {SLIDERS.map(spec => {
                const zoneActive = activeKey === spec.key
                const zoneCustom = draft[spec.key] !== null
                const zoneDimmed = activeKey !== null && !zoneActive
                const geometry = BRAIN_GEOMETRY[spec.zone]
                const mainFill = zoneActive || zoneCustom ? 'var(--dt-primary)' : 'currentColor'
                const mainFillOpacity = zoneActive ? 0.24 : zoneCustom ? 0.12 : 0.04
                const mainStroke = zoneActive || zoneCustom ? 'var(--dt-primary)' : 'var(--ui-text-tertiary)'
                const mainStrokeOpacity = zoneActive ? 1 : zoneCustom ? 0.7 : 0.55
                const mainStrokeWidth = zoneActive ? 1.7 : 1.3
                const gyriStroke = zoneActive || zoneCustom ? 'var(--dt-primary)' : 'var(--ui-text-tertiary)'
                const gyriOpacity = zoneActive ? 0.85 : zoneCustom ? 0.55 : 0.32
                const gyriStrokeWidth = zoneActive ? 1.25 : 1.1

                return (
                  <g
                    aria-label={zoneLabel(spec)}
                    className="cursor-pointer transition-all duration-200 focus-visible:outline-none"
                    data-active={zoneActive}
                    data-custom={zoneCustom}
                    data-parameter={spec.key}
                    data-slot="brain-zone"
                    data-zone={spec.zone}
                    key={spec.key}
                    onBlur={() => setFocusedKey(current => (current === spec.key ? null : current))}
                    onClick={() => focusSlider(spec.key)}
                    onFocus={() => setFocusedKey(spec.key)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        focusSlider(spec.key)
                      }
                    }}
                    onMouseEnter={() => setHoveredKey(spec.key)}
                    onMouseLeave={() => setHoveredKey(current => (current === spec.key ? null : current))}
                    opacity={zoneDimmed ? 0.65 : 1}
                    role="button"
                    style={{
                      transition:
                        'opacity 200ms ease, fill 200ms ease, fill-opacity 200ms ease, stroke 200ms ease, stroke-opacity 200ms ease, stroke-width 200ms ease'
                    }}
                    tabIndex={0}
                  >
                    <path
                      className="transition-all duration-200"
                      d={geometry.contour}
                      data-slot="brain-lobe"
                      fill={mainFill}
                      fillOpacity={mainFillOpacity}
                      filter={zoneActive ? 'url(#brain-lobe-glow)' : undefined}
                      stroke={mainStroke}
                      strokeLinejoin="round"
                      strokeOpacity={mainStrokeOpacity}
                      strokeWidth={mainStrokeWidth}
                      style={{
                        transition:
                          'fill 200ms ease, fill-opacity 200ms ease, stroke 200ms ease, stroke-opacity 200ms ease, stroke-width 200ms ease'
                      }}
                    />
                    {geometry.gyri.map((d, index) => (
                      <path
                        className="transition-all duration-200"
                        d={d}
                        data-slot="brain-gyri"
                        fill="none"
                        key={`${spec.key}-gyrus-${index}`}
                        pointerEvents="none"
                        stroke={gyriStroke}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeOpacity={gyriOpacity}
                        strokeWidth={gyriStrokeWidth}
                        style={{
                          transition:
                            'stroke 200ms ease, stroke-opacity 200ms ease, stroke-width 200ms ease'
                        }}
                      />
                    ))}
                  </g>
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

            <div className="flex flex-col gap-1.5">
              {SLIDERS.map(spec => {
                const value = draft[spec.key]
                const highlighted = activeKey === spec.key
                const label = copy[spec.label]

                return (
                  <div
                    className={cn(
                      'rounded-md border border-transparent px-1.5 py-0.5 transition-colors',
                      highlighted && 'border-(--ui-stroke-secondary) bg-(--ui-bg-tertiary)'
                    )}
                    data-highlighted={highlighted}
                    data-parameter={spec.key}
                    data-slot="brain-eye-row"
                    key={spec.key}
                    onMouseEnter={() => setHoveredKey(spec.key)}
                    onMouseLeave={() => setHoveredKey(current => (current === spec.key ? null : current))}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate text-xs font-medium text-foreground">{label}</span>
                        <span
                          className="font-mono text-[9px] leading-tight text-(--ui-text-tertiary)"
                          data-slot="brain-eye-param-name"
                        >
                          {spec.key}
                        </span>
                      </span>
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
                        'mt-1.5 w-full',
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

            <div className="border-t border-(--ui-stroke-tertiary) pt-2">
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
            </div>

            <p className="text-[10px] leading-snug text-muted-foreground">{copy.brainFootnote}</p>

            {saveError ? (
              <p className="text-[11px] text-destructive" data-slot="brain-eye-error" role="alert">
                {copy.saveError}
              </p>
            ) : null}
          </TabsContent>

          <TabsContent className="flex flex-col gap-3" value="eyes">
            <div
              className="flex items-center justify-between gap-3 rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-bg-tertiary) px-2.5 py-2"
              data-slot="brain-eye-power"
            >
              <span className="text-xs font-medium text-foreground">{copy.eyesTab}</span>
              <Switch
                aria-label={copy.eyesTab}
                checked={visionEnabled}
                data-slot="brain-eye-vision-switch"
                data-testid="brain-eye-vision-switch"
                disabled={disabled}
                onCheckedChange={checked => handleVisionEnabledChange(checked)}
                size="xs"
              />
            </div>
            <EyesDiagram label={copy.eyesTab} mode={eyeMode} textOnly={currentModelTextOnly} />
            {visionEnabled ? (
              <>
            <div className="flex flex-col gap-2">
              <span className="text-[11px] font-medium text-muted-foreground">{copy.eyesMode}</span>
              <div
                onMouseLeave={() => setHoveredVisionMode(null)}
                onMouseOver={event => {
                  const button = (event.target as Element | null)?.closest?.('button')

                  if (!button) {
                    setHoveredVisionMode(null)

                    return
                  }

                  const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
                  const index = buttons.indexOf(button as HTMLButtonElement)

                  setHoveredVisionMode((['native', 'aux_fast', 'aux_detailed'] as const)[index] ?? null)
                }}
              >
                <SegmentedControl
                  className="w-full [&>button]:px-1.5 [&>button]:text-[10.5px] [&>button]:whitespace-nowrap"
                  disabled={disabled}
                  onChange={mode => void handleVisionMode(mode)}
                  options={[
                    { id: 'native', label: copy.modeNative, disabled: currentModelTextOnly },
                    { id: 'aux_fast', label: copy.modeAuxFast },
                    { id: 'aux_detailed', label: copy.modeAuxDetailed }
                  ]}
                  value={visionMode}
                />
              </div>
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

            <p className="text-[10px] leading-snug text-muted-foreground" data-slot="brain-eye-eyes-footnote">
              {copy.eyesFootnote}
            </p>
              </>
            ) : (
              <p className="text-[11px] leading-snug text-muted-foreground" data-slot="brain-eye-vision-off-hint">
                {copy.visionOffHint}
              </p>
            )}

            {saveError ? (
              <p className="text-[11px] text-destructive" data-slot="brain-eye-error" role="alert">
                {copy.saveError}
              </p>
            ) : null}

          </TabsContent>
        </Tabs>
          <div className="mt-2 flex justify-end border-t border-(--ui-stroke-tertiary) pt-2">
            <Button
              className="h-7 text-xs"
              data-slot="brain-eye-reset-defaults"
              disabled={disabled}
              onClick={() => void resetDefaults()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {copy.resetDefaults}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

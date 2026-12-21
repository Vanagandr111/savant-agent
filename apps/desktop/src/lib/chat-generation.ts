/** Dynamic generation override shapes mirrored from `session.info` (Brain/Eyes popover). */

export const GENERATION_KEYS = ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'max_tokens'] as const

export type GenerationKey = (typeof GENERATION_KEYS)[number]

export interface GenerationOverrides {
  temperature: number | null
  top_p: number | null
  frequency_penalty: number | null
  presence_penalty: number | null
  max_tokens: number | null
}

export const EMPTY_GENERATION: GenerationOverrides = {
  temperature: null,
  top_p: null,
  frequency_penalty: null,
  presence_penalty: null,
  max_tokens: null
}

export type VisionMode = 'native' | 'aux_fast' | 'aux_detailed' | 'off'

export const DEFAULT_VISION_MODE: VisionMode = 'native'

const VISION_MODES: readonly VisionMode[] = ['native', 'aux_fast', 'aux_detailed', 'off']

export function isVisionMode(value: unknown): value is VisionMode {
  return typeof value === 'string' && (VISION_MODES as readonly string[]).includes(value)
}

function numericOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Coerce a `session.info.generation` object into the full five-key shape. */
export function normalizeGeneration(raw: unknown): GenerationOverrides {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  return {
    temperature: numericOrNull(source.temperature),
    top_p: numericOrNull(source.top_p),
    frequency_penalty: numericOrNull(source.frequency_penalty),
    presence_penalty: numericOrNull(source.presence_penalty),
    max_tokens: typeof source.max_tokens === 'number' && Number.isInteger(source.max_tokens) && source.max_tokens > 0
      ? source.max_tokens
      : null
  }
}

export function sameGeneration(a: GenerationOverrides, b: GenerationOverrides): boolean {
  return (
    a.temperature === b.temperature &&
    a.top_p === b.top_p &&
    a.frequency_penalty === b.frequency_penalty &&
    a.presence_penalty === b.presence_penalty &&
    a.max_tokens === b.max_tokens
  )
}

/** True when any generation parameter is pinned away from Auto (0 is a real value). */
export function hasCustomGeneration(generation: GenerationOverrides): boolean {
  return GENERATION_KEYS.some(key => generation[key] !== null)
}

/** Non-default eyes mode (Native is the default). */
export function hasCustomVisionMode(mode: VisionMode | null | undefined): boolean {
  return Boolean(mode && mode !== DEFAULT_VISION_MODE)
}

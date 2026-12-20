/** Pure helpers for clean-view HUD recovery and star birth/death animation timing. */

export const BIRTH_DURATION_MS = 1600
export const DEATH_DURATION_MS = 1250
export const BIRTH_STAGGER_MS = 160
export const DEATH_STAGGER_MS = 140

export function isHudRestoreKey(
  event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>,
  hudVisible: boolean
): boolean {
  if (hudVisible) {
    return false
  }
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return false
  }
  return event.key === 'o' || event.key === 'O' || event.key === 'Escape'
}

export function planBirthAnimations(paths: readonly string[], now: number): Record<string, number> {
  const plan: Record<string, number> = {}
  let index = 0
  for (const path of paths) {
    if (!path || path in plan) {
      continue
    }
    plan[path] = now + index * BIRTH_STAGGER_MS
    index += 1
  }
  return plan
}

export function planDeathAnimations(paths: readonly string[], now: number): Record<string, number> {
  const plan: Record<string, number> = {}
  let index = 0
  for (const path of paths) {
    if (!path || path in plan) {
      continue
    }
    plan[path] = now + index * DEATH_STAGGER_MS
    index += 1
  }
  return plan
}

export interface BirthPhase {
  active: boolean
  progress: number
  starScale: number
  starAlpha: number
  flash: number
  ring: number
  sparks: number
}

/** Lifecycle curve of a newborn star; reduced motion is a gentle fade only. */
export function birthPhase(elapsedMs: number, reducedMotion: boolean): BirthPhase {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= BIRTH_DURATION_MS) {
    return { active: false, progress: 1, starScale: 1, starAlpha: 1, flash: 0, ring: 0, sparks: 0 }
  }
  const progress = elapsedMs / BIRTH_DURATION_MS
  if (reducedMotion) {
    const fade = Math.min(1, progress * 2.2)
    return { active: true, progress, starScale: 0.82 + 0.18 * fade, starAlpha: fade, flash: 0, ring: 0, sparks: 0 }
  }
  const grow = 1 - Math.pow(1 - Math.min(1, progress * 2.4), 3)
  const fadeIn = Math.min(1, progress * 5)
  const flash = progress < 0.34 ? Math.pow(1 - progress / 0.34, 2) : 0
  const ring = progress < 0.55 ? progress / 0.55 : 1 - (progress - 0.55) / 0.45
  const sparks = progress < 0.72 ? 1 - progress / 0.72 : 0
  return {
    active: true,
    progress,
    starScale: 0.18 + 0.82 * grow,
    starAlpha: fadeIn,
    flash,
    ring: Math.max(0, ring),
    sparks: Math.max(0, sparks)
  }
}

export interface DeathPhase {
  active: boolean
  progress: number
  collapse: number
  burst: number
  shards: number
}

export function deathPhase(elapsedMs: number, reducedMotion: boolean): DeathPhase {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs >= DEATH_DURATION_MS) {
    return { active: false, progress: 1, collapse: 0, burst: 0, shards: 0 }
  }
  const progress = elapsedMs / DEATH_DURATION_MS
  if (reducedMotion) {
    return { active: true, progress, collapse: 0, burst: 0, shards: 0 }
  }
  const collapse = progress < 0.22 ? 1 - progress / 0.22 : 0
  const burst = progress >= 0.16 && progress < 0.5 ? 1 - (progress - 0.16) / 0.34 : 0
  const shards = progress >= 0.2 && progress < 0.92 ? 1 - (progress - 0.2) / 0.72 : 0
  return { active: true, progress, collapse, burst: Math.max(0, burst), shards: Math.max(0, shards) }
}

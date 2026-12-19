/** Strictly bounded [+0%, +10%] star size boost from a note's text volume. */
export function starSizeMultiplier(sizeBytes?: number): number {
  const bytes = Number.isFinite(Number(sizeBytes)) ? Math.max(0, Number(sizeBytes)) : 0
  if (bytes <= 600) {
    return 1
  }
  const ratio = Math.min(1, Math.log1p(bytes - 600) / Math.log1p(120000 - 600))
  return 1 + 0.1 * Math.max(0, ratio)
}

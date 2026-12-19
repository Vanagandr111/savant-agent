export interface CardPosition {
  left: number
  top: number
}

export interface CardBounds {
  parentWidth: number
  parentHeight: number
  cardWidth: number
  cardHeight: number
}

/** Keep a floating card fully inside its parent viewport. */
export function clampCardPosition(position: CardPosition, bounds: CardBounds): CardPosition {
  const maxLeft = Math.max(0, bounds.parentWidth - bounds.cardWidth)
  const maxTop = Math.max(0, bounds.parentHeight - bounds.cardHeight)
  return {
    left: Math.min(maxLeft, Math.max(0, position.left)),
    top: Math.min(maxTop, Math.max(0, position.top))
  }
}

export function dragCardPosition(
  start: CardPosition,
  dx: number,
  dy: number,
  bounds: CardBounds
): CardPosition {
  return clampCardPosition({ left: start.left + dx, top: start.top + dy }, bounds)
}

import { dropIndexFromMidpoints } from "@/lib/tab-drag-drop"

export interface DetachedTabPoint {
  x: number
  y: number
}

export interface DetachedTabRect {
  left: number
  top: number
  right: number
  bottom: number
}

/** 将屏幕物理坐标换算到目标窗口，再判断是否落在页签栏上。 */
export function detachedTabDropIndex(
  screenPoint: DetachedTabPoint,
  innerOrigin: DetachedTabPoint,
  scaleFactor: number,
  strip: DetachedTabRect,
  tabRects: readonly DetachedTabRect[]
): number | null {
  const coordinates = [
    screenPoint.x,
    screenPoint.y,
    innerOrigin.x,
    innerOrigin.y,
    scaleFactor,
    strip.left,
    strip.top,
    strip.right,
    strip.bottom,
  ]
  if (
    coordinates.some((value) => !Number.isFinite(value)) ||
    scaleFactor <= 0 ||
    strip.right <= strip.left ||
    strip.bottom <= strip.top ||
    tabRects.some(
      (rect) =>
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.right) ||
        rect.right < rect.left
    )
  ) {
    return null
  }

  const x = (screenPoint.x - innerOrigin.x) / scaleFactor
  const y = (screenPoint.y - innerOrigin.y) / scaleFactor
  if (
    x < strip.left ||
    x >= strip.right ||
    y < strip.top ||
    y >= strip.bottom
  ) {
    return null
  }

  return dropIndexFromMidpoints(
    x,
    tabRects.map((rect) => (rect.left + rect.right) / 2)
  )
}

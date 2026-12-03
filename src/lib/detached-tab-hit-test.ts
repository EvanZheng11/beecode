import { dropIndexFromMidpoints } from "@/lib/tab-drag-drop"

export interface DetachedTabPoint {
  x: number
  y: number
}

/** 判断本窗口真正可见的页签栏；文件栏不存在时才使用空栏接收位置。 */
export function inspectDetachedTabDrop(
  point: DetachedTabPoint,
  doc: Document = document
): number | null {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) return null
  const visible = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    if (
      element.checkVisibility?.({ visibilityProperty: true }) === false ||
      doc.defaultView?.getComputedStyle(element).visibility === "hidden"
    ) {
      return false
    }
    return true
  }
  const strips = Array.from(
    doc.querySelectorAll<HTMLElement>("[data-detached-tab-strip]")
  ).filter(visible)
  const candidates = strips.length
    ? strips
    : Array.from(
        doc.querySelectorAll<HTMLElement>("[data-detached-fallback-strip]")
      ).filter(visible)
  const topmost = doc.elementFromPoint(point.x, point.y)
  if (!topmost) return null

  for (const strip of candidates) {
    if (!strip.contains(topmost)) continue
    const tabRects = Array.from(
      strip.querySelectorAll<HTMLElement>("[data-file-tab-id]")
    ).map((tab) => tab.getBoundingClientRect())
    const bounds = strip.getBoundingClientRect()
    if (
      point.x < bounds.left ||
      point.x >= bounds.right ||
      point.y < bounds.top ||
      point.y >= bounds.bottom
    ) {
      continue
    }
    return dropIndexFromMidpoints(
      point.x,
      tabRects.map((rect) => (rect.left + rect.right) / 2)
    )
  }
  return null
}

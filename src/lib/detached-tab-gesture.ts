export const DETACHED_TAB_DRAG_END_EVENT = "detached-tabs:drag-end"

let cancelActiveDrag: (() => void) | null = null

export function trackDetachedTabDrag(cancel: () => void): () => void {
  cancelActiveDrag = cancel
  return () => {
    if (cancelActiveDrag === cancel) cancelActiveDrag = null
  }
}

export function cancelDetachedTabDrag(): boolean {
  const cancel = cancelActiveDrag
  if (!cancel) return false
  cancelActiveDrag = null
  cancel()
  return true
}

/** 只在当前文档内传递页签身份，实际落点和交接由协调器确认。 */
export function notifyDetachedTabDragEnd(tabId: string): void {
  window.dispatchEvent(
    new CustomEvent<string>(DETACHED_TAB_DRAG_END_EVENT, { detail: tabId })
  )
}

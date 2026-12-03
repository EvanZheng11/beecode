import { useEffect, useState } from "react"

import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { inspectDetachedTabDrop } from "@/lib/detached-tab-hit-test"
import { getShellTransport, isDesktop } from "@/lib/transport"
import { randomUUID } from "@/lib/utils"

const TAB_DRAG_TYPE = "application/x-beecode-detached-tab"
const DROP_RECEIPT_MS = 5000

interface NativeTabDrop {
  sourceWindow: string
  gestureId: string
  index: number | null
}

interface ReleasedNativeTabDrag {
  gestureId: string
  tabId: string
}

type ReleaseListener = (release: ReleasedNativeTabDrag | null) => void

let modeRequest: Promise<boolean> | undefined
let gesture: (ReleasedNativeTabDrag & { endedAt: number | null }) | null = null
const releaseListeners = new Set<ReleaseListener>()

export function subscribeNativeDetachedTabRelease(listener: ReleaseListener) {
  releaseListeners.add(listener)
  return () => {
    releaseListeners.delete(listener)
  }
}

function publishRelease(release: ReleasedNativeTabDrag | null) {
  for (const listener of releaseListeners) listener(release)
}

export function useNativeDetachedTabDrag(): boolean {
  const [enabled, setEnabled] = useState(false)
  useEffect(() => {
    if (!isDesktop()) return
    let mounted = true
    modeRequest ??= getShellTransport()
      .call<boolean>("detached_tab_uses_native_drag")
      .catch(() => false)
    void modeRequest.then((native) => {
      if (mounted) setEnabled(native)
    })
    return () => {
      mounted = false
    }
  }, [])
  return enabled
}

export function startNativeDetachedTabDrag(data: DataTransfer, tabId: string) {
  const id = randomUUID()
  data.setData(
    TAB_DRAG_TYPE,
    JSON.stringify({ sourceWindow: getCurrentWindowLabel(), gestureId: id })
  )
  data.effectAllowed = "move"
  gesture = { gestureId: id, tabId, endedAt: null }
  publishRelease(null)
}

export function endNativeDetachedTabDrag() {
  if (!gesture || gesture.endedAt !== null) return
  // dragend 同样会在取消时触发，目标的回执也可能晚到。
  gesture.endedAt = Date.now()
  publishRelease({ gestureId: gesture.gestureId, tabId: gesture.tabId })
}

export function isNativeDetachedTabDragPending(tabId: string): boolean {
  return (
    gesture?.tabId === tabId &&
    (gesture.endedAt === null ||
      Date.now() - gesture.endedAt <= DROP_RECEIPT_MS)
  )
}

export function consumeNativeDetachedTabDrag(
  id: string,
  intent: "drop" | "confirmDetach" = "drop"
): string | null {
  if (gesture?.gestureId !== id) return null
  const { endedAt } = gesture
  if (intent === "confirmDetach") {
    if (endedAt === null) return null
  } else if (endedAt !== null && Date.now() - endedAt > DROP_RECEIPT_MS) {
    return null
  }
  const { tabId } = gesture
  gesture = null
  publishRelease(null)
  return tabId
}

export function listenNativeDetachedTabDrops(
  onDrop: (drop: NativeTabDrop) => void
) {
  const tabData = (event: DragEvent) =>
    event.isTrusted &&
    event.dataTransfer?.types.includes(TAB_DRAG_TYPE) &&
    document.elementFromPoint(event.clientX, event.clientY)
      ? event.dataTransfer
      : null
  const accept = (event: DragEvent) => {
    const data = tabData(event)
    if (!data) return
    event.preventDefault()
    data.dropEffect = "move"
  }
  const receive = (event: DragEvent) => {
    const data = tabData(event)
    if (!data) return
    event.preventDefault()
    const encoded = data.getData(TAB_DRAG_TYPE)
    if (encoded.length > 256) return
    let payload: Partial<NativeTabDrop> | null
    try {
      payload = JSON.parse(encoded)
    } catch {
      return
    }
    if (
      typeof payload?.sourceWindow !== "string" ||
      !/^(?:main|remote-workspace-[1-9]\d*|detached-tabs-[a-f0-9]+)$/.test(
        payload.sourceWindow
      ) ||
      typeof payload.gestureId !== "string" ||
      !/^[\da-f-]{36}$/i.test(payload.gestureId)
    )
      return
    onDrop({
      sourceWindow: payload.sourceWindow,
      gestureId: payload.gestureId,
      // 可信的应用内 drop 也能确认在栏外松手。系统只报告 dragend 时不能据此分离。
      index: inspectDetachedTabDrop({ x: event.clientX, y: event.clientY }),
    })
  }
  document.addEventListener("dragenter", accept)
  document.addEventListener("dragover", accept)
  document.addEventListener("drop", receive)
  return () => {
    document.removeEventListener("dragenter", accept)
    document.removeEventListener("dragover", accept)
    document.removeEventListener("drop", receive)
  }
}

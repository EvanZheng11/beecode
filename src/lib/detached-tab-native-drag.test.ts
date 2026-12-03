import { afterEach, describe, expect, it, vi } from "vitest"

import {
  consumeNativeDetachedTabDrag,
  endNativeDetachedTabDrag,
  isNativeDetachedTabDragPending,
  startNativeDetachedTabDrag,
  subscribeNativeDetachedTabRelease,
} from "./detached-tab-native-drag"

vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => "main",
}))

describe("Wayland 页签拖拽凭证", () => {
  afterEach(() => vi.useRealTimers())

  function start() {
    const setData = vi.fn()
    const data = { setData, effectAllowed: "none" } as unknown as DataTransfer
    startNativeDetachedTabDrag(data, "file:%2Fsome-file")
    const [type, serialized] = setData.mock.calls[0]
    const payload = JSON.parse(serialized)
    expect(type).toBe("application/x-beecode-detached-tab")
    expect(data.effectAllowed).toBe("move")
    expect(payload).toEqual({
      sourceWindow: "main",
      gestureId: expect.any(String),
    })
    return payload.gestureId as string
  }

  it("只发送窗口标识和一次性凭证，松手事件不消耗凭证", () => {
    const id = start()
    expect(isNativeDetachedTabDragPending("file:%2Fsome-file")).toBe(true)
    endNativeDetachedTabDrag()
    expect(isNativeDetachedTabDragPending("file:%2Fsome-file")).toBe(true)
    expect(consumeNativeDetachedTabDrag("different-gesture")).toBeNull()
    expect(consumeNativeDetachedTabDrag(id)).toBe("file:%2Fsome-file")
    expect(isNativeDetachedTabDragPending("file:%2Fsome-file")).toBe(false)
    expect(consumeNativeDetachedTabDrag(id)).toBeNull()
  })

  it("不接收过期的落点回执", () => {
    vi.useFakeTimers()
    const id = start()
    endNativeDetachedTabDrag()
    vi.advanceTimersByTime(5001)
    expect(isNativeDetachedTabDragPending("file:%2Fsome-file")).toBe(false)
    expect(consumeNativeDetachedTabDrag(id)).toBeNull()
    expect(consumeNativeDetachedTabDrag(id, "confirmDetach")).toBe(
      "file:%2Fsome-file"
    )
  })

  it("只提供一次松手确认，实际落点会撤掉确认入口", () => {
    const listener = vi.fn()
    const unsubscribe = subscribeNativeDetachedTabRelease(listener)
    const id = start()
    expect(consumeNativeDetachedTabDrag(id, "confirmDetach")).toBeNull()
    listener.mockClear()
    endNativeDetachedTabDrag()
    endNativeDetachedTabDrag()
    expect(listener.mock.calls).toEqual([
      [{ gestureId: id, tabId: "file:%2Fsome-file" }],
    ])
    expect(consumeNativeDetachedTabDrag(id)).toBe("file:%2Fsome-file")
    expect(listener).toHaveBeenLastCalledWith(null)
    expect(consumeNativeDetachedTabDrag(id, "confirmDetach")).toBeNull()
    unsubscribe()
  })
})

import { afterEach, describe, expect, it, vi } from "vitest"

import { inspectDetachedTabDrop } from "./detached-tab-hit-test"

function rect(
  left: number,
  top: number,
  right: number,
  bottom: number
): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
    toJSON: () => ({}),
  }
}

function position(element: HTMLElement, bounds: DOMRect) {
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(bounds)
}

afterEach(() => {
  document.body.innerHTML = ""
  vi.restoreAllMocks()
})

describe("inspectDetachedTabDrop", () => {
  it("只命中可见文件页签栏并计算目标位置", () => {
    document.body.innerHTML =
      '<div data-detached-tab-strip><div data-file-tab-id="a"></div><div data-file-tab-id="b"></div></div><div data-detached-fallback-strip></div>'
    const strip = document.querySelector<HTMLElement>(
      "[data-detached-tab-strip]"
    )!
    const tabs = strip.querySelectorAll<HTMLElement>("[data-file-tab-id]")
    const fallback = document.querySelector<HTMLElement>(
      "[data-detached-fallback-strip]"
    )!
    position(strip, rect(100, 0, 400, 40))
    position(tabs[0], rect(100, 0, 200, 40))
    position(tabs[1], rect(200, 0, 300, 40))
    position(fallback, rect(0, 0, 100, 40))
    vi.spyOn(document, "elementFromPoint").mockReturnValue(tabs[1])

    expect(inspectDetachedTabDrop({ x: 225, y: 10 })).toBe(1)
    expect(inspectDetachedTabDrop({ x: 10, y: 10 })).toBeNull()
  })

  it("文件栏不可见时允许落入空栏，遮挡时不接受", () => {
    document.body.innerHTML =
      '<div data-detached-fallback-strip><span></span></div><div id="overlay"></div>'
    const fallback = document.querySelector<HTMLElement>(
      "[data-detached-fallback-strip]"
    )!
    const overlay = document.querySelector<HTMLElement>("#overlay")!
    position(fallback, rect(0, 0, 300, 40))
    const topmost = vi
      .spyOn(document, "elementFromPoint")
      .mockReturnValue(fallback.firstElementChild)

    expect(inspectDetachedTabDrop({ x: 10, y: 10 })).toBe(0)
    topmost.mockReturnValue(overlay)
    expect(inspectDetachedTabDrop({ x: 10, y: 10 })).toBeNull()
  })

  it("隐藏的文件栏不会阻止主窗口使用会话页签栏作为接收位置", () => {
    document.body.innerHTML =
      '<div data-detached-tab-strip style="visibility:hidden"></div><div data-detached-fallback-strip></div>'
    const strip = document.querySelector<HTMLElement>(
      "[data-detached-tab-strip]"
    )!
    const fallback = document.querySelector<HTMLElement>(
      "[data-detached-fallback-strip]"
    )!
    position(strip, rect(0, 0, 300, 40))
    position(fallback, rect(0, 0, 300, 40))
    vi.spyOn(document, "elementFromPoint").mockReturnValue(fallback)

    expect(inspectDetachedTabDrop({ x: 10, y: 10 })).toBe(0)
  })
})

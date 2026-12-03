import { describe, expect, it } from "vitest"

import { detachedTabDropIndex } from "./detached-tab-drop"

const strip = { left: 0, top: 0, right: 300, bottom: 40 }
const tabs = [
  { left: 0, top: 0, right: 100, bottom: 40 },
  { left: 100, top: 0, right: 200, bottom: 40 },
]

describe("detachedTabDropIndex", () => {
  it("按目标窗口缩放和负屏幕坐标计算插入位置", () => {
    const origin = { x: -1200, y: 100 }
    expect(
      detachedTabDropIndex({ x: -1160, y: 120 }, origin, 2, strip, tabs)
    ).toBe(0)
    expect(
      detachedTabDropIndex({ x: -1040, y: 120 }, origin, 2, strip, tabs)
    ).toBe(1)
    expect(
      detachedTabDropIndex({ x: -700, y: 120 }, origin, 2, strip, tabs)
    ).toBe(2)
  })

  it("不把页签栏之外或无效的坐标识别为接收目标", () => {
    const origin = { x: 10, y: 20 }
    expect(
      detachedTabDropIndex({ x: 310, y: 30 }, origin, 1, strip, tabs)
    ).toBeNull()
    expect(
      detachedTabDropIndex({ x: 20, y: 60 }, origin, 1, strip, tabs)
    ).toBeNull()
    expect(
      detachedTabDropIndex({ x: 20, y: 30 }, origin, 0, strip, tabs)
    ).toBeNull()
    expect(
      detachedTabDropIndex({ x: NaN, y: 30 }, origin, 1, strip, tabs)
    ).toBeNull()
  })

  it("空页签栏可以接收第一个页签", () => {
    expect(
      detachedTabDropIndex({ x: 5, y: 5 }, { x: 0, y: 0 }, 1, strip, [])
    ).toBe(0)
  })
})

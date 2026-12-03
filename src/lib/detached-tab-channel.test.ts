import { afterEach, describe, expect, it, vi } from "vitest"

import {
  createDetachedTabChannel,
  openDetachedTabChannel,
} from "./detached-tab-channel"
import type { DetachedTabSignal } from "./detached-tab-channel"

const tauriEvents = vi.hoisted(() => ({
  emitTo: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn().mockResolvedValue(() => {}),
}))

vi.mock("@tauri-apps/api/event", () => tauriEvents)

function testBus() {
  const listeners = new Map<string, (value: unknown) => void>()
  const sent: Array<{ target: string; message: unknown }> = []
  return {
    sent,
    transport(label: string) {
      return {
        send: async (target: string, message: unknown) => {
          sent.push({ target, message })
          listeners.get(target)?.(message)
        },
        subscribe: async (handler: (message: unknown) => void) => {
          listeners.set(label, handler)
          return () => listeners.delete(label)
        },
      }
    },
    deliver(label: string, message: unknown) {
      listeners.get(label)?.(message)
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("detached tab channel", () => {
  it("只向指定窗口发送请求并接收其回复", async () => {
    const bus = testBus()
    const handleTarget = vi.fn(async () => ({ index: 2 }))
    const source = await createDetachedTabChannel(
      "main",
      bus.transport("main"),
      vi.fn()
    )
    const target = await createDetachedTabChannel(
      "detached-tabs-a",
      bus.transport("detached-tabs-a"),
      handleTarget
    )

    await expect(
      source.request("detached-tabs-a", "inspect-drop", { x: 3 })
    ).resolves.toEqual({ index: 2 })
    expect(handleTarget).toHaveBeenCalledWith("inspect-drop", { x: 3 }, "main")
    expect(bus.sent.map((entry) => entry.target)).toEqual([
      "detached-tabs-a",
      "main",
    ])
    source.close()
    target.close()
  })

  it("不接受标签不匹配的回复，超时不宣称目标未执行", async () => {
    vi.useFakeTimers()
    const bus = testBus()
    const source = await createDetachedTabChannel(
      "main",
      bus.transport("main"),
      vi.fn()
    )
    const result = source.request("detached-tabs-a", "finish-transfer", {}, 20)
    const request = bus.sent[0].message as { id: string }
    bus.deliver("main", {
      kind: "response",
      id: request.id,
      source: "other",
      ok: true,
      payload: {},
    })
    const rejected = expect(result).rejects.toThrow("结果尚未确认")
    await vi.advanceTimersByTimeAsync(20)
    await rejected
    source.close()
  })

  it("关闭通信时拒绝尚未完成的请求", async () => {
    const bus = testBus()
    const source = await createDetachedTabChannel(
      "main",
      bus.transport("main"),
      vi.fn()
    )
    const result = source.request("detached-tabs-a", "ready", {})
    source.close()
    await expect(result).rejects.toThrow("页签通信已关闭")
  })

  it("拒绝在事件中发送文件缓冲内容", async () => {
    const bus = testBus()
    const source = await createDetachedTabChannel(
      "main",
      bus.transport("main"),
      vi.fn()
    )
    const payload = { content: "未保存的内容" } as DetachedTabSignal
    await expect(
      source.request("detached-tabs-a", "prepare-transfer", payload)
    ).rejects.toThrow("消息格式无效")
    expect(bus.sent).toHaveLength(0)
    source.close()
  })

  it("只注册当前窗口的事件监听器", async () => {
    const channel = await openDetachedTabChannel("detached-tabs-a", vi.fn())
    expect(tauriEvents.listen).toHaveBeenCalledWith(
      "detached-tabs://exchange",
      expect.any(Function),
      { target: { kind: "WebviewWindow", label: "detached-tabs-a" } }
    )
    channel.close()
  })
})

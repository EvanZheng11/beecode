import { cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  DetachedTabCoordinator,
  resolveDetachedTabDrop,
  setDetachedBrowserBridgeReady,
} from "./detached-tab-coordinator"
import type { DetachedTabHandler } from "@/lib/detached-tab-channel"

const state = vi.hoisted(() => ({
  handler: undefined as DetachedTabHandler | undefined,
  label: "",
  remote: null as number | null,
  request: vi.fn(),
  call: vi.fn(),
  close: vi.fn(),
  inspect: vi.fn(),
}))

vi.mock("@/lib/detached-tab-channel", () => ({
  openDetachedTabChannel: async (
    label: string,
    handler: DetachedTabHandler
  ) => {
    state.label = label
    state.handler = handler
    return { request: state.request, close: state.close }
  },
}))
vi.mock("@/lib/detached-tab-hit-test", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/detached-tab-hit-test")>()),
  inspectDetachedTabDrop: state.inspect,
}))
vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => "main",
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => state.remote,
  getShellTransport: () => ({ call: state.call }),
  isDesktop: () => true,
}))

describe("DetachedTabCoordinator", () => {
  beforeEach(() => {
    state.handler = undefined
    state.label = ""
    state.remote = null
    state.request.mockReset()
    state.call.mockReset()
    state.close.mockReset()
    state.inspect.mockReset()
    setDetachedBrowserBridgeReady(false)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("目标窗口完成浏览器启动清扫后才允许检测落点", async () => {
    state.inspect.mockReturnValue(2)
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())
    expect(state.label).toBe("main")
    await expect(state.handler!("ready", {}, "main")).resolves.toEqual({
      accepted: false,
      remoteConnectionId: null,
    })
    await expect(
      state.handler!(
        "inspect-drop",
        { x: 10, y: 20, remoteConnectionId: null },
        "main"
      )
    ).rejects.toThrow("尚未准备好")

    setDetachedBrowserBridgeReady(true)
    await expect(
      state.handler!(
        "inspect-drop",
        { x: 10, y: 20, remoteConnectionId: null },
        "main"
      )
    ).resolves.toEqual({ accepted: true, index: 2, remoteConnectionId: null })
    await expect(
      state.handler!(
        "inspect-drop",
        { x: 10, y: 20, remoteConnectionId: 2 },
        "main"
      )
    ).resolves.toEqual({ accepted: false, remoteConnectionId: null })
  })

  it("只向原生命中的顶层窗口确认，未响应时不猜测", async () => {
    state.call.mockResolvedValue({
      kind: "window",
      label: "detached-tabs-a",
      x: 30,
      y: 40,
    })
    state.request.mockResolvedValue({ accepted: true, index: 1 })
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())

    await expect(resolveDetachedTabDrop()).resolves.toEqual({
      label: "detached-tabs-a",
      index: 1,
    })
    expect(state.call).toHaveBeenCalledWith("detached_tab_hit_test")
    expect(state.request).toHaveBeenCalledTimes(1)
    expect(state.request).toHaveBeenCalledWith(
      "detached-tabs-a",
      "inspect-drop",
      {
        x: 30,
        y: 40,
        remoteConnectionId: null,
      }
    )
    state.request.mockRejectedValue(new Error("窗口未响应"))
    await expect(resolveDetachedTabDrop()).rejects.toThrow("窗口未响应")
  })

  it("明确未命中才返回空目标，平台不支持时保留源页签", async () => {
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())
    state.call.mockResolvedValue({ kind: "outside" })
    await expect(resolveDetachedTabDrop()).resolves.toBeNull()
    state.call.mockResolvedValue({ kind: "unsupported" })
    await expect(resolveDetachedTabDrop()).rejects.toThrow("不能安全判断")
    expect(state.request).not.toHaveBeenCalled()
  })
})

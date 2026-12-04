import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  DetachedTabCoordinator,
  listDetachedTabMoveTargets,
  moveDetachedTab,
  resolveDetachedTabDrop,
  setDetachedBrowserBridgeReady,
} from "./detached-tab-coordinator"
import type { DetachedTabHandler } from "@/lib/detached-tab-channel"
import {
  notifyDetachedTabDragEnd,
  trackDetachedTabDrag,
} from "@/lib/detached-tab-gesture"
import type { subscribeNativeDetachedTabRelease } from "@/lib/detached-tab-native-drag"

const state = vi.hoisted(() => ({
  handler: undefined as DetachedTabHandler | undefined,
  label: "",
  currentLabel: "main",
  remote: null as number | null,
  tabs: [] as Array<{ id: string }>,
  getAllWindows: vi.fn(),
  request: vi.fn(),
  call: vi.fn(),
  close: vi.fn(),
  consumeNativeDrag: vi.fn(),
  nativeRelease: undefined as
    | Parameters<typeof subscribeNativeDetachedTabRelease>[0]
    | undefined,
  toast: vi.fn(),
  dismissToast: vi.fn(),
  nativeDrop: undefined as
    | ((drop: {
        sourceWindow: string
        gestureId: string
        index: number | null
      }) => void)
    | undefined,
  inspect: vi.fn(),
  actions: {
    prepareWorkspaceTabHandoff: vi.fn(),
    stageIncomingWorkspaceTab: vi.fn(),
    hydrateBrowserHandoff: vi.fn(),
    commitIncomingWorkspaceTab: vi.fn(),
    abortIncomingWorkspaceTab: vi.fn(),
    finishWorkspaceTabHandoff: vi.fn(),
    abortWorkspaceTabHandoff: vi.fn(),
    switchFileTab: vi.fn(),
  },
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
vi.mock("@/lib/detached-tab-native-drag", () => ({
  listenNativeDetachedTabDrops: (callback: typeof state.nativeDrop) => {
    state.nativeDrop = callback
    return () => {
      state.nativeDrop = undefined
    }
  },
  consumeNativeDetachedTabDrag: state.consumeNativeDrag,
  subscribeNativeDetachedTabRelease: (callback: typeof state.nativeRelease) => {
    state.nativeRelease = callback
    return () => {
      state.nativeRelease = undefined
    }
  },
}))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("sonner", () => ({
  toast: Object.assign(state.toast, { dismiss: state.dismissToast }),
}))
vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => state.currentLabel,
}))
vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: state.getAllWindows,
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => state.actions,
  useWorkspaceFileTabs: () => ({ fileTabs: state.tabs }),
}))
vi.mock("@/lib/transport", () => ({
  getActiveRemoteConnectionId: () => state.remote,
  getShellTransport: () => ({ call: state.call }),
  isDesktop: () => true,
}))

const transferId = "802f01f9-2fe6-48fd-be4c-4b856673e3e3"
const prepared = {
  transferId,
  tabId: "file:%2Fnotes.txt",
  epoch: 1,
  snapshot: {
    tab: { id: "file:%2Fnotes.txt", kind: "file", content: "未保存" },
    preview: false,
  },
  index: 0,
}

describe("DetachedTabCoordinator", () => {
  beforeEach(() => {
    state.handler = undefined
    state.label = ""
    state.currentLabel = "main"
    state.remote = null
    state.tabs = []
    state.getAllWindows.mockReset()
    for (const action of Object.values(state.actions)) action.mockReset()
    state.request.mockReset()
    state.consumeNativeDrag.mockReset()
    state.toast.mockReset().mockReturnValue("detach-confirmation")
    state.dismissToast.mockReset()
    state.call.mockReset()
    state.call.mockImplementation(async (command: string) => {
      if (command === "list_incoming_detached_tab_handoffs") return []
      throw new Error(command)
    })
    state.close.mockReset()
    state.inspect.mockReset()
    setDetachedBrowserBridgeReady(false)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
    vi.useRealTimers()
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

  it("只在有活动拖拽时处理 Escape", async () => {
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())
    const cancel = vi.fn()
    trackDetachedTabDrag(cancel)
    const duringDrag = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    })
    fireEvent(window, duringDrag)
    expect(duringDrag.defaultPrevented).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)

    const afterDrag = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    })
    fireEvent(window, afterDrag)
    expect(afterDrag.defaultPrevented).toBe(false)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("窗口菜单只列出可接收该页签的同连接窗口", async () => {
    state.currentLabel = "detached-tabs-source"
    state.getAllWindows.mockResolvedValue(
      [
        "detached-tabs-source",
        "detached-tabs-eligible",
        "detached-tabs-other-connection",
        "detached-tabs-hidden",
        "detached-tabs-collision",
        "main",
        "remote-workspace-4",
        "settings",
      ].map((label) => ({
        label,
        isVisible: async () => label !== "detached-tabs-hidden",
      }))
    )
    state.request.mockImplementation(async (label, operation) => {
      if (label === "detached-tabs-other-connection")
        return { accepted: true, remoteConnectionId: 4 }
      if (operation === "ready")
        return { accepted: true, remoteConnectionId: null }
      if (label === "detached-tabs-collision")
        return { accepted: false, remoteConnectionId: null }
      return { accepted: true, remoteConnectionId: null, caption: "文档" }
    })
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())

    await expect(listDetachedTabMoveTargets(prepared.tabId)).resolves.toEqual([
      { label: "main", caption: "文档" },
      { label: "detached-tabs-eligible", caption: "文档" },
    ])
    expect(
      state.request.mock.calls.map(([label, operation]) => [label, operation])
    ).not.toContainEqual([
      "detached-tabs-other-connection",
      "inspect-move-target",
    ])
  })

  it("已打开的目标窗口在菜单选择时失效则保留源页签", async () => {
    state.tabs = [prepared.snapshot.tab]
    state.request.mockResolvedValue({
      accepted: false,
      remoteConnectionId: null,
    })
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())

    await expect(
      moveDetachedTab(prepared.tabId, "detached-tabs-a")
    ).rejects.toThrow("目标页签窗口不可用")
    expect(state.actions.prepareWorkspaceTabHandoff).not.toHaveBeenCalled()
  })

  it.each([
    ["新窗口", null, "detached-tabs-new"],
    ["指定窗口", "detached-tabs-a", "detached-tabs-a"],
  ])(
    "从菜单移动到%s时使用原交接流程",
    async (_scenario, target, destination) => {
      state.tabs = [prepared.snapshot.tab]
      state.actions.prepareWorkspaceTabHandoff.mockReturnValue({
        ok: true,
        prepared,
      })
      state.request.mockResolvedValue({
        accepted: true,
        remoteConnectionId: null,
      })
      state.call.mockImplementation(async (command: string) => {
        switch (command) {
          case "list_incoming_detached_tab_handoffs":
            return []
          case "open_detached_tabs_window":
            return "detached-tabs-new"
          case "begin_detached_tab_handoff":
            return transferId
          case "status_detached_tab_handoff":
            return "published"
        }
        throw new Error(command)
      })
      render(<DetachedTabCoordinator />)
      await waitFor(() => expect(state.handler).toBeDefined())

      await moveDetachedTab(prepared.tabId, target)
      expect(state.call).toHaveBeenCalledWith(
        "begin_detached_tab_handoff",
        expect.objectContaining({
          targetWindow: destination,
          tabId: prepared.tabId,
          snapshot: expect.objectContaining({ prepared, index: undefined }),
        })
      )
      const opened = state.call.mock.calls.some(
        ([command]) => command === "open_detached_tabs_window"
      )
      expect(opened).toBe(target === null)
      expect(state.call).not.toHaveBeenCalledWith("detached_tab_hit_test")
    }
  )

  it("只向原生命中的顶层窗口确认，未响应时不猜测", async () => {
    state.call.mockResolvedValue({
      kind: "window",
      label: "detached-tabs-a",
      x: 30,
      y: 40,
    })
    state.request.mockResolvedValue({
      accepted: true,
      index: 1,
      remoteConnectionId: null,
    })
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

  it("原生放入信号必须匹配本窗口的拖拽和远程作用域", async () => {
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())
    await expect(
      state.handler!(
        "native-drop",
        { gestureId: "native-gesture", index: 0, remoteConnectionId: 9 },
        "remote-workspace-9"
      )
    ).resolves.toEqual({ accepted: false })
    expect(state.consumeNativeDrag).not.toHaveBeenCalled()

    state.consumeNativeDrag.mockReturnValue(null)
    await expect(
      state.handler!(
        "native-drop",
        { gestureId: "old-gesture", index: 0, remoteConnectionId: null },
        "detached-tabs-test"
      )
    ).resolves.toEqual({ accepted: false })
    expect(state.consumeNativeDrag).toHaveBeenCalledWith("old-gesture")
    expect(state.actions.prepareWorkspaceTabHandoff).not.toHaveBeenCalled()
  })

  it("应用内有明确栏外落点时创建独立窗，无须查询全局坐标", async () => {
    state.tabs = [prepared.snapshot.tab]
    state.consumeNativeDrag.mockReturnValue(prepared.tabId)
    state.actions.prepareWorkspaceTabHandoff.mockReturnValue({
      ok: true,
      prepared,
    })
    state.request.mockResolvedValue({
      accepted: true,
      remoteConnectionId: null,
    })
    state.call.mockImplementation(async (command: string) => {
      switch (command) {
        case "open_detached_tabs_window":
          return "detached-tabs-new"
        case "begin_detached_tab_handoff":
          return transferId
        case "status_detached_tab_handoff":
          return "canceled"
        case "list_incoming_detached_tab_handoffs":
          return []
      }
      throw new Error(command)
    })
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.nativeDrop).toBeDefined())
    state.nativeDrop?.({
      sourceWindow: "main",
      gestureId: "native-gesture",
      index: null,
    })
    await waitFor(() =>
      expect(state.call).toHaveBeenCalledWith("open_detached_tabs_window")
    )
    await waitFor(() =>
      expect(state.actions.abortWorkspaceTabHandoff).toHaveBeenCalled()
    )
    expect(state.call).not.toHaveBeenCalledWith("detached_tab_hit_test")
  })

  it("未确认落点时由用户确认后再请求新窗口", async () => {
    state.tabs = [prepared.snapshot.tab]
    state.request.mockResolvedValue({
      accepted: true,
      remoteConnectionId: null,
    })
    state.actions.prepareWorkspaceTabHandoff.mockReturnValue({
      ok: true,
      prepared,
    })
    state.call.mockImplementation(async (command: string) => {
      if (command === "list_incoming_detached_tab_handoffs") return []
      if (command === "open_detached_tabs_window") return "detached-tabs-new"
      if (command === "begin_detached_tab_handoff") return transferId
      if (command === "status_detached_tab_handoff") return "canceled"
      throw new Error(command)
    })
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.nativeRelease).toBeDefined())
    vi.useFakeTimers()
    const release = { gestureId: "native-gesture", tabId: prepared.tabId }
    state.nativeRelease?.(release)
    await vi.advanceTimersByTimeAsync(400)
    expect(state.call).not.toHaveBeenCalledWith("open_detached_tabs_window")
    expect(state.toast).toHaveBeenCalledWith(
      "tabDropUnconfirmed",
      expect.objectContaining({
        action: expect.objectContaining({ label: "detachTabInNewWindow" }),
      })
    )
    const { action } = state.toast.mock.calls[0][1]
    state.consumeNativeDrag.mockReturnValueOnce(prepared.tabId)
    action.onClick()
    await vi.advanceTimersByTimeAsync(0)
    expect(state.consumeNativeDrag).toHaveBeenCalledWith(
      release.gestureId,
      "confirmDetach"
    )
    expect(state.call).toHaveBeenCalledWith("open_detached_tabs_window")
    expect(state.call).not.toHaveBeenCalledWith("detached_tab_hit_test")
  })

  it("先冻结草稿再开窗口，创建失败会解冻", async () => {
    state.tabs = [prepared.snapshot.tab]
    state.consumeNativeDrag.mockReturnValue(prepared.tabId)
    state.actions.prepareWorkspaceTabHandoff.mockReturnValue({
      ok: true,
      prepared,
    })
    state.call.mockImplementation(async (command: string) => {
      if (command === "list_incoming_detached_tab_handoffs") return []
      if (command === "open_detached_tabs_window") {
        throw new Error("窗口创建失败")
      }
      throw new Error(command)
    })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.nativeDrop).toBeDefined())
    state.nativeDrop?.({
      sourceWindow: "main",
      gestureId: "native-gesture",
      index: null,
    })
    await waitFor(() =>
      expect(state.actions.abortWorkspaceTabHandoff).toHaveBeenCalledWith({
        windowId: "main",
        transferId,
      })
    )
    expect(state.actions.prepareWorkspaceTabHandoff).toHaveBeenCalledWith({
      windowId: "main",
      tabId: prepared.tabId,
    })
    const openCall = state.call.mock.calls.findIndex(
      ([command]) => command === "open_detached_tabs_window"
    )
    expect(
      state.actions.prepareWorkspaceTabHandoff.mock.invocationCallOrder[0]
    ).toBeLessThan(state.call.mock.invocationCallOrder[openCall])
    expect(
      state.call.mock.calls.some(
        ([command]) => command === "begin_detached_tab_handoff"
      )
    ).toBe(false)
  })

  it("收到迟到的落点回执时撤掉确认入口", async () => {
    state.tabs = [prepared.snapshot.tab]
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.nativeRelease).toBeDefined())
    vi.useFakeTimers()
    const release = { gestureId: "native-gesture", tabId: prepared.tabId }
    state.nativeRelease?.(release)
    state.nativeRelease?.(null)
    await vi.advanceTimersByTimeAsync(400)
    expect(state.toast).not.toHaveBeenCalled()

    state.nativeRelease?.(release)
    await vi.advanceTimersByTimeAsync(400)
    state.nativeRelease?.(null)
    expect(state.dismissToast).toHaveBeenCalledWith("detach-confirmation")
    expect(state.call).not.toHaveBeenCalledWith("open_detached_tabs_window")
  })

  it("目标暂存快照，等源退役后才展示并确认发布", async () => {
    state.currentLabel = "detached-tabs-a"
    state.actions.stageIncomingWorkspaceTab.mockReturnValue({
      ok: true,
      stagingToken: "staged",
    })
    let phase = "offered"
    let finishReactCommit!: () => void
    state.actions.commitIncomingWorkspaceTab.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        finishReactCommit = resolve
      })
      return { ok: true, tabId: prepared.tabId }
    })
    const publish = vi.fn()
    state.call.mockImplementation(async (command: string) => {
      switch (command) {
        case "list_incoming_detached_tab_handoffs":
          return []
        case "status_detached_tab_handoff":
          return phase
        case "claim_detached_tab_handoff":
          return {
            prepared,
            index: 2,
            sourceWindowId: "main",
            requiresLiveBrowser: false,
          }
        case "ack_detached_tab_handoff":
          return (phase = "accepted")
        case "finalize_detached_tab_handoff":
          return (phase = "finished")
        case "publish_detached_tab_handoff":
          publish()
          return (phase = "published")
      }
      throw new Error(command)
    })
    render(<DetachedTabCoordinator />)
    await waitFor(() => expect(state.handler).toBeDefined())
    await state.handler!("prepare-transfer", { transferId }, "main")
    expect(state.actions.stageIncomingWorkspaceTab).toHaveBeenCalledWith({
      prepared,
      index: 2,
      sourceWindowId: "main",
      windowId: "detached-tabs-a",
    })
    expect(state.actions.commitIncomingWorkspaceTab).not.toHaveBeenCalled()

    phase = "finalizing"
    await state.handler!("accept-transfer", { transferId }, "main")
    expect(phase).toBe("finished")
    expect(state.actions.commitIncomingWorkspaceTab).not.toHaveBeenCalled()

    phase = "retired"
    const published = state.handler!("finish-transfer", { transferId }, "main")
    await waitFor(() => expect(finishReactCommit).toBeTypeOf("function"))
    expect(publish).not.toHaveBeenCalled()
    finishReactCommit()
    await published
    expect(publish).toHaveBeenCalledTimes(1)
    expect(state.actions.switchFileTab).toHaveBeenCalledWith(prepared.tabId)
  })

  it("目标重载时等启动清扫结束再发布移入的浏览器页签", async () => {
    const tab = { id: "browser:live", kind: "browser" }
    const live = { tabId: "live", ownerWindow: "main" }
    state.actions.stageIncomingWorkspaceTab.mockReturnValue({
      ok: true,
      stagingToken: "staged",
    })
    state.actions.hydrateBrowserHandoff.mockReturnValue({ ok: true })
    state.actions.commitIncomingWorkspaceTab.mockReturnValue({
      ok: true,
      tabId: tab.id,
    })
    state.call.mockImplementation(async (command: string) => {
      switch (command) {
        case "list_incoming_detached_tab_handoffs":
          return [transferId]
        case "status_detached_tab_handoff":
          return "retired"
        case "claim_detached_tab_handoff":
          return {
            prepared: { ...prepared, tabId: tab.id, snapshot: { tab } },
            sourceWindowId: "detached-tabs-source",
            requiresLiveBrowser: true,
          }
        case "browser_list_tabs":
          return [live]
        case "publish_detached_tab_handoff":
          return "published"
      }
      throw new Error(command)
    })
    render(<DetachedTabCoordinator />)
    await waitFor(() =>
      expect(state.actions.stageIncomingWorkspaceTab).toHaveBeenCalled()
    )
    expect(state.call).not.toHaveBeenCalledWith("browser_list_tabs")
    expect(state.actions.commitIncomingWorkspaceTab).not.toHaveBeenCalled()

    setDetachedBrowserBridgeReady(true)
    await waitFor(() =>
      expect(state.call).toHaveBeenCalledWith("publish_detached_tab_handoff", {
        transferId,
      })
    )
    expect(state.actions.hydrateBrowserHandoff).toHaveBeenCalledWith({
      stagingToken: "staged",
      state: live,
    })
  })

  it("回复丢失时仍等到目标发布，再关闭源独立空窗", async () => {
    state.currentLabel = "detached-tabs-source"
    state.tabs = [prepared.snapshot.tab]
    state.actions.prepareWorkspaceTabHandoff.mockReturnValue({
      ok: true,
      prepared,
    })
    let phase = "offered"
    let finishReactRemoval!: () => void
    state.actions.finishWorkspaceTabHandoff.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        finishReactRemoval = resolve
      })
      return { ok: true, tabId: prepared.tabId }
    })
    const retired = vi.fn()
    const closeWindow = vi.fn()
    state.call.mockImplementation(async (command: string) => {
      switch (command) {
        case "list_incoming_detached_tab_handoffs":
          return []
        case "detached_tab_hit_test":
          return { kind: "window", label: "detached-tabs-a", x: 5, y: 5 }
        case "begin_detached_tab_handoff":
          return transferId
        case "status_detached_tab_handoff":
          return phase
        case "finish_detached_tab_handoff":
          return (phase = "finalizing")
        case "retire_detached_tab_handoff":
          retired()
          return (phase = "retired")
        case "close_detached_tabs_window":
          closeWindow(phase)
          return undefined
      }
      throw new Error(command)
    })
    state.request.mockImplementation(
      async (_target: string, operation: string) => {
        if (operation === "inspect-drop") {
          return { accepted: true, index: 0, remoteConnectionId: null }
        }
        if (operation === "prepare-transfer") phase = "accepted"
        if (operation === "accept-transfer") phase = "finished"
        if (operation === "finish-transfer") phase = "published"
        throw new Error("窗口回复丢失")
      }
    )
    const { rerender } = render(<DetachedTabCoordinator />)
    await waitFor(() =>
      expect(state.call).toHaveBeenCalledWith(
        "list_incoming_detached_tab_handoffs"
      )
    )
    notifyDetachedTabDragEnd(prepared.tabId)
    await waitFor(() => expect(finishReactRemoval).toBeTypeOf("function"))
    expect(retired).not.toHaveBeenCalled()
    expect(closeWindow).not.toHaveBeenCalled()
    state.tabs = []
    rerender(<DetachedTabCoordinator />)
    finishReactRemoval()
    await waitFor(() => expect(closeWindow).toHaveBeenCalledWith("published"))
    expect(retired).toHaveBeenCalledTimes(1)
    expect(state.actions.abortWorkspaceTabHandoff).not.toHaveBeenCalled()
    expect(state.request.mock.calls.slice(1).map((call) => call[2])).toEqual([
      { transferId },
      { transferId },
      { transferId },
    ])
  })
})

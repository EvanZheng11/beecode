import { render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { DetachedTabsWindow } from "./detached-tabs-window"

const closeState = vi.hoisted(() => ({
  handler: undefined as
    | ((event: { preventDefault: () => void }) => void)
    | undefined,
  tabs: [] as Array<{ kind: string; isDirty?: boolean }>,
  close: vi.fn().mockResolvedValue(undefined),
  unlisten: vi.fn(),
}))

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (handler: typeof closeState.handler) => {
      closeState.handler = handler
      return closeState.unlisten
    },
  }),
}))
vi.mock("@/lib/detached-tab-handoff", () => ({
  closeDetachedTabsWindow: closeState.close,
}))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceFileTabs: () => ({ fileTabs: closeState.tabs }),
}))
vi.mock("@/components/files/file-workspace-header", () => ({
  FileWorkspaceHeader: () => <div>文件预览工具栏</div>,
}))
vi.mock("@/components/files/file-workspace-panel", () => ({
  FileWorkspacePanel: ({ standalone }: { standalone?: boolean }) => (
    <div data-standalone={standalone}>文件或浏览器内容</div>
  ),
}))
vi.mock("@/components/files/file-workspace-tab-bar", () => ({
  FileWorkspaceTabBar: ({ standalone }: { standalone?: boolean }) => (
    <div data-standalone={standalone}>页签栏</div>
  ),
}))
vi.mock("@/components/layout/window-controls", () => ({
  WindowControls: () => <div>窗口控制</div>,
}))
vi.mock("@/components/ui/app-toaster", () => ({
  AppToaster: () => null,
}))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({ isMac: false }),
}))
vi.mock("@/lib/platform", () => ({ isDesktop: () => true }))

describe("DetachedTabsWindow", () => {
  beforeEach(() => {
    closeState.handler = undefined
    closeState.tabs = []
    closeState.close.mockClear()
    closeState.unlisten.mockClear()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("只呈现页签、文件或浏览器区域和窗口控制", () => {
    const { container } = render(<DetachedTabsWindow />)

    expect(screen.getByText("页签栏")).toHaveAttribute(
      "data-standalone",
      "true"
    )
    expect(screen.getByText("文件预览工具栏")).toBeInTheDocument()
    expect(screen.getByText("文件或浏览器内容")).toHaveAttribute(
      "data-standalone",
      "true"
    )
    expect(screen.getByText("窗口控制")).toBeInTheDocument()
    expect(
      container.querySelector('[data-workspace-pane="files"]')
    ).not.toBeNull()
    expect(
      container.querySelector('[data-workspace-pane="conversation"]')
    ).toBeNull()
    expect(container.querySelector("[data-tauri-drag-region]")).not.toBeNull()
  })

  it("关闭窗口时保留尚未保存的文件，确认后才关闭", async () => {
    closeState.tabs = [{ kind: "file", isDirty: true }]
    const confirm = vi
      .spyOn(window, "confirm")
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true)
    render(<DetachedTabsWindow />)
    await waitFor(() => expect(closeState.handler).toBeDefined())

    const preventDefault = vi.fn()
    closeState.handler?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(closeState.close).not.toHaveBeenCalled()

    closeState.handler?.({ preventDefault })
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(closeState.close).toHaveBeenCalledTimes(1)
  })

  it("没有未保存文件时直接请本机关闭独立窗口", async () => {
    closeState.tabs = [{ kind: "browser" }, { kind: "file", isDirty: false }]
    render(<DetachedTabsWindow />)
    await waitFor(() => expect(closeState.handler).toBeDefined())

    const preventDefault = vi.fn()
    closeState.handler?.({ preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(closeState.close).toHaveBeenCalledTimes(1)
  })
})

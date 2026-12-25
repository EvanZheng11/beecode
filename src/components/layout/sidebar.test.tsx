import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useEffect, type Ref } from "react"

import { Sidebar } from "./sidebar"
// Type-only (erased at runtime, so it does not defeat the mock below): pins the
// stub's imperative handle to the real component's contract.
import type { SidebarConversationListHandle } from "@/components/conversations/sidebar-conversation-list"
import {
  HarnessViewProvider,
  useHarnessView,
} from "@/contexts/harness-view-context"
import enMessages from "@/i18n/messages/en.json"
import {
  resetFolderTabsStore,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"
import { usePersonalAgentUi } from "@/stores/personal-agent-ui-store"

// Stable spies + mutable active-folder, referenced from the hoisted mock
// factories below (vi.mock is hoisted above imports).
const spies = vi.hoisted(() => ({
  openNewConversationTab: vi.fn(),
  openChatModeTab: vi.fn(),
  setRoute: vi.fn(),
  openConversations: vi.fn(),
  // The list's imperative handle, driven by the list tools.
  scrollToActive: vi.fn(),
  expandAll: vi.fn(),
  collapseAll: vi.fn(),
  // 45px 图标栏里的远端/浏览器动作，测试只验证它们接到既有入口。
  openRemote: vi.fn(),
  refreshRemote: vi.fn(() => Promise.resolve()),
  openBrowserTab: vi.fn(() => "browser:new"),
  // Latest props the (stubbed) conversation list was rendered with, so tests can
  // assert what the sidebar threads down (e.g. showWorktrees / showCompleted).
  listProps: null as {
    showWorktrees?: boolean
    showCompleted?: boolean
    showArchived?: boolean
    showRecent?: boolean
    sectionOrder?: readonly string[]
  } | null,
}))
const mockState = vi.hoisted(() => ({
  activeFolder: { id: 7, path: "/x" } as { id: number; path: string } | null,
  remoteDesktop: true,
  browserAvailable: true,
  remoteConnections: [
    { id: 11, name: "prod-box", base_url: "https://prod.example" },
  ],
  // 图标栏的当前路由：Harness 行据此点亮 aria-current。
  routeId: "conversations",
  personalAgentNeedsOwner: false as boolean,
  personalAgentUnseen: 0 as number,
  roster: null as unknown[] | null,
  // The narrow layout, where the sidebar is a Drawer.
  isMobile: false,
}))

// The conversation list is irrelevant here — stub it so the test exercises only
// the sidebar's header + fixed nav region + list tools. The stub still fulfils
// the imperative handle (React 19 hands `ref` to a function component as a
// plain prop, which is how the real component takes it), so the tool buttons
// that drive the list are asserted against real calls instead of clicking into
// a null ref.
vi.mock("@/components/conversations/sidebar-conversation-list", async () => {
  const { useImperativeHandle } = await import("react")
  return {
    SidebarConversationList: ({
      ref,
      ...props
    }: {
      ref?: Ref<SidebarConversationListHandle>
      showWorktrees?: boolean
      showCompleted?: boolean
      showArchived?: boolean
      showRecent?: boolean
      sectionOrder?: readonly string[]
    }) => {
      spies.listProps = props
      useImperativeHandle(ref, () => ({
        scrollToActive: spies.scrollToActive,
        expandAll: spies.expandAll,
        collapseAll: spies.collapseAll,
      }))
      return null
    },
  }
})
vi.mock("@/contexts/sidebar-context", () => ({
  useSidebarContext: () => ({ isOpen: true, toggle: vi.fn() }),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: mockState.activeFolder }),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({
    openNewConversationTab: spies.openNewConversationTab,
    openChatModeTab: spies.openChatModeTab,
  }),
}))
vi.mock("@/contexts/automations-view-context", () => ({
  useAutomationsView: () => ({
    automations: [],
    unseenFailures: 0,
    refetch: async () => {},
  }),
}))
vi.mock("@/contexts/tasks-view-context", () => ({
  useTasksView: () => ({
    tasks: [],
    attentionCount: 0,
    refetch: async () => {},
  }),
}))
vi.mock("@/contexts/personal-agent-context", () => ({
  // The sidebar is about the primary, whichever assistant the page shows.
  usePrimaryAgent: () => ({
    needsOwner: mockState.personalAgentNeedsOwner,
    snapshot: {
      agent: null,
      status: { unseen: mockState.personalAgentUnseen },
    },
  }),
}))
vi.mock("@/stores/personal-agent-roster-store", () => ({
  useRoster: () => mockState.roster,
}))
vi.mock("@/contexts/workbench-route-context", () => ({
  useWorkbenchRoute: () => ({
    routeId: mockState.routeId,
    isConversations: mockState.routeId === "conversations",
    setRoute: spies.setRoute,
    openConversations: spies.openConversations,
  }),
}))
vi.mock("@/contexts/workspace-context", () => ({
  useOptionalWorkspaceActions: () => ({
    openBrowserTab: spies.openBrowserTab,
  }),
}))
vi.mock("@/hooks/use-remote-workspace-connections", () => ({
  useRemoteWorkspaceConnections: () => ({
    desktop: mockState.remoteDesktop,
    connections: mockState.remoteConnections,
    refresh: spies.refreshRemote,
    open: spies.openRemote,
  }),
}))
vi.mock("@/lib/browser/use-browser-capabilities", () => ({
  useBrowserCapabilities: () => ({
    available: mockState.browserAvailable,
  }),
}))
vi.mock("./remote-workspace-manage-dialog", () => ({
  RemoteWorkspaceManageDialog: ({ open }: { open: boolean }) =>
    open ? <div>REMOTE-MANAGE-DIALOG</div> : null,
}))
vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => false }))
vi.mock("@/hooks/use-shortcut-settings", () => ({
  useShortcutSettings: () => ({
    shortcuts: { toggle_search: "mod+k", new_conversation: "mod+t" },
  }),
}))
vi.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mockState.isMobile,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

/**
 * The sidebar reads the Harness update count from its context; seed it through
 * the provider's own setter so the row sees it exactly as it would in the app.
 */
function HarnessUpdates({ count }: { count: number }) {
  const { setUpdatesCount } = useHarnessView()
  useEffect(() => {
    setUpdatesCount(count)
  }, [count, setUpdatesCount])
  return null
}

function renderSidebar({ harnessUpdates = 0 } = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <HarnessViewProvider>
        <HarnessUpdates count={harnessUpdates} />
        <Sidebar />
      </HarnessViewProvider>
    </NextIntlClientProvider>
  )
}

/**
 * Walk into one of the view-options menu's two visibility inventories, which
 * live behind submenus. Clicking a sub-trigger opens it synchronously; opening
 * it by HOVER runs on a 100ms Radix timer and is asserted separately below.
 *
 * This — and every click on a row inside the submenu — deliberately uses the
 * module-level `userEvent` instead of a `setup()` instance, matching the
 * quick-actions submenu tests. A shared instance remembers where the pointer
 * was, so the next click drags it off the sub-trigger first; Radix answers a
 * trigger-leave with its grace-area check, which needs real element geometry,
 * and jsdom reports every rect as 0×0. The check fails, the root menu takes
 * focus back, and the submenu closes out from under the click. A fresh
 * instance has no previous position, so nothing ever leaves the trigger.
 */
async function openViewOptionsGroup(
  group: "Conversation list" | "Navigation items"
) {
  await userEvent.click(screen.getByRole("button", { name: "View options" }))
  await userEvent.click(screen.getByRole("menuitem", { name: group }))
}

describe("Sidebar — fixed nav region", () => {
  beforeEach(() => {
    spies.openNewConversationTab.mockClear()
    spies.openChatModeTab.mockClear()
    spies.setRoute.mockClear()
    spies.openConversations.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
    mockState.personalAgentNeedsOwner = false
    mockState.personalAgentUnseen = 0
    mockState.roster = null
    usePersonalAgentUi.setState({ watching: false, viewBot: null })
  })

  it("Automations navigates to the automations route", () => {
    const { getByRole } = renderSidebar()
    // 纯图标按钮：名字只在 aria-label / title 上，没有文本节点。
    fireEvent.click(getByRole("button", { name: "Automations" }))
    expect(spies.setRoute).toHaveBeenCalledWith("automations")
  })

  it("has no Personal agent row — the assistants are a section of the list", () => {
    renderSidebar()
    expect(screen.queryByRole("button", { name: "Personal agent" })).toBeNull()
  })

  it("New chat returns to the conversation workspace", () => {
    const { getByText } = renderSidebar()
    fireEvent.click(getByText("New chat"))
    expect(spies.openConversations).toHaveBeenCalled()
  })

  it("New chat opens a conversation tab in the active folder", () => {
    const { getByText } = renderSidebar()
    fireEvent.click(getByText("New chat"))
    expect(spies.openNewConversationTab).toHaveBeenCalledWith(7, "/x")
  })

  it("renders the New chat shortcut hint", () => {
    const { getByText } = renderSidebar()
    // isMac=false → "mod" formats as "Ctrl". The badge is opacity-0 until the
    // row is hovered/focused but stays in the DOM, so getByText resolves it.
    expect(getByText("Ctrl+T")).toBeTruthy()
  })

  it("no longer carries a Search row — it moved to the window chrome", () => {
    const { queryByText } = renderSidebar()
    // The sidebar unmounts when collapsed, which left ⌘K as the only path to
    // search; the button now lives in LeftEdgeChrome / FolderTitleBar instead.
    expect(queryByText("Search")).toBeNull()
    expect(queryByText("Ctrl+K")).toBeNull()
  })

  it("falls back to chat mode (never disabled) when no folder is active", () => {
    mockState.activeFolder = null
    const { getByText } = renderSidebar()
    const btn = getByText("New chat").closest("button") as HTMLButtonElement
    // Defense-in-depth: the button stays clickable so a workspace that recovered
    // to no active folder is never a dead end — it opens folderless chat mode.
    expect(btn.disabled).toBe(false)
    fireEvent.click(btn)
    expect(spies.openChatModeTab).toHaveBeenCalled()
    expect(spies.openNewConversationTab).not.toHaveBeenCalled()
  })
})

describe("Sidebar — View options grouping", () => {
  beforeEach(() => {
    localStorage.clear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("keeps both visibility inventories out of the root menu", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // Six checkboxes inline turned the root into a wall; they now sit one hop
    // in, behind their group. Sort by / Section order stay inline — the
    // control on the right is the proof this is about the two inventories and
    // not the menu failing to render.
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Show worktree branches" })
    ).toBeNull()
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeNull()
    expect(
      screen.getByRole("menuitemradio", { name: "Created time" })
    ).toBeTruthy()

    expect(
      screen.getByRole("menuitem", { name: "Conversation list" })
    ).toBeTruthy()
    expect(
      screen.getByRole("menuitem", { name: "Navigation items" })
    ).toBeTruthy()
    await user.keyboard("{Escape}")
  })

  it("opens a group on hover alone, with no click", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // Load-bearing: without this the assertion below would also pass on a menu
    // that never nested the toggles in the first place.
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeNull()

    // Pointing at the row is the whole interaction — Radix opens the submenu on
    // a short pointer-move timer, so this resolves without a second click.
    await user.hover(screen.getByRole("menuitem", { name: "Navigation items" }))

    expect(
      await screen.findByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeTruthy()
    // Escape inside a submenu closes the whole stack, root included.
    await user.keyboard("{Escape}")
  })
})

describe("Sidebar — Show worktree branches toggle", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("defaults Show worktree branches on and threads it to the conversation list", () => {
    renderSidebar()
    expect(spies.listProps?.showWorktrees).toBe(true)
  })

  it("respects an explicitly-stored 'false' from localStorage", () => {
    localStorage.setItem("workspace:sidebar-show-worktrees", "false")
    renderSidebar()
    // Hydration runs in a mount effect (flushed by render's act): a user who
    // unchecked it keeps it off despite the default-on.
    expect(spies.listProps?.showWorktrees).toBe(false)
  })

  it("toggling the view-options item off persists the choice and threads it down", async () => {
    renderSidebar()
    // Default on with a cleared store.
    expect(spies.listProps?.showWorktrees).toBe(true)

    await openViewOptionsGroup("Conversation list")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Show worktree branches" })
    )

    expect(localStorage.getItem("workspace:sidebar-show-worktrees")).toBe(
      "false"
    )
    expect(spies.listProps?.showWorktrees).toBe(false)
  })
})

describe("Sidebar — Show completed default", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("defaults Show completed off and threads it to the conversation list", () => {
    renderSidebar()
    expect(spies.listProps?.showCompleted).toBe(false)
  })

  it("respects an explicitly-stored 'true' from localStorage", () => {
    localStorage.setItem("workspace:sidebar-show-completed", "true")
    renderSidebar()
    expect(spies.listProps?.showCompleted).toBe(true)
  })
})

describe("Sidebar — 归档会话显示开关", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
  })

  it("默认隐藏归档会话", () => {
    renderSidebar()
    expect(spies.listProps?.showArchived).toBe(false)
  })

  it("挂载时恢复已保存的归档显示偏好", () => {
    localStorage.setItem("workspace:sidebar-show-archived", "true")
    renderSidebar()
    expect(spies.listProps?.showArchived).toBe(true)
  })

  it("通过菜单显示归档会话，保存偏好且不关闭菜单", async () => {
    const { unmount } = renderSidebar()
    await openViewOptionsGroup("Conversation list")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", {
        name: "Show archived conversations",
      })
    )
    expect(spies.listProps?.showArchived).toBe(true)
    expect(localStorage.getItem("workspace:sidebar-show-archived")).toBe("true")
    expect(
      screen.getByRole("menuitemcheckbox", {
        name: "Show archived conversations",
      })
    ).toHaveAttribute("aria-checked", "true")
    unmount()
    renderSidebar()
    expect(spies.listProps?.showArchived).toBe(true)
  })
})

describe("Sidebar — Show Recent group toggle", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("defaults Show Recent on and threads it to the conversation list", () => {
    renderSidebar()
    expect(spies.listProps?.showRecent).toBe(true)
  })

  it("respects an explicitly-stored 'false' from localStorage", () => {
    localStorage.setItem("workspace:sidebar-show-recent", "false")
    renderSidebar()
    expect(spies.listProps?.showRecent).toBe(false)
  })

  it("toggling the view-options item off persists the choice and keeps the menu open", async () => {
    renderSidebar()

    await openViewOptionsGroup("Conversation list")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Show Recent group" })
    )

    expect(localStorage.getItem("workspace:sidebar-show-recent")).toBe("false")
    expect(spies.listProps?.showRecent).toBe(false)
    // The view-options menu is a settings panel: flipping one option must not
    // dismiss it — nor the submenu it lives in — or changing two costs two
    // trips back through the trigger.
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Show Recent group" })
    ).toBeTruthy()
  })
})

describe("Sidebar — Tabs follow folder", () => {
  beforeEach(() => {
    localStorage.clear()
    resetFolderTabsStore()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("is a root row of View options that switches the mode both ways and keeps the menu open", async () => {
    renderSidebar()
    await userEvent.click(screen.getByRole("button", { name: "View options" }))
    const row = () =>
      screen.getByRole("menuitemcheckbox", { name: "Tabs follow folder" })
    expect(row()).toHaveAttribute("aria-checked", "false")
    // A root row, not one more checkbox behind a submenu.
    expect(
      screen.queryByRole("menuitemcheckbox", { name: "Show Recent group" })
    ).toBeNull()

    await userEvent.click(row())
    expect(useFolderTabsStore.getState().enabled).toBe(true)
    expect(localStorage.getItem("workspace:tabs-follow-folder:local")).toBe(
      "true"
    )
    expect(row()).toHaveAttribute("aria-checked", "true")

    await userEvent.click(row())
    expect(useFolderTabsStore.getState().enabled).toBe(false)
    expect(localStorage.getItem("workspace:tabs-follow-folder:local")).toBe(
      "false"
    )
    expect(row()).toHaveAttribute("aria-checked", "false")
  })

  it("reflects a mode switched on elsewhere", async () => {
    act(() => {
      useFolderTabsStore.getState().setEnabled(true)
    })
    renderSidebar()
    await userEvent.click(screen.getByRole("button", { name: "View options" }))
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Tabs follow folder" })
    ).toHaveAttribute("aria-checked", "true")
  })
})

describe("Sidebar — Navigation item visibility", () => {
  beforeEach(() => {
    localStorage.clear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  // The nav rows are `button`s; the menu's toggles are `menuitemcheckbox`es, so
  // the two never collide even while the menu is open.
  const navRow = (name: string | RegExp) =>
    screen.queryByRole("button", { name })
  const FORGE_ROW = "Repository panel"

  it("shows every route row by default", () => {
    renderSidebar()
    expect(navRow("Automations")).toBeTruthy()
    expect(navRow("To-dos")).toBeTruthy()
    expect(navRow(FORGE_ROW)).toBeTruthy()
  })

  it("hides a row when its menu toggle is switched off, and persists it", async () => {
    renderSidebar()

    await openViewOptionsGroup("Navigation items")
    await userEvent.click(
      screen.getByRole("menuitemcheckbox", { name: "Automations" })
    )
    // Like every other option here, flipping one must not dismiss the menu —
    // and the submenu it lives in has to survive too.
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Automations" })
    ).toBeTruthy()
    // Close it before looking at the rows: an open Radix menu is modal and
    // aria-hides the sidebar behind it, which would make "the row is gone" true
    // for the wrong reason. Escape inside a submenu closes the whole stack.
    await userEvent.keyboard("{Escape}")

    expect(navRow("Automations")).toBeNull()
    // Control: the other rows are still there, so the assertion above is about
    // this one row rather than a hidden subtree.
    expect(navRow("To-dos")).toBeTruthy()
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-nav-items") ?? "{}")
    ).toEqual({ automations: false })
  })

  it("respects an explicitly-stored hidden row from localStorage", () => {
    localStorage.setItem(
      "workspace:sidebar-nav-items",
      JSON.stringify({ forge: false })
    )
    renderSidebar()
    expect(navRow(FORGE_ROW)).toBeNull()
    expect(navRow("Automations")).toBeTruthy()
  })

  it("ignores a stored entry for a route that no longer exists", () => {
    localStorage.setItem(
      "workspace:sidebar-nav-items",
      JSON.stringify({ retired: false, tasks: false })
    )
    renderSidebar()
    expect(navRow("To-dos")).toBeNull()
    expect(navRow("Automations")).toBeTruthy()
  })
})

describe("Sidebar — Harness row", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.setRoute.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
    mockState.routeId = "conversations"
  })

  // 图标栏的入口只有图标：名字来自 aria-label，title 补上页面内容提示。
  const harnessRow = () =>
    screen.getByRole("button", { name: /^Harness Engineering/ })

  it("opens the Harness route", () => {
    renderSidebar()
    fireEvent.click(harnessRow())
    expect(spies.setRoute).toHaveBeenCalledWith("harness")
  })

  it("is marked current only while its route is on screen", () => {
    const { unmount } = renderSidebar()
    expect(harnessRow()).not.toHaveAttribute("aria-current")
    unmount()

    mockState.routeId = "harness"
    renderSidebar()
    expect(harnessRow()).toHaveAttribute("aria-current", "page")
    // Control: marking follows the route, not the row that was added last.
    expect(
      screen.getByRole("button", { name: "Infinite Canvas" })
    ).not.toHaveAttribute("aria-current")
  })

  it("names what the page holds in its tooltip and label", () => {
    renderSidebar()
    expect(harnessRow()).toHaveAttribute(
      "title",
      "Harness Engineering · Skills · MCP"
    )
    expect(harnessRow()).toHaveAttribute(
      "aria-label",
      "Harness Engineering Skills · MCP"
    )
  })

  it("carries no badge while nothing has an update", () => {
    renderSidebar()
    expect(harnessRow().textContent).toBe("")
  })

  it("counts the available updates in a corner badge", () => {
    renderSidebar({ harnessUpdates: 3 })
    expect(within(harnessRow()).getByText("3")).toBeTruthy()
  })
})

describe("Sidebar — 45px 图标栏的远端与浏览器入口", () => {
  beforeEach(() => {
    mockState.remoteDesktop = true
    mockState.browserAvailable = true
    spies.openRemote.mockClear()
    spies.refreshRemote.mockClear()
    spies.openBrowserTab.mockClear()
    spies.openConversations.mockClear()
  })

  afterEach(() => {
    mockState.remoteDesktop = true
    mockState.browserAvailable = true
  })

  it("打开远端连接列表，选择已有连接或进入管理", async () => {
    const user = userEvent.setup()
    renderSidebar()

    await user.click(
      screen.getByRole("button", { name: "Open remote workspace" })
    )
    // 打开菜单时才拉取，沿用 shared hook 的行为。
    expect(spies.refreshRemote).toHaveBeenCalledTimes(1)
    await user.click(await screen.findByRole("menuitem", { name: /prod-box/ }))
    expect(spies.openRemote).toHaveBeenCalledWith(11)

    await user.click(
      screen.getByRole("button", { name: "Open remote workspace" })
    )
    await user.click(
      await screen.findByRole("menuitem", {
        name: "Manage remote workspace",
      })
    )
    expect(screen.getByText("REMOTE-MANAGE-DIALOG")).toBeInTheDocument()
  })

  it("打开浏览器前先回到会话工作区，保证文件列宿主存在", async () => {
    const user = userEvent.setup()
    renderSidebar()

    await user.click(screen.getByRole("button", { name: "Open browser" }))
    expect(spies.openConversations).toHaveBeenCalledTimes(1)
    expect(spies.openBrowserTab).toHaveBeenCalledWith("about:blank")
    expect(spies.openConversations.mock.invocationCallOrder[0]).toBeLessThan(
      spies.openBrowserTab.mock.invocationCallOrder[0]
    )
  })

  it("浏览器能力不足时只隐藏浏览器入口，浏览器按钮不会变成死按钮", () => {
    mockState.browserAvailable = false
    renderSidebar()
    expect(
      screen.queryByRole("button", { name: "Open browser" })
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: "Open remote workspace" })
    ).toBeInTheDocument()
  })

  it("非桌面环境隐藏远端和浏览器入口", () => {
    mockState.remoteDesktop = false
    renderSidebar()
    expect(
      screen.queryByRole("button", { name: "Open remote workspace" })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: "Open browser" })
    ).not.toBeInTheDocument()
  })
})

describe("Sidebar — Expand / collapse all groups", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.collapseAll.mockClear()
    spies.expandAll.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  it("is an icon-only list tool, no longer a menu row", async () => {
    const user = userEvent.setup()
    renderSidebar()

    // Icon-only, so the accessible name comes from aria-label and names the
    // action the click performs.
    const toggle = screen.getByRole("button", { name: "Collapse All Groups" })
    expect(toggle.textContent).toBe("")

    await user.click(screen.getByRole("button", { name: "View options" }))
    expect(
      screen.queryByRole("menuitem", { name: "Collapse All Groups" })
    ).toBeNull()
    await user.keyboard("{Escape}")
  })

  it("drives the list in one click, and flips direction", async () => {
    const user = userEvent.setup()
    renderSidebar()

    // One click — it used to cost a trip through the menu.
    await user.click(
      screen.getByRole("button", { name: "Collapse All Groups" })
    )
    expect(spies.collapseAll).toHaveBeenCalledTimes(1)
    expect(spies.expandAll).not.toHaveBeenCalled()

    // The button now offers the opposite action, and performs it.
    await user.click(screen.getByRole("button", { name: "Expand All Groups" }))
    expect(spies.expandAll).toHaveBeenCalledTimes(1)
    expect(
      screen.getByRole("button", { name: "Collapse All Groups" })
    ).toBeTruthy()
  })
})

describe("Sidebar — List tools placement", () => {
  const TOOL_NAMES = [
    "Locate Active Conversation",
    "Collapse All Groups",
    "View options",
  ]
  // The aside's first child: the h-10 header row.
  const headerOf = (container: HTMLElement) =>
    container.querySelector("aside")!.firstElementChild as HTMLElement

  beforeEach(() => {
    localStorage.clear()
    spies.scrollToActive.mockClear()
    mockState.activeFolder = { id: 7, path: "/x" }
    mockState.isMobile = false
  })
  afterEach(() => {
    mockState.isMobile = false
  })

  it("sits in the header on desktop, after the window-chrome reserve", () => {
    const { container } = renderSidebar()
    const header = headerOf(container)
    for (const name of TOOL_NAMES) {
      expect(within(header).getByRole("button", { name })).toBeTruthy()
    }
  })

  it("sits in a tab seated on the island on desktop, always shown", () => {
    const { container } = renderSidebar()
    const tools = container.querySelector("[data-sidebar-list-tools]")!
    expect(tools.className).not.toContain("opacity-0")
    // A tab, like the conversation tabs beside it, on the canvas strip that
    // overlaps the sidebar's island.
    const tab = tools.closest("[data-island-tab]")
    expect(tab).not.toBeNull()
    expect(tab!.closest(".island-strip")).toBe(headerOf(container))
    expect(tab!.closest("[data-island]")).toBeNull()
  })

  it("locates the active conversation in the list", async () => {
    renderSidebar()
    await userEvent.click(
      screen.getByRole("button", { name: "Locate Active Conversation" })
    )
    expect(spies.scrollToActive).toHaveBeenCalledTimes(1)
  })

  it("sits in the drawer's header on narrow screens, beside the title", () => {
    mockState.isMobile = true
    const { container } = renderSidebar()
    // The drawer has no islands: the tools sit in its header as they are.
    expect(
      container
        .querySelector("[data-sidebar-list-tools]")!
        .closest("[data-island-tab]")
    ).toBeNull()

    const header = headerOf(container)
    expect(within(header).getByText("Conversations")).toBeTruthy()
    for (const name of TOOL_NAMES) {
      expect(within(header).getByRole("button", { name })).toBeTruthy()
    }
  })
})

describe("Sidebar — Section order control", () => {
  beforeEach(() => {
    localStorage.clear()
    spies.listProps = null
    mockState.activeFolder = { id: 7, path: "/x" }
  })

  // The order rows are `menuitem`s labelled "<name> — position N of 4"; the
  // move buttons inside them are labelled "<name> — Move up/down".
  const orderRowNames = () =>
    screen
      .getAllByRole("menuitem")
      .map((el) => el.getAttribute("aria-label") ?? "")
      .filter((label) => label.includes("position"))

  it("defaults to Assistants → Folders → Chat → Recent", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    expect(orderRowNames()).toEqual([
      "Assistants — position 1 of 4",
      "Folders — position 2 of 4",
      "Chat — position 3 of 4",
      "Recent — position 4 of 4",
    ])
    expect(spies.listProps?.sectionOrder).toEqual([
      "assistants",
      "folders",
      "chats",
      "recent",
    ])
  })

  it("moves a section up, persists the new order and threads it down", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))
    await user.click(screen.getByRole("button", { name: "Recent — Move up" }))

    expect(orderRowNames()).toEqual([
      "Assistants — position 1 of 4",
      "Folders — position 2 of 4",
      "Recent — position 3 of 4",
      "Chat — position 4 of 4",
    ])
    expect(spies.listProps?.sectionOrder).toEqual([
      "assistants",
      "folders",
      "recent",
      "chats",
    ])
    expect(
      JSON.parse(localStorage.getItem("workspace:sidebar-section-order") ?? "")
    ).toEqual(["assistants", "folders", "recent", "chats"])
  })

  it("disables the move buttons that would fall off an end", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    expect(
      screen.getByRole("button", { name: "Assistants — Move up" })
    ).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Recent — Move down" })
    ).toBeDisabled()
    expect(
      screen.getByRole("button", { name: "Folders — Move up" })
    ).not.toBeDisabled()
  })

  it("reorders from the keyboard with Alt+Arrow on the focused row", async () => {
    const user = userEvent.setup()
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // The nested move buttons are unreachable by Tab (Radix's menu swallows it)
    // and by the roving focus, so Alt+Arrow on the row is the ONLY keyboard
    // path — if this regresses, the control becomes mouse-only.
    const foldersRow = screen.getByRole("menuitem", {
      name: "Folders — position 2 of 4",
    })
    // Focusing a menu item updates Radix's roving-focus state, so it has to run
    // inside act().
    act(() => foldersRow.focus())
    await user.keyboard("{Alt>}{ArrowDown}{/Alt}")

    expect(orderRowNames()).toEqual([
      "Assistants — position 1 of 4",
      "Chat — position 2 of 4",
      "Folders — position 3 of 4",
      "Recent — position 4 of 4",
    ])
    // Focus follows the row it moved, so a second press keeps going.
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Folders — position 3 of 4"
    )
  })

  it("restores a legacy 'chats-first' preference from an older build", async () => {
    const user = userEvent.setup()
    localStorage.setItem("workspace:sidebar-section-order", "chats-first")
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    expect(orderRowNames()).toEqual([
      "Chat — position 1 of 4",
      "Assistants — position 2 of 4",
      "Folders — position 3 of 4",
      "Recent — position 4 of 4",
    ])
  })

  it("keeps a hidden Recent section listed and reorderable", async () => {
    const user = userEvent.setup()
    localStorage.setItem("workspace:sidebar-show-recent", "false")
    renderSidebar()
    await user.click(screen.getByRole("button", { name: "View options" }))

    // Hiding is a separate preference from position: the row stays so the user
    // can park it where it will reappear.
    await user.click(screen.getByRole("button", { name: "Recent — Move up" }))
    expect(spies.listProps?.sectionOrder).toEqual([
      "assistants",
      "folders",
      "recent",
      "chats",
    ])
    expect(spies.listProps?.showRecent).toBe(false)
  })
})

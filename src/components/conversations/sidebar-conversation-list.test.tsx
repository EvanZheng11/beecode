import {
  createRef,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useState,
} from "react"
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest"

import {
  SidebarConversationList,
  type SidebarConversationListHandle,
} from "./sidebar-conversation-list"
import { setConversationsArchived } from "@/lib/conversation-archive"
import { setFoldersArchived } from "@/lib/folder-archive"
import type { DbConversationSummary, FolderDetail } from "@/lib/types"
import type { SidebarSectionOrder } from "@/lib/sidebar-view-mode-storage"
import type { TagFilter } from "@/lib/conversation-tags"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import enMessages from "@/i18n/messages/en.json"
import { RECENT_GROUPING_MODE_KEY } from "@/lib/sidebar-view-mode-storage"
import {
  resetFolderTabsStore,
  useFolderTabsStore,
} from "@/stores/folder-tabs-store"
import {
  testSource,
  testSources,
} from "@/components/agents/source-picker/test-fixtures"
import type { KindSources } from "@/lib/agent-contract"
import { refreshSources, resetSourcesForTest } from "@/stores/sources-store"

// ── Probes ────────────────────────────────────────────────────────────────
// AgentIcon renders once per card body → counts card re-renders. The Folder /
// FolderOpen lucide icon renders once per FolderHeader body → counts folder
// re-renders. Both increment only when the owning memoized component does NOT
// bail out, so they measure exactly the production memo path.
const probes = vi.hoisted(() => ({
  card: 0,
  folder: 0,
  root: 0,
  virtualizer: 0,
}))

// Mutable backing store the mocked tab-context hook reads from (workspace data
// now lives in the real zustand store, seeded per test below). `tabs` is
// rebuilt fresh every render to mirror tab-context re-deriving it on each
// `conversations` change.
const store = vi.hoisted(() => ({
  activeTabId: null as string | null,
  tabSpec: [] as Array<{
    id: string
    conversationId: number | null
    agentType: string
    folderId: number
    title: string
    isPinned: boolean
  }>,
}))

// Action spies installed into the workspace store before each test. zustand
// keeps these referentially stable across renders (as the real store's action
// fields are), so the list's folder callbacks that close over them stay
// memoized.
const stableWorkspaceFns = vi.hoisted(() => ({
  refreshConversations: async () => {},
  updateConversationLocal: () => {},
  removeFolderFromWorkspace: async () => {},
  applySidebarLayout: vi.fn(() => Promise.resolve()),
  openFolder: async () => ({}) as FolderDetail,
  refreshFolder: async () => {},
}))

const stableTabFns = vi.hoisted(() => ({
  openTab: () => {},
  closeConversationTab: () => {},
  closeTabsByFolder: () => {},
  openNewConversationTab: vi.fn(),
  openChatModeTab: vi.fn(),
}))

const stableAgents = vi.hoisted(() => ({ sortedTypes: ["claude_code"] }))

// Context functions are stable refs in production (useCallback values); the
// mocks must be too, else the list's folder callbacks (which close over them)
// would churn and mask the memo behaviour under test.
const stableTask = vi.hoisted(() => ({
  addTask: () => {},
  updateTask: () => {},
}))
const stableTerminal = vi.hoisted(() => ({
  createTerminalInDirectory: () => {},
}))

// The assistants' section reads the personal agent's context and roster;
// its own tests cover it — here it is an empty section.
vi.mock("@/components/personal-agent/sidebar-assistants", () => ({
  AssistantsSectionActions: () => null,
  AssistantsSectionBadge: () => null,
  SidebarAssistants: () => null,
  useSidebarAssistantsCount: () => 0,
  useSidebarRosterDialogs: () => ({ api: {}, node: null }),
  SHOW_SIDEBAR_ASSISTANTS_EVENT: "codeg:sidebar-show-assistants",
}))

vi.mock("@/components/agent-icon", () => ({
  AgentIcon: () => {
    probes.card++
    return null
  },
}))

// 用于吸顶测试的可控 virtua 几何。默认每行 32px；需要覆盖真实测量时由测试写入
// itemSizes，所有偏移都按行高累加计算。
const virtuaCtl = vi.hoisted(() => ({
  scrollOffset: 0,
  viewportSize: 600,
  itemSizes: [] as number[],
  rowKinds: [] as string[],
  rowSections: [] as Array<string | null>,
  onScroll: null as ((offset: number) => void) | null,
  handle: null as {
    getItemOffset: (index: number) => number
    getItemSize: (index: number) => number
    scrollSize: number
  } | null,
  scrollToIndex: vi.fn(),
  sizeFor(index: number) {
    return this.itemSizes[index] ?? 32
  },
  offsetFor(index: number) {
    let offset = 0
    for (let rowIndex = 0; rowIndex < index; rowIndex++) {
      offset += this.sizeFor(rowIndex)
    }
    return offset
  },
}))

const appearanceCtl = vi.hoisted(() => ({ zoomLevel: 100 }))

// 浮层交互测试的最小测试替身：导入操作只 spy 不真正开窗；克隆与打开文件夹
// 对话框只记录父组件传入的 open 状态，不挂真实对话框实现。
const apiCtl = vi.hoisted(() => ({
  openImportSessionsWindow: vi.fn(async () => {}),
}))
const dialogCtl = vi.hoisted(() => ({
  cloneOpen: false,
  browserOpen: false,
}))

// Render EVERY row (data.map) rather than only a window, so the render-count
// probes stay meaningful in jsdom (which has no real layout/scroll). This is
// exactly why virtua's windowing itself needs manual QA on a large dataset. The
// mock also forwards a settable VirtualizerHandle (ref-as-prop, React 19) so the
// list's scroll-driven sticky logic can be exercised; with scrollOffset left at
// 0 the overlay stays hidden, so the memo-scope tests below are unaffected.
vi.mock("virtua", () => ({
  Virtualizer: ({
    data,
    children,
    onScroll,
    ref,
  }: {
    data: unknown[]
    children: (row: unknown, index: number) => ReactNode
    onScroll?: (offset: number) => void
    ref?: Ref<unknown>
  }) => {
    virtuaCtl.rowKinds = (data as Array<{ kind: string }>).map(
      (row) => row.kind
    )
    virtuaCtl.rowSections = (data as Array<{ section?: string }>).map(
      (row) => row.section ?? null
    )
    probes.virtualizer++
    virtuaCtl.onScroll = onScroll ?? null
    const handle = {
      get scrollOffset() {
        return virtuaCtl.scrollOffset
      },
      get scrollSize() {
        return virtuaCtl.offsetFor(data.length)
      },
      get viewportSize() {
        return virtuaCtl.viewportSize
      },
      findItemIndex: (offset: number) => {
        if (data.length === 0) return -1
        for (let index = 0; index < data.length; index++) {
          const size = virtuaCtl.sizeFor(index)
          if (offset < virtuaCtl.offsetFor(index) + size) return index
        }
        return data.length - 1
      },
      getItemOffset: (index: number) => virtuaCtl.offsetFor(index),
      getItemSize: (index: number) => virtuaCtl.sizeFor(index),
      scrollToIndex: virtuaCtl.scrollToIndex,
      scrollTo: () => {},
      scrollBy: () => {},
    }
    virtuaCtl.handle = handle
    useImperativeHandle(ref, () => handle)

    // 内容根节点带稳定标记，供后续几何/边界断言定位虚拟列表内容容器。
    return (
      <div data-virtua-content>{data.map((row, i) => children(row, i))}</div>
    )
  },
}))

// FolderHeader renders exactly one glyph in its body per variant: FolderClosed/
// FolderOpen (a repo / plain folder / repo container header) → `probes.folder`,
// or FolderRoot (a container's "root" sub-group header) → `probes.root`. Every
// other icon stays real. FolderRoot is used ONLY by the root sub-group, so it is
// an exact re-render probe. Worktree headers use FolderGit2, which the Folders
// section header's Clone action ALSO renders — so it is deliberately left real
// (not a probe); worktree headers are asserted via `data-folder-id` + the branch
// label instead.
vi.mock("lucide-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lucide-react")>()
  return {
    ...actual,
    FolderClosed: () => {
      probes.folder++
      return null
    },
    FolderOpen: () => {
      probes.folder++
      return null
    },
    FolderRoot: () => {
      probes.root++
      return null
    },
  }
})

// The list mounts the Virtualizer only once OverlayScrollbars surfaces its
// viewport; the mock fires that bridge synchronously after mount.
vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    onViewportRef,
    className,
  }: {
    children?: ReactNode
    onViewportRef?: (el: HTMLElement | null) => void
    className?: string
  }) => {
    useEffect(() => {
      onViewportRef?.(document.createElement("div"))
    }, [onViewportRef])
    // 保留滚动容器标记与 className，供后续断言浮层是它的兄弟节点、内容无新增占位。
    return (
      <div data-sidebar-scroll-area className={className}>
        {children}
      </div>
    )
  },
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}))

vi.mock("@/hooks/use-appearance", () => ({
  useThemeColor: () => ({ themeColor: "blue" }),
  // 100% — the folder-drag row height reads this, so the drag cases below
  // measure against the same 32px row the real hook yields at that zoom.
  useZoomLevel: () => ({
    zoomLevel: appearanceCtl.zoomLevel,
    setZoomLevel: () => {},
  }),
}))

vi.mock("@/hooks/use-sorted-available-agents", () => ({
  useSortedAvailableAgents: () => ({
    sortedTypes: stableAgents.sortedTypes,
    fresh: true,
    refresh: () => {},
  }),
}))

vi.mock("@/contexts/terminal-context", () => ({
  useTerminalContext: () => stableTerminal,
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => stableTask,
}))

vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))

vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => stableTabFns,
  useTabStore: (
    selector: (s: {
      activeTabId: string | null
      tabs: Array<Record<string, unknown>>
    }) => unknown
  ) =>
    selector({
      activeTabId: store.activeTabId,
      // Fresh array + fresh objects every render → worst-case churn, exactly
      // what the list's reuseSet must absorb to keep folders memoized.
      tabs: store.tabSpec.map((t) => ({ ...t })),
    }),
}))
vi.mock("@/contexts/workbench-route-context", () => {
  // Stable singleton — the real provider memoizes these (useCallback([])), so a
  // fresh object per render would break the list's callback-identity memoization
  // probes.
  const value = {
    routeId: "conversations",
    isConversations: true,
    setRoute: () => {},
    openConversations: () => {},
  }
  return { useWorkbenchRoute: () => value }
})

// These only mount when their state opens (never in these tests); stub to keep
// the import graph light.
vi.mock("./conversation-manage-dialog", () => ({
  ConversationManageDialog: () => null,
}))
// The two "add a folder" dialogs matter here only for what the list hands them
// — whether they are open, and what happens to the folder they report — so
// they render nothing and record their latest props.
type FolderDialogProbe = {
  open: boolean
  onFolderOpened?: (folder: FolderDetail) => void
}
const folderDialogs = vi.hoisted(() => ({
  clone: null as FolderDialogProbe | null,
  browser: null as FolderDialogProbe | null,
  connections: null as { folderId: number } | null,
}))
vi.mock("@/components/layout/clone-dialog", () => ({
  CloneDialog: (props: FolderDialogProbe) => {
    dialogCtl.cloneOpen = props.open
    folderDialogs.clone = props
    return null
  },
}))
vi.mock("@/components/layout/workspace-folder-dialog", () => ({
  WorkspaceFolderDialog: (props: FolderDialogProbe & { folder?: unknown }) => {
    dialogCtl.browserOpen = props.open
    // The links manager (opened ON a folder) is a separate instance.
    if (!props.folder) folderDialogs.browser = props
    return null
  },
}))
// The sub-session realtime sync hook reaches @/lib/platform (transport), which
// these tests don't load; stub it to a no-op — it has its own unit tests.
vi.mock("@/hooks/use-subsession-sync", () => ({ useSubsessionSync: () => {} }))
vi.mock("@/components/shared/directory-browser-dialog", () => ({
  DirectoryBrowserDialog: () => null,
}))

vi.mock("./folder-connections-dialog", () => ({
  FolderConnectionsDialog: (props: { folderId: number }) => {
    folderDialogs.connections = props
    return null
  },
}))

// The agents' sources: never read unless a test says (a list landing would
// re-render the sidebar under the render-count probes).
const sources = vi.hoisted(() => {
  /** A read of the sources that never answers. */
  const unread = () => new Promise<KindSources[]>(() => {})
  return { unread, listSources: vi.fn(unread) }
})
vi.mock("@/lib/api/sources", async (orig) => ({
  ...(await orig<typeof import("@/lib/api/sources")>()),
  listSources: sources.listSources,
}))
const folderApi = vi.hoisted(() => ({
  updateFolderDefaultAgent: vi.fn(async () => ({})),
  openImportSessionsWindow: apiCtl.openImportSessionsWindow,
}))
vi.mock("@/lib/api", async (orig) => ({
  ...(await orig<typeof import("@/lib/api")>()),
  ...folderApi,
}))

const MINUTE = 60_000
const FIXED = 1_700_000_000_000

function conv(
  id: number,
  folderId: number,
  overrides: Partial<DbConversationSummary> = {}
): DbConversationSummary {
  const createdAt = new Date(Date.now() - 5 * MINUTE).toISOString()
  return {
    id,
    folder_id: folderId,
    title: `conv-${id}`,
    title_locked: false,
    agent_type: "claude_code",
    status: "pending",
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: createdAt,
    updated_at: createdAt,
    pinned_at: null,
    ...overrides,
  }
}

function folder(
  id: number,
  name: string,
  parentId: number | null = null
): FolderDetail {
  return {
    id,
    name,
    path: `/p/${id}`,
    color: "blue",
    default_agent_type: null,
    parent_id: parentId,
  } as unknown as FolderDetail
}

// Re-render only the list, leaving the intl provider mounted once — mirrors
// production, where NextIntlClientProvider sits high in the tree and stays
// stable (so `useTranslations` returns a stable `t`) while the list re-renders
// on each conversations change.
const harness: {
  rerender: () => void
  /** The sections' order the list is given; its default when unset. */
  sectionOrder?: SidebarSectionOrder
} = { rerender: () => {} }
function Harness() {
  const [, setTick] = useState(0)
  useEffect(() => {
    harness.rerender = () => setTick((n) => n + 1)
  }, [])
  return (
    <SidebarConversationList
      showCompleted
      sortMode="created"
      sectionOrder={harness.sectionOrder}
    />
  )
}

function tree() {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness />
    </NextIntlClientProvider>
  )
}

// Reset the virtua geometry and the workspace store before every test (runs
// before each describe's own beforeEach) so a scrolled overlay test never
// bleeds into the memo-scope or drag suites, which all assume scrollOffset 0 →
// overlay hidden. The store reset restores pristine state; the setState then
// flips the loading flags off and installs the stable action spies, and each
// describe's own beforeEach seeds its folders/conversations fixture on top.
beforeEach(() => {
  harness.sectionOrder = undefined
  resetAppWorkspaceStore()
  useAppWorkspaceStore.setState({
    conversationsLoading: false,
    conversationsError: null,
    ...stableWorkspaceFns,
  })
  virtuaCtl.scrollOffset = 0
  virtuaCtl.viewportSize = 600
  virtuaCtl.itemSizes = []
  virtuaCtl.rowKinds = []
  virtuaCtl.rowSections = []
  virtuaCtl.onScroll = null
  virtuaCtl.handle = null
  virtuaCtl.scrollToIndex.mockClear()
  apiCtl.openImportSessionsWindow.mockClear()
  stableTabFns.openNewConversationTab.mockClear()
  stableTabFns.openChatModeTab.mockClear()
  dialogCtl.cloneOpen = false
  dialogCtl.browserOpen = false
  appearanceCtl.zoomLevel = 100
})

describe("SidebarConversationList — 三天自动归档", () => {
  const THREE_DAYS = 72 * 60 * MINUTE

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    const folders = [folder(1, "项目")]
    const old = new Date(FIXED - THREE_DAYS - 1).toISOString()
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1, { updated_at: old }),
        conv(12, 1, { updated_at: old, kind: "chat" }),
        conv(13, 1, { updated_at: old, pinned_at: old }),
        conv(14, 1, { updated_at: old, status: "in_progress" }),
        conv(15, 1, {
          created_at: old,
          updated_at: new Date(FIXED).toISOString(),
        }),
      ],
    })
  })

  afterEach(() => vi.useRealTimers())

  function archiveTree(showArchived = false) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          showArchived={showArchived}
        />
      </NextIntlClientProvider>
    )
  }

  it("从项目、聊天和最近会话隐藏旧会话，保留置顶、运行中和最近更新的会话", () => {
    render(archiveTree())
    expect(screen.queryAllByText("conv-11")).toHaveLength(0)
    expect(screen.queryAllByText("conv-12")).toHaveLength(0)
    for (const id of [13, 14, 15]) {
      expect(screen.getAllByText(`conv-${id}`).length).toBeGreaterThan(0)
    }
    expect(useAppWorkspaceStore.getState().conversations).toHaveLength(5)
    expect(useAppWorkspaceStore.getState().conversations[0].status).toBe(
      "pending"
    )
  })

  it("打开显示开关后旧会话可见，关闭后再次隐藏", () => {
    const { rerender } = render(archiveTree())
    rerender(archiveTree(true))
    expect(screen.getAllByText("conv-11").length).toBeGreaterThan(0)
    expect(screen.getAllByText("conv-12").length).toBeGreaterThan(0)
    rerender(archiveTree())
    expect(screen.queryAllByText("conv-11")).toHaveLength(0)
  })

  it("手动恢复覆盖自动归档，手动归档隐藏新会话（本地偏好，不改会话状态）", () => {
    localStorage.clear()
    render(archiveTree())
    expect(screen.queryAllByText("conv-11")).toHaveLength(0)
    act(() => setConversationsArchived([11], false))
    expect(screen.getAllByText("conv-11").length).toBeGreaterThan(0)
    expect(screen.getAllByText("conv-15").length).toBeGreaterThan(0)
    act(() => setConversationsArchived([15], true))
    expect(screen.queryAllByText("conv-15")).toHaveLength(0)
    expect(useAppWorkspaceStore.getState().conversations[4].status).toBe(
      "pending"
    )
    localStorage.clear()
  })

  it("归档目录时其会话也从置顶/最近中隐藏，showArchived 仍可查看", () => {
    localStorage.clear()
    render(archiveTree())
    expect(screen.getAllByText("conv-13").length).toBeGreaterThan(0)
    act(() => setFoldersArchived(["/p/1"], true))
    for (const id of [13, 14, 15])
      expect(screen.queryAllByText(`conv-${id}`)).toHaveLength(0)
    localStorage.clear()
  })

  it("静置越过三天后自动隐藏，无需刷新列表", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, {
          updated_at: new Date(FIXED - THREE_DAYS).toISOString(),
        }),
      ],
    })
    render(archiveTree())
    expect(screen.getAllByText("conv-11").length).toBeGreaterThan(0)
    act(() => vi.advanceTimersByTime(MINUTE))
    expect(screen.queryAllByText("conv-11")).toHaveLength(0)
    expect(
      screen.queryByText(enMessages.Folder.sidebar.archivedConversationsHint)
    ).toBeNull()
    expect(virtuaCtl.rowKinds).not.toContain("empty")
  })

  it("归档会话收到新更新时间后自动回到目录", () => {
    render(archiveTree())
    expect(screen.queryAllByText("conv-11")).toHaveLength(0)
    act(() => {
      useAppWorkspaceStore.setState((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === 11 ? { ...c, updated_at: new Date(FIXED).toISOString() } : c
        ),
      }))
    })
    expect(screen.getAllByText("conv-11").length).toBeGreaterThan(0)
  })

  it("其它会话持续更新时仍按固定节拍自动归档闲置会话", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, { updated_at: new Date(FIXED - THREE_DAYS).toISOString() }),
        conv(12, 1, { updated_at: new Date(FIXED).toISOString() }),
      ],
    })
    render(archiveTree())
    expect(screen.getAllByText("conv-11").length).toBeGreaterThan(0)
    act(() => {
      vi.advanceTimersByTime(MINUTE / 2)
      useAppWorkspaceStore.setState((state) => ({
        conversations: state.conversations.map((c) =>
          c.id === 12 ? { ...c, updated_at: new Date().toISOString() } : c
        ),
      }))
    })
    act(() => vi.advanceTimersByTime(MINUTE / 2))
    expect(screen.queryAllByText("conv-11")).toHaveLength(0)
    expect(screen.getAllByText("conv-12").length).toBeGreaterThan(0)
  })
})

describe("SidebarConversationList — single status event re-render scope", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
      ],
    })
    // One open tab in folder 1 → exercises the selectedConversation object and
    // openTabKeys Set reuse paths (these churn refs every render via the mock).
    store.activeTabId = "tab-11"
    store.tabSpec = [
      {
        id: "tab-11",
        conversationId: 11,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-11",
        isPinned: false,
      },
    ]
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("re-renders exactly one card and no folder headers when a single summary changes", () => {
    render(tree())

    // Sanity: initial mount rendered all 5 cards and both folders.
    expect(probes.card).toBe(5)
    expect(probes.folder).toBe(2)

    // Mirror updateConversationLocal: replace exactly one summary (folder 2,
    // conv 22) with a new object; every other summary keeps its identity.
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 22)
    next[idx] = { ...next[idx], status: "completed" }

    probes.card = 0
    probes.folder = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    act(() => harness.rerender())

    // Card-level gate: only the changed card re-renders (R1 + R1b + shared now).
    expect(probes.card).toBe(1)
    // Folder headers are fully decoupled from their conversation rows in the
    // flat model — a status event leaves every header's props (count, expanded,
    // stable callbacks) unchanged, so no header re-renders at all.
    expect(probes.folder).toBe(0)
  })

  it("keeps the row of a conversation that goes on with another agent, still selected", () => {
    const { container } = render(tree())
    const rowOf = (id: number) =>
      container.querySelector<HTMLElement>(`[data-conv-key="${id}"]`)!
    const row = rowOf(11)
    expect(row.querySelector(".sidebar-row-selected")).not.toBeNull()
    expect(rowOf(12).querySelector(".sidebar-row-selected")).toBeNull()

    const next = useAppWorkspaceStore.getState().conversations.slice()
    const idx = next.findIndex((c) => c.id === 11)
    next[idx] = { ...next[idx], agent_type: "codex" }
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })

    // The very same element, not a new one in its place — here the tab still
    // says the agent it was opened with.
    expect(rowOf(11)).toBe(row)
    expect(row.querySelector(".sidebar-row-selected")).not.toBeNull()
    expect(within(row).getByText("conv-11")).toHaveClass(
      "text-primary-text"
    )
  })

  it("re-renders nothing when conversations are unchanged despite tab churn", () => {
    render(tree())

    probes.card = 0
    probes.folder = 0
    // Same conversations reference; tabs still churns (fresh array each render).
    act(() => harness.rerender())

    expect(probes.card).toBe(0)
    expect(probes.folder).toBe(0)
  })
})

describe("SidebarConversationList — Pinned section (migration semantics)", () => {
  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1, { pinned_at: new Date(FIXED).toISOString() }), // pinned
        conv(21, 2),
      ],
    })
  })

  it("moves a pinned conversation into the Pinned section above Folders, without duplicating it", () => {
    render(tree())
    const text = document.body.textContent ?? ""
    // The Pinned section header exists only because something is pinned, and it
    // sits above the Folders section.
    expect(text).toContain("Pinned")
    expect(text).toContain("Folders")
    const iPinned = text.indexOf("Pinned")
    const iFolders = text.indexOf("Folders")
    const iConv12 = text.indexOf("conv-12") // the pinned conversation
    const iConv11 = text.indexOf("conv-11") // unpinned → stays in its folder
    // conv-12 renders under the Pinned header and above the Folders section…
    expect(iPinned).toBeLessThan(iConv12)
    expect(iConv12).toBeLessThan(iFolders)
    // …while the unpinned conv-11 lives down in the folders section.
    expect(iFolders).toBeLessThan(iConv11)
    // Migration, not duplication: 3 conversations → exactly 3 rendered cards.
    expect(probes.card).toBe(3)
  })

  it("omits the Pinned section entirely when nothing is pinned", () => {
    useAppWorkspaceStore.setState({ conversations: [conv(11, 1), conv(21, 2)] })
    render(tree())
    const text = document.body.textContent ?? ""
    expect(text).not.toContain("Pinned")
    expect(text).toContain("Folders")
  })
})

// jsdom has no PointerEvent and no layout, so the gesture is driven with plain
// bubbling events plus a mocked getBoundingClientRect. This exercises the
// component wiring (threshold → surface gating → commit/abort) that the pure
// index-math unit tests can't reach; real virtua scrolling/autoscroll still
// needs manual QA.
function firePointer(
  target: EventTarget,
  type: string,
  props: {
    clientX?: number
    clientY?: number
    pointerId?: number
    button?: number
  } = {}
) {
  const ev = new Event(type, { bubbles: true, cancelable: true })
  Object.assign(ev, {
    pointerId: 1,
    button: 0,
    clientX: 0,
    clientY: 0,
    ...props,
  })
  target.dispatchEvent(ev)
}

describe("SidebarConversationList — folder drag gesture", () => {
  let rectSpy: MockInstance

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
    stableWorkspaceFns.applySidebarLayout.mockClear()
    const folders = [folder(1, "F1"), folder(2, "F2"), folder(3, "F3")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2), conv(31, 3)],
    })
    store.activeTabId = null
    store.tabSpec = []
    // Fixed geometry: viewport / drag surface anchored at top=0 and tall enough
    // that the test pointer Ys stay clear of the autoscroll edges.
    rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
  })

  afterEach(() => {
    // A committed drag leaves a one-shot capture-phase "click" suppressor on
    // window whose rAF-based removal does not fire under fake timers. Drain it
    // with a throwaway window click (target=window never reaches the React root)
    // so it cannot swallow a later test's click.
    window.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    rectSpy.mockRestore()
    vi.useRealTimers()
  })

  function grip(folderId: number): HTMLElement {
    const button = document.querySelector(`[data-folder-id="${folderId}"]`)
    const el = button?.parentElement
    if (!el) throw new Error(`grip for folder ${folderId} not found`)
    return el
  }

  // Press folder 1, cross the 6px threshold (mounts the collapsed surface), then
  // move to y=40 → slot floor(40/32)=1 (a MIDDLE slot, distinct from the
  // bottom-clamp value the old bug produced), i.e. order [1,2,3] → [2,1,3].
  function dragFolderOneToSlotOne() {
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    // Threshold crossing flips into drag mode. The surface is not mounted yet,
    // so this move must NOT retarget (the regression Codex flagged).
    act(() => firePointer(window, "pointermove", { clientY: 120 }))
    // Surface mounted now → retarget to slot 1.
    act(() => firePointer(window, "pointermove", { clientY: 40 }))
  }

  it("commits the reorder to the targeted slot on pointerup", async () => {
    render(tree())
    dragFolderOneToSlotOne()
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledTimes(1)
    // A middle slot — not the last — so this can only pass with correct
    // surface-relative targeting, not the old bottom-clamp behavior. The wire
    // format is the full layout: with no groups, three top-level folders.
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledWith([
      { kind: "folder", id: 2, groupId: null },
      { kind: "folder", id: 1, groupId: null },
      { kind: "folder", id: 3, groupId: null },
    ])
  })

  it("reconciles the drop against a folder closed after the last pointer move", async () => {
    render(tree())
    dragFolderOneToSlotOne()
    // Another window removes folder 3 from the workspace in the window between
    // the last pointermove and the release. The RENDERED layout reconciles on
    // every render, but the drop persists a snapshot taken at that last move —
    // and `apply_sidebar_layout` is authoritative for every row it names, so
    // writing the pre-removal view would silently undo the other window's
    // change. The user's own move must still survive the reconcile.
    act(() => {
      const folders = [folder(1, "F1"), folder(2, "F2")]
      useAppWorkspaceStore.setState({ folders, allFolders: folders })
    })
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 40 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).toHaveBeenCalledWith([
      { kind: "folder", id: 2, groupId: null },
      { kind: "folder", id: 1, groupId: null },
    ])
  })

  it("does not reorder when released right after crossing the threshold (before the surface can retarget)", async () => {
    render(tree())
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    // Cross the threshold from a 'scrolled' position, then release immediately.
    // The collapsed surface mounts only after this move, so there is no valid
    // target yet — the old viewport-fallback would have bottom-clamped here.
    act(() => firePointer(window, "pointermove", { clientY: 200 }))
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 200 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("aborts without persisting on pointercancel", () => {
    render(tree())
    dragFolderOneToSlotOne()
    act(() => firePointer(window, "pointercancel", { clientY: 40 }))
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("aborts without persisting on Escape", () => {
    render(tree())
    dragFolderOneToSlotOne()
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true })
      )
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })

  it("does nothing when the press never crosses the drag threshold", async () => {
    render(tree())
    act(() => firePointer(grip(1), "pointerdown", { clientY: 100 }))
    act(() => firePointer(window, "pointermove", { clientY: 103 })) // 3px < 6px
    await act(async () => {
      firePointer(window, "pointerup", { clientY: 103 })
    })
    expect(stableWorkspaceFns.applySidebarLayout).not.toHaveBeenCalled()
  })
})

// Drives the sticky overlay via the controllable virtua handle. The overlay is
// resolved from the layout effect at mount (no scroll event needed): set
// virtuaCtl.scrollOffset before render and assert the duplicated header. Real
// virtua scrolling / handoff smoothness still needs manual QA.
describe("SidebarConversationList — sticky folder header overlay", () => {
  beforeEach(() => {
    localStorage.clear() // folderExpanded persists across tests otherwise
    // The folders on top, as the row offsets below count them (the
    // assistants' section, first by default, last here).
    harness.sectionOrder = ["folders", "chats", "recent", "assistants"]
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    // rows: F1(0) c11(1) c12(2) F2(3) c21(4) c22(5) c23(6)
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
      ],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  function headerCount(folderId: number): number {
    return document.querySelectorAll(`[data-folder-id="${folderId}"]`).length
  }

  // 吸顶交互测试统一使用显式开启最近段落的渲染入口，复用同一批夹具。
  function renderSticky(showRecent = true) {
    return render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          sortMode="created"
          showRecent={showRecent}
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
  }

  // 浮层副本是当前段落唯一的可访问入口：真实行被 aria-hidden 抑制。
  const accessibleTitle = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (button) =>
        button.textContent === label &&
        button.closest('[aria-hidden="true"]') === null
    )
  const sectionOverlayOf = (label: string) =>
    (accessibleTitle(label)?.closest("[data-sticky-section]") as
      | HTMLElement
      | undefined) ?? null

  // 让 rAF 合并的吸顶重算可以连续触发多次：回调改到微任务执行，避免同步
  // stub 的「先回调、后赋值」把 stickyRafRef 占住而吞掉后续滚动。
  async function scrollToOffset(offset: number) {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(0))
      return 0
    })
    try {
      act(() => {
        virtuaCtl.scrollOffset = offset
        virtuaCtl.onScroll?.(offset)
      })
      await act(async () => {
        await Promise.resolve()
      })
    } finally {
      vi.unstubAllGlobals()
    }
  }

  // Radix 菜单在 setTimeout(0) 后才挂载外部点击监听，jsdom 没有 PointerEvent，
  // 因此沿用仓库既有做法：用 MouseEvent 走 pointerdown/pointerup/click。
  async function settleMenu() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  function pressMenu(target: Element) {
    for (const type of ["pointerdown", "pointerup", "click"]) {
      fireEvent(
        target,
        new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
      )
    }
  }

  it("聊天10条、文件夹15条、最近10条在20行视口底部保留完整布局", async () => {
    localStorage.setItem(RECENT_GROUPING_MODE_KEY, "flat")
    const folders = Array.from({ length: 15 }, (_, index) =>
      folder(index + 1, `文件夹${index + 1}`)
    )
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: Array.from({ length: 10 }, (_, index) =>
        conv(100 + index, 99, { kind: "chat" })
      ),
    })
    // 收起文件夹，使 15 个文件夹标题正好组成 15 行；Recent 复用 10 条聊天。
    localStorage.setItem(
      "workspace:sidebar-folder-expanded",
      JSON.stringify(
        Object.fromEntries(folders.map((item) => [item.id, false]))
      )
    )
    // 助手段落折叠：这里只关心它作为第四段占据一个标题行，行内容由它自己的
    // 测试覆盖。段序把它排在最后，前面的行偏移与改动前一致。
    localStorage.setItem(
      "workspace:sidebar-section-collapsed",
      JSON.stringify({ assistants: true })
    )

    // 行序与行高独立构造：4 个标题行 + 10 聊天 + 15 文件夹 + 10 最近 = 39 行；
    // 段落行按生产实测 44px（pt-[0.75rem] + 32px 条高），其余 32px。期望滚动
    // 总高直接由这个数组求和，不读取 mock 记录的行。
    const expectedKinds = [
      "section",
      ...Array(10).fill("conversation"),
      "section",
      ...Array(15).fill("folder"),
      "section",
      ...Array(10).fill("conversation"),
      "section",
    ]
    const expectedSizes = expectedKinds.map((kind) =>
      kind === "section" ? 44 : 32
    )
    const expectedScrollSize = expectedSizes.reduce(
      (total, size) => total + size,
      0
    )
    virtuaCtl.itemSizes = expectedSizes
    virtuaCtl.viewportSize = 20 * 32
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["chats", "folders", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    // 先对账行模型，后续可见窗口只依赖上面的独立期望。
    expect(virtuaCtl.rowKinds).toEqual(expectedKinds)
    expect(virtuaCtl.handle!.scrollSize).toBe(expectedScrollSize)

    const scrollOffset = expectedScrollSize - virtuaCtl.viewportSize
    await scrollToOffset(scrollOffset)
    // 浮层不进内容流：滚到底部后总高与底部边界不变。
    expect(virtuaCtl.handle!.scrollSize).toBe(expectedScrollSize)

    // 三个吸顶浮层：聊天标题、文件夹标题，以及位于 section 栈总高（inset）
    // 之下的当前文件夹标题。
    expect(
      Array.from(document.querySelectorAll("[data-sticky-section]")).map(
        (node) => node.getAttribute("data-sticky-section")
      )
    ).toEqual(["chats", "folders"])
    const folderOverlay = document.querySelector(
      "[data-sticky-folder]"
    ) as HTMLElement | null
    expect(folderOverlay?.getAttribute("data-sticky-folder")).toBe("8")
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(32px)",
    })
    // 文件夹浮层是累计栈末项：槽位 64px（section 栈总高 = 总 inset）加上
    // 下一个文件夹标题的推顶 round(8 - 64 - 32) = -88px，得到 -24px。
    expect(folderOverlay).toHaveStyle({ transform: "translateY(-24px)" })

    // 底部可见窗口独立推导：两个吸顶条各 32px 盖住顶部，其下内容从
    // scrollOffset + 64 开始；按上面的行高数组求出可见的内容行索引。
    const sectionStackHeight = 2 * 32
    const contentVisibleFrom = scrollOffset + sectionStackHeight
    const visibleIndices: number[] = []
    let rowTop = 0
    expectedSizes.forEach((size, index) => {
      if (rowTop + size > contentVisibleFrom) visibleIndices.push(index)
      rowTop += size
    })
    // 2 个吸顶标题 + 18 行内容 = 用户给出的 20 行。
    expect(visibleIndices).toHaveLength(18)
    expect(visibleIndices.length + 2).toBe(20)

    const contentRows = Array.from(
      document.querySelectorAll("[data-virtua-content] > *")
    )
    const kindOf = (row: Element) =>
      row.querySelector("[data-folder-id]")
        ? "folder"
        : row.querySelector("[data-conversation-id]")
          ? "conversation"
          : "section"
    // 可见内容依次为：文件夹剩 6 条 → 最近标题 → 最近 10 条 → 助手标题。
    expect(visibleIndices.map((index) => kindOf(contentRows[index]))).toEqual([
      ...Array(6).fill("folder"),
      "section",
      ...Array(10).fill("conversation"),
      "section",
    ])

    // 可见的 6 行文件夹是完整文件夹序列的最后 6 个；可见的 10 行会话是
    // conv-100..109 的最近副本（最近按时间倒序，这里只校验集合）。
    const folderIdOf = (row: Element) =>
      Number(
        row.querySelector("[data-folder-id]")?.getAttribute("data-folder-id")
      )
    const visibleRows = visibleIndices.map((index) => contentRows[index])
    expect(
      visibleRows
        .filter((row) => row.querySelector("[data-folder-id]"))
        .map(folderIdOf)
    ).toEqual(
      contentRows
        .filter((row) => row.querySelector("[data-folder-id]"))
        .map(folderIdOf)
        .slice(-6)
    )
    expect(
      visibleRows
        .filter((row) => row.querySelector("[data-conversation-id]"))
        .map((row) =>
          Number(
            row
              .querySelector("[data-conversation-id]")
              ?.getAttribute("data-conversation-id")
          )
        )
        .sort((a, b) => a - b)
    ).toEqual(Array.from({ length: 10 }, (_, index) => 100 + index))

    // 浮层是唯一可访问的段落标题入口；最近标题仍是真实行。
    for (const label of ["Chat", "Folders", "Recent"]) {
      expect(screen.getAllByRole("button", { name: label })).toHaveLength(1)
    }
  })

  it("末项浮层被下一个标题推顶时负位移且累计栈前项保留", async () => {
    // 行序：chats 标题 / 聊天 / folders 标题 / 文件夹1 / 会话 / 文件夹2 / 会话 /
    // recent 标题 / 3 条最近副本；文件夹 1 是累计栈的末项浮层。
    useAppWorkspaceStore.setState({
      conversations: [conv(31, 99, { kind: "chat" }), conv(11, 1), conv(21, 2)],
    })
    virtuaCtl.itemSizes = [44, 32, 44, 32, 32, 32, 32, 44, 32, 32, 32]
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["chats", "folders", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    // 段落交接边界：最近标题进入第 3 个槽位，前两项保持 0px / 32px；
    // 只有栈末项（最近标题）移动到 64px。
    await scrollToOffset(196)
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(32px)",
    })
    expect(sectionOverlayOf("Recent")).toBeNull()
    await scrollToOffset(197)
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(32px)",
    })
    expect(sectionOverlayOf("Recent")).toHaveStyle({
      transform: "translateY(64px)",
    })

    // 文件夹 1 让位给文件夹 2：槽位 64px（section 栈总高）+ 推顶位移
    // round(1 - 96) = -95px，得到负 transform；两个 section 浮层保持不动。
    await scrollToOffset(183)
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(32px)",
    })
    const folderOverlay = document.querySelector(
      "[data-sticky-folder]"
    ) as HTMLElement | null
    expect(folderOverlay?.getAttribute("data-sticky-folder")).toBe("1")
    expect(folderOverlay).toHaveStyle({ transform: "translateY(-31px)" })

    // 下一个标题完全接管：末项浮层移除，前两项仍留在累计栈中。
    await scrollToOffset(184)
    expect(document.querySelector("[data-sticky-folder]")).toBeNull()
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(32px)",
    })
    // 文件夹 2 接管后回到 section 栈总高对应的 64px 槽位。
    await scrollToOffset(185)
    const nextFolderOverlay = document.querySelector(
      "[data-sticky-folder]"
    ) as HTMLElement | null
    expect(nextFolderOverlay?.getAttribute("data-sticky-folder")).toBe("2")
    expect(nextFolderOverlay).toHaveStyle({ transform: "translateY(64px)" })
  })

  it("第三段接近时只推顶末标题且反向滚动按槽位逐个退出", async () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    renderSticky()
    const firstSectionIndex = virtuaCtl.rowSections.findIndex(Boolean)
    const secondSectionIndex = virtuaCtl.rowSections.findIndex(
      (section, index) => index > firstSectionIndex && section !== null
    )
    const recentIndex = virtuaCtl.rowSections.indexOf("recent")
    await scrollToOffset(virtuaCtl.offsetFor(recentIndex) + 12 - 80)
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(32px)",
    })
    expect(sectionOverlayOf("Recent")).toBeNull()
    await scrollToOffset(virtuaCtl.offsetFor(recentIndex) + 12 - 64 + 1)
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(32px)",
    })
    expect(sectionOverlayOf("Recent")).toHaveStyle({
      transform: "translateY(64px)",
    })
    // 反向滚动到第二段落尚未进入第二槽位的位置：首段仍在栈中，后两段退出。
    await scrollToOffset(virtuaCtl.offsetFor(secondSectionIndex) - 24)
    expect(sectionOverlayOf("Folders")).not.toBeNull()
    expect(sectionOverlayOf("Chat")).toBeNull()
    expect(sectionOverlayOf("Recent")).toBeNull()
    expect(screen.getAllByRole("button", { name: "Folders" })).toHaveLength(1)
  })

  it("两个段落累计后文件夹层使用总高度槽位并独立推顶", async () => {
    appearanceCtl.zoomLevel = 125
    useAppWorkspaceStore.setState({
      conversations: [conv(31, 99, { kind: "chat" }), conv(11, 1), conv(21, 2)],
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["chats", "folders", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    virtuaCtl.itemSizes = virtuaCtl.rowKinds.map((kind) =>
      kind === "section" ? 55 : 40
    )
    const foldersIndex = virtuaCtl.rowSections.indexOf("folders")
    const firstFolderIndex = virtuaCtl.rowKinds.findIndex(
      (kind, index) => index > foldersIndex && kind === "folder"
    )
    await scrollToOffset(virtuaCtl.offsetFor(firstFolderIndex) + 20)
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(40px)",
    })
    expect(document.querySelector("[data-sticky-folder]")).toHaveStyle({
      transform: "translateY(20px)",
    })
    // 下一个文件夹推顶只影响文件夹自身，两个 section 继续保持各自槽位。
    await scrollToOffset(virtuaCtl.offsetFor(firstFolderIndex) + 40)
    expect(document.querySelector("[data-sticky-folder]")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(40px)",
    })
  })

  it("列表顶部只显示真实段落标题", () => {
    virtuaCtl.scrollOffset = 0
    const { getAllByText, getByRole } = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    // 滚动偏移为 0：段落标题只有真实行一份，没有被浮层复制，也没有被抑制隐藏。
    for (const label of ["Folders", "Chat", "Recent"]) {
      const titles = getAllByText(label)
      expect(titles).toHaveLength(1)
      expect(titles[0].closest('[aria-hidden="true"]')).toBeNull()
    }
    // 真实标题本身仍是可访问的折叠开关。
    for (const label of ["Folders", "Chat", "Recent"]) {
      expect(getByRole("button", { name: label })).toHaveAttribute(
        "aria-expanded",
        "true"
      )
    }
  })

  it("段落行使用44像素实测高度且不把顶隙重复计入条高", () => {
    virtuaCtl.itemSizes = [44, ...Array(20).fill(32)]
    virtuaCtl.scrollOffset = 50
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    const folders = Array.from(document.querySelectorAll("button")).filter(
      (button) => button.textContent === "Folders"
    )
    expect(folders).toHaveLength(2)
    expect(virtuaCtl.handle?.getItemOffset(1)).toBe(44)
    expect(virtuaCtl.handle?.getItemSize(0)).toBe(44)
    expect(virtuaCtl.handle?.getItemSize(1)).toBe(32)
    const overlay = folders[1].closest(
      "[data-sticky-section], [data-sticky-folder]"
    )
    expect(overlay).not.toBeNull()
    expect(overlay).toHaveStyle({ transform: "translateY(0px)" })
    expect(overlay?.className).not.toContain("pt-[0.75rem]")
    const folderButtons = document.querySelectorAll('[data-folder-id="1"]')
    expect(folderButtons).toHaveLength(2)
    const folderOverlay = folderButtons[1].closest(
      "[data-sticky-section], [data-sticky-folder]"
    )
    expect(folderOverlay).toHaveStyle({ transform: "translateY(32px)" })
  })

  it("自定义段落顺序按实际行索引吸顶", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    useAppWorkspaceStore.setState({
      conversations: [conv(11, 1), conv(31, 99, { kind: "chat" })],
    })
    const view = render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["chats", "folders", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    const expectPinned = (label: string, offset: number) => {
      virtuaCtl.scrollOffset = offset
      view.rerender(
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <SidebarConversationList
            showCompleted
            showRecent
            sortMode="created"
            sectionOrder={["chats", "folders", "recent", "assistants"]}
          />
        </NextIntlClientProvider>
      )
      const buttons = Array.from(document.querySelectorAll("button")).filter(
        (button) => button.textContent === label
      )
      expect(buttons).toHaveLength(2)
    }

    expectPinned("Chat", 40)
    expectPinned("Folders", 100)
    expectPinned("Recent", 300)
  })

  it("下一个段落进入一条高时按整数像素推顶", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1),
        conv(12, 1),
        conv(21, 2),
        conv(22, 2),
        conv(23, 2),
        conv(31, 99, { kind: "chat" }),
      ],
    })
    virtuaCtl.itemSizes = Array(30).fill(32)
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    const nextSectionIndex = virtuaCtl.rowKinds.findIndex(
      (kind, index) => index > 0 && kind === "section"
    )
    expect(nextSectionIndex).toBeGreaterThan(0)
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    act(() => {
      virtuaCtl.scrollOffset = virtuaCtl.offsetFor(nextSectionIndex) - 4
      virtuaCtl.onScroll?.(virtuaCtl.scrollOffset)
    })

    const folders = Array.from(document.querySelectorAll("button")).filter(
      (button) => button.textContent === "Folders"
    )
    expect(folders).toHaveLength(2)
    expect(
      folders[1].closest("[data-sticky-section], [data-sticky-folder]")
    ).toHaveStyle({
      transform: "translateY(0px)",
    })

    vi.unstubAllGlobals()
  })

  it("下一段落触顶后累计保留此前标题并分配独立槽位", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    const nextSectionIndex = 8
    virtuaCtl.scrollOffset = virtuaCtl.offsetFor(nextSectionIndex) + 13
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    const oldSectionButtons = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Folders")
    const nextSectionButtons = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Chat")
    expect(oldSectionButtons).toHaveLength(2)
    expect(nextSectionButtons).toHaveLength(2)
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(32px)",
    })
  })

  it("缩放后顶隙、段落条高和文件夹内缩放正确", () => {
    appearanceCtl.zoomLevel = 125
    virtuaCtl.itemSizes = Array(30).fill(32)
    virtuaCtl.scrollOffset = 40
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    const sectionButtons = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Folders")
    expect(sectionButtons).toHaveLength(2)
    expect(
      sectionButtons[1].closest("[data-sticky-section], [data-sticky-folder]")
    ).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(
      sectionButtons[1].closest("[data-sticky-section], [data-sticky-folder]")
        ?.className
    ).not.toContain("pt-[0.75rem]")
    const folderButtons = document.querySelectorAll('[data-folder-id="1"]')
    expect(folderButtons).toHaveLength(2)
    const folderOverlay = folderButtons[1].closest(
      "[data-sticky-section], [data-sticky-folder]"
    )
    expect(folderOverlay).toHaveStyle({ transform: "translateY(40px)" })
  })

  it("滚动到最后一个段落后浮层持续吸顶", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    const lastSectionIndex = virtuaCtl.rowKinds.reduce(
      (last, kind, index) => (kind === "section" ? index : last),
      -1
    )
    expect(lastSectionIndex).toBeGreaterThan(0)
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    act(() => {
      virtuaCtl.scrollOffset = virtuaCtl.offsetFor(lastSectionIndex) + 40
      virtuaCtl.onScroll?.(virtuaCtl.scrollOffset)
    })

    const folders = Array.from(document.querySelectorAll("button")).filter(
      (button) => button.textContent === "Folders"
    )
    expect(folders).toHaveLength(2)
    const recent = Array.from(document.querySelectorAll("button")).filter(
      (button) => button.textContent === "Recent"
    )
    expect(recent).toHaveLength(2)
    expect(sectionOverlayOf("Folders")).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(sectionOverlayOf("Chat")).toHaveStyle({
      transform: "translateY(32px)",
    })
    expect(sectionOverlayOf("Recent")).toHaveStyle({
      transform: "translateY(64px)",
    })
    vi.unstubAllGlobals()
  })

  it("浮层不改变滚动总高度并保留底部边界", () => {
    virtuaCtl.itemSizes = [44, 36, 30]
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    const initialScrollSize = virtuaCtl.handle?.scrollSize
    const expectedScrollSize = virtuaCtl.rowKinds.reduce(
      (total, _, index) => total + virtuaCtl.sizeFor(index),
      0
    )
    expect(initialScrollSize).toBe(expectedScrollSize)

    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    act(() => {
      virtuaCtl.scrollOffset = expectedScrollSize - 1
      virtuaCtl.onScroll?.(virtuaCtl.scrollOffset)
    })

    const recentButtons = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Recent")
    expect(recentButtons).toHaveLength(2)
    expect(sectionOverlayOf("Recent")).toHaveStyle({
      transform: "translateY(64px)",
    })
    expect(virtuaCtl.handle?.scrollSize).toBe(initialScrollSize)
    vi.unstubAllGlobals()
  })

  it("段落浮层存在时文件夹浮层位于段落条下方", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    virtuaCtl.scrollOffset = 40
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )

    const sectionButtons = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Folders")
    const folderButtons = document.querySelectorAll('[data-folder-id="1"]')
    expect(sectionButtons).toHaveLength(2)
    expect(folderButtons).toHaveLength(2)
    const sectionOverlay = sectionButtons[1].closest(
      "[data-sticky-section], [data-sticky-folder]"
    )
    const folderOverlay = folderButtons[1].closest(
      "[data-sticky-section], [data-sticky-folder]"
    )
    expect(sectionOverlay).not.toBeNull()
    expect(folderOverlay).not.toBeNull()
    expect(
      Boolean(
        folderOverlay!.compareDocumentPosition(sectionOverlay!) &
        Node.DOCUMENT_POSITION_FOLLOWING
      )
    ).toBe(true)
    expect(folderOverlay).toHaveStyle({ transform: "translateY(32px)" })
  })

  it("段落交界仅推顶栈末标题且文件夹层独立保持总槽位", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    const nextSectionIndex = virtuaCtl.rowKinds.findIndex(
      (kind, index) => index > 0 && kind === "section"
    )
    expect(nextSectionIndex).toBeGreaterThan(0)
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    act(() => {
      virtuaCtl.scrollOffset = virtuaCtl.offsetFor(nextSectionIndex) - 4
      virtuaCtl.onScroll?.(virtuaCtl.scrollOffset)
    })

    const sectionButtons = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Folders")
    const folderButtons = document.querySelectorAll('[data-folder-id="2"]')
    expect(
      sectionButtons[1].closest("[data-sticky-section], [data-sticky-folder]")
    ).toHaveStyle({
      transform: "translateY(0px)",
    })
    expect(
      folderButtons[1].closest("[data-sticky-section], [data-sticky-folder]")
    ).toHaveStyle({
      transform: "translateY(64px)",
    })
    vi.unstubAllGlobals()
  })

  it("没有文件夹行时段落仍可吸顶", () => {
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [],
      conversations: [conv(31, 99, { kind: "chat" })],
    })
    virtuaCtl.itemSizes = Array(20).fill(32)
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    const chatIndex = virtuaCtl.rowSections.findIndex(
      (section) => section === "chats"
    )
    expect(chatIndex).toBeGreaterThanOrEqual(0)
    const targetIndex = chatIndex
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    act(() => {
      virtuaCtl.scrollOffset = virtuaCtl.offsetFor(targetIndex) + 20
      virtuaCtl.onScroll?.(virtuaCtl.scrollOffset)
    })
    const chatButtons = Array.from(document.querySelectorAll("button")).filter(
      (button) => button.textContent === "Chat"
    )
    expect(chatButtons).toHaveLength(2)
    vi.unstubAllGlobals()
  })

  it("折叠段落仍保留标题吸顶", () => {
    localStorage.setItem(
      "workspace:sidebar-section-collapsed",
      JSON.stringify({ folders: true })
    )
    virtuaCtl.itemSizes = Array(20).fill(32)
    virtuaCtl.scrollOffset = 20
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    const collapsedFolders = Array.from(
      document.querySelectorAll("button")
    ).filter((button) => button.textContent === "Folders")
    expect(collapsedFolders).toHaveLength(2)
    act(() => fireEvent.click(collapsedFolders[1]))
    expect(
      Array.from(document.querySelectorAll("button")).find(
        (button) =>
          button.textContent === "Folders" &&
          !button.closest('[aria-hidden="true"]')
      )
    ).toHaveAttribute("aria-expanded", "true")
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()
  })

  it("空段落仍保留标题吸顶", () => {
    useAppWorkspaceStore.setState({
      conversations: [],
    })
    virtuaCtl.itemSizes = Array(20).fill(32)
    virtuaCtl.scrollOffset = 20
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          sectionOrder={["folders", "chats", "recent", "assistants"]}
        />
      </NextIntlClientProvider>
    )
    const folders = Array.from(document.querySelectorAll("button")).filter(
      (button) => button.textContent === "Folders"
    )
    expect(folders).toHaveLength(2)
    act(() => fireEvent.click(folders[1]))
    expect(
      Array.from(document.querySelectorAll("button")).find(
        (button) =>
          button.textContent === "Folders" &&
          !button.closest('[aria-hidden="true"]')
      )
    ).toHaveAttribute("aria-expanded", "false")
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()
  })

  it("段落浮层标题点击只切换当前段落", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    virtuaCtl.scrollOffset = 20 // 滚过段落标题条，段落浮层已出现
    renderSticky()

    expect(headerCount(1)).toBe(1)
    const before = accessibleTitle("Folders")
    expect(
      before?.closest("[data-sticky-section], [data-sticky-folder]")
    ).not.toBeNull()
    expect(before).toHaveAttribute("aria-expanded", "true")

    act(() => fireEvent.click(before!))
    // 段落折叠：该段正文行消失，但段落浮层仍在，展开状态切换到 false。
    expect(headerCount(1)).toBe(0)
    const collapsed = accessibleTitle("Folders")
    expect(
      collapsed?.closest("[data-sticky-section], [data-sticky-folder]")
    ).not.toBeNull()
    expect(collapsed).toHaveAttribute("aria-expanded", "false")
    // 段落折叠不触发文件夹浮层那种「回滚到标题」的 scrollToIndex。
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()

    act(() => fireEvent.click(collapsed!))
    // 再次点击恢复展开，正文行回来，仍无新增滚动。
    expect(headerCount(1)).toBe(1)
    expect(accessibleTitle("Folders")).toHaveAttribute("aria-expanded", "true")
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()
  })

  it("文件夹浮层保留折叠后定位，段落浮层点击不触发滚动", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    virtuaCtl.scrollOffset = 130 // 文件夹 2 浮层可见
    renderSticky()

    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    try {
      const folderHeaders = document.querySelectorAll('[data-folder-id="2"]')
      expect(folderHeaders).toHaveLength(2)
      // 文件夹浮层点击仍走既有路径：折叠后定位到文件夹标题（扁平索引 4）。
      act(() => fireEvent.click(folderHeaders[1] as HTMLElement))
      expect(virtuaCtl.scrollToIndex).toHaveBeenCalledWith(
        4,
        expect.objectContaining({ align: "start" })
      )

      // 段落浮层不接同一条回调链：只切换展开状态，不调用 scrollToIndex。
      virtuaCtl.scrollToIndex.mockClear()
      act(() => {
        virtuaCtl.scrollOffset = 20
        virtuaCtl.onScroll?.(20)
      })
      const sectionTitle = accessibleTitle("Folders")
      expect(
        sectionTitle?.closest("[data-sticky-section], [data-sticky-folder]")
      ).not.toBeNull()
      act(() => fireEvent.click(sectionTitle!))
      expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("文件夹段落浮层保留四个操作按钮", () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    virtuaCtl.scrollOffset = 40
    renderSticky()

    const overlay = sectionOverlayOf("Folders")
    expect(overlay).not.toBeNull()
    const labels = [
      "New group",
      "Import local sessions",
      "Clone Repository",
      "Open Folder",
    ]
    for (const label of labels) {
      // 浮层与真实行各有一个按钮，但只有浮层副本不在 aria-hidden 子树里。
      const all = screen.getAllByLabelText(label)
      expect(all).toHaveLength(2)
      expect(
        all.filter((el) => el.closest('[aria-hidden="true"]') !== null)
      ).toHaveLength(1)
      expect(within(overlay!).getByLabelText(label)).toBeInTheDocument()
      expect(screen.getAllByRole("button", { name: label })).toHaveLength(1)
    }

    // 依次点击四个按钮，断言各自走现有处理链路。新建分组放在最后，避免模态
    // 对话框把列表从可访问树里隐藏后影响前面的按钮查询。
    act(() =>
      fireEvent.click(within(overlay!).getByLabelText("Import local sessions"))
    )
    expect(apiCtl.openImportSessionsWindow).toHaveBeenCalledTimes(1)
    act(() =>
      fireEvent.click(within(overlay!).getByLabelText("Clone Repository"))
    )
    expect(dialogCtl.cloneOpen).toBe(true)
    act(() => fireEvent.click(within(overlay!).getByLabelText("Open Folder")))
    expect(dialogCtl.browserOpen).toBe(true)
    act(() => fireEvent.click(within(overlay!).getByLabelText("New group")))
    expect(
      screen.getByText(enMessages.Folder.sidebar.folderGroup.newGroupTitle)
    ).toBeInTheDocument()

    // 四个按钮都是切换按钮的兄弟节点：段落展开状态与持久化都没有变化。
    expect(
      localStorage.getItem("workspace:sidebar-section-collapsed")
    ).toBeNull()
    // 模态对话框会把列表从可访问树上隐藏，因此这里直接按浮层节点取标题。
    const overlayTitle = Array.from(document.querySelectorAll("button")).find(
      (button) =>
        button.textContent === "Folders" &&
        button.closest("[data-sticky-section], [data-sticky-folder]") !== null
    )
    expect(overlayTitle).toHaveAttribute("aria-expanded", "true")
  })

  it("聊天和最近浮层保留新建与过滤操作", async () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    renderSticky()

    // 聊天段落浮层：保留新建聊天入口。
    const chatsIndex = virtuaCtl.rowSections.findIndex((s) => s === "chats")
    await scrollToOffset(virtuaCtl.offsetFor(chatsIndex) + 20)
    const chatsOverlay = sectionOverlayOf("Chat")
    expect(chatsOverlay).not.toBeNull()
    expect(within(chatsOverlay!).getByLabelText("New chat")).toBeInTheDocument()
    fireEvent.click(within(chatsOverlay!).getByLabelText("New chat"))
    expect(stableTabFns.openChatModeTab).toHaveBeenCalledTimes(1)

    // 最近段落浮层：保留新建会话入口与过滤菜单。
    const recentIndex = virtuaCtl.rowSections.findIndex((s) => s === "recent")
    await scrollToOffset(virtuaCtl.offsetFor(recentIndex) + 20)
    const recentOverlay = sectionOverlayOf("Recent")
    expect(recentOverlay).not.toBeNull()
    expect(
      within(recentOverlay!).getByLabelText("New Conversation")
    ).toBeInTheDocument()
    fireEvent.click(within(recentOverlay!).getByLabelText("New Conversation"))
    expect(
      within(recentOverlay!).getByLabelText("New Conversation")
    ).toBeInTheDocument()
    const trigger = within(recentOverlay!).getByLabelText("Show in Recent: All")

    // 从浮层菜单选择 Chat：走既有过滤回调与持久化，浮层保持在原位。
    await settleMenu()
    pressMenu(trigger)
    await settleMenu()
    const option = Array.from(
      document.querySelectorAll('[role="menuitemradio"]')
    ).find((el) => el.textContent === "Chat")
    expect(option).toBeDefined()
    pressMenu(option!)
    await settleMenu()
    expect(localStorage.getItem("workspace:sidebar-recent-filter")).toBe(
      "chats"
    )
    const nextOverlay = sectionOverlayOf("Recent")
    expect(nextOverlay).not.toBeNull()
    expect(
      within(nextOverlay!).getByLabelText("Show in Recent: Chat")
    ).toBeInTheDocument()
  })

  it("浮层标题可通过键盘激活并保留无障碍状态", async () => {
    const user = userEvent.setup({ pointerEventsCheck: 0 })
    virtuaCtl.itemSizes = Array(30).fill(32)
    virtuaCtl.scrollOffset = 20
    renderSticky()

    // 浮层出现时，真实行 inert + aria-hidden，浮层是唯一可访问入口。
    const realTitle = Array.from(document.querySelectorAll("button")).find(
      (button) =>
        button.textContent === "Folders" &&
        button.closest('[aria-hidden="true"]') !== null
    )
    expect(realTitle).toBeDefined()
    expect(realTitle?.closest("[inert]")).not.toBeNull()
    expect(screen.getAllByRole("button", { name: "Folders" })).toHaveLength(1)

    const overlayTitle = accessibleTitle("Folders")!
    overlayTitle.focus()
    expect(overlayTitle).toHaveFocus()
    await user.keyboard("{Enter}")
    // 键盘激活与鼠标点击得到相同的折叠状态。
    expect(accessibleTitle("Folders")).toHaveAttribute("aria-expanded", "false")
    expect(headerCount(1)).toBe(0)
    expect(screen.getAllByRole("button", { name: "Folders" })).toHaveLength(1)

    accessibleTitle("Folders")!.focus()
    await user.keyboard("{Enter}")
    expect(accessibleTitle("Folders")).toHaveAttribute("aria-expanded", "true")
    expect(headerCount(1)).toBe(1)
  })

  it("最近隐藏时不参与段落候选", async () => {
    virtuaCtl.itemSizes = Array(30).fill(32)
    const view = renderSticky(false)
    expect(virtuaCtl.rowSections).not.toContain("recent")
    expect(screen.queryByText("Recent")).toBeNull()

    // 滚到底部也不会凭空出现最近浮层。
    await scrollToOffset(virtuaCtl.offsetFor(virtuaCtl.rowKinds.length - 1))
    expect(screen.queryByText("Recent")).toBeNull()

    // 重新开启后按真实行恢复：段落候选集合与浮层都回来。
    view.rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" showRecent />
      </NextIntlClientProvider>
    )
    expect(virtuaCtl.rowSections).toContain("recent")
    const recentIndex = virtuaCtl.rowSections.findIndex((s) => s === "recent")
    await scrollToOffset(virtuaCtl.offsetFor(recentIndex) + 20)
    // 真实行（已抑制）与浮层副本各一份，可访问入口只有一个。
    expect(screen.getAllByText("Recent")).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: "Recent" })).toHaveLength(1)
  })

  it("浮层是滚动区域兄弟节点且不改变底部边界", () => {
    virtuaCtl.itemSizes = [44, 32, 32]
    virtuaCtl.scrollOffset = 60 // 段落浮层与文件夹 1 浮层同时可见
    renderSticky()

    const scrollArea = document.querySelector(
      "[data-sidebar-scroll-area]"
    ) as HTMLElement
    const content = document.querySelector(
      "[data-virtua-content]"
    ) as HTMLElement
    const sectionOverlay = sectionOverlayOf("Folders")
    const folderOverlay = Array.from(
      document.querySelectorAll('[data-folder-id="1"]')
    )[1]?.closest(
      "[data-sticky-section], [data-sticky-folder]"
    ) as HTMLElement | null
    expect(sectionOverlay).not.toBeNull()
    expect(folderOverlay).not.toBeNull()

    // 浮层不在虚拟列表内容流里，只作为 ScrollArea 的兄弟覆盖节点存在。
    expect(content.contains(sectionOverlay)).toBe(false)
    expect(content.contains(folderOverlay)).toBe(false)
    expect(scrollArea.contains(sectionOverlay)).toBe(false)
    expect(sectionOverlay!.parentElement).toBe(scrollArea.parentElement)
    expect(folderOverlay!.parentElement).toBe(scrollArea.parentElement)

    // 滚动区域的内边距没有为吸顶新增顶部占位。
    expect(scrollArea.className).toContain("pb-1.5")
    expect(scrollArea.className).not.toMatch(/(^|\s)pt-/)
    expect(scrollArea.className).not.toMatch(/(^|\s)py-/)

    // 底部边界：虚拟列表总滚动高度等于受控行高总和，浮层出现也不改变。
    const expectedScrollSize = virtuaCtl.rowKinds.reduce(
      (total, _, index) => total + virtuaCtl.sizeFor(index),
      0
    )
    expect(virtuaCtl.handle?.scrollSize).toBe(expectedScrollSize)
  })

  it("hides the overlay at the top of the list", () => {
    virtuaCtl.scrollOffset = 0
    render(tree())
    // Only the real in-list header exists for each folder.
    expect(headerCount(1)).toBe(1)
    expect(headerCount(2)).toBe(1)
  })

  it("shows a sticky overlay for the folder scrolled through", () => {
    virtuaCtl.scrollOffset = 40 // past F1's header (offset 0), inside conv 11
    render(tree())
    // Folder 1 header is duplicated in the DOM (in-list + overlay); folder 2 is
    // not.
    expect(headerCount(1)).toBe(2)
    expect(headerCount(2)).toBe(1)
    // Only one of the two is accessible: the in-list copy is suppressed
    // (inert + aria-hidden) so the overlay is the sole tab stop / announcement.
    const f1 = document.querySelectorAll('[data-folder-id="1"]')
    expect(
      (f1[0] as HTMLElement).closest('[aria-hidden="true"]')
    ).not.toBeNull()
    expect((f1[1] as HTMLElement).closest('[aria-hidden="true"]')).toBeNull()
    // The accessible (overlay) toggle exposes its expanded state to AT.
    expect((f1[1] as HTMLElement).getAttribute("aria-expanded")).toBe("true")
  })

  it("tracks the active folder as the scroll moves into the next folder", () => {
    virtuaCtl.scrollOffset = 130 // inside folder 2 (F2 header at offset 96)
    render(tree())
    expect(headerCount(1)).toBe(1)
    expect(headerCount(2)).toBe(2)
  })

  it("collapses from the overlay and scrolls the folder header to the top", () => {
    // rAF runs synchronously so the deferred scrollToIndex is observable.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 0
    })
    try {
      virtuaCtl.scrollOffset = 130 // overlay shows folder 2
      render(tree())
      const headers = document.querySelectorAll('[data-folder-id="2"]')
      expect(headers.length).toBe(2)
      // headers[1] is the overlay copy (rendered after ScrollArea in DOM order).
      act(() => {
        fireEvent.click(headers[1] as HTMLElement)
      })
      // The folder collapsed (its conversation rows are gone).
      expect(document.body.textContent).not.toContain("conv-21")
      // The "Folders" section header occupies flat index 0, so folder 2's header
      // is flat index 4 → scrolled to the top, instant.
      expect(virtuaCtl.scrollToIndex).toHaveBeenCalledWith(
        4,
        expect.objectContaining({ align: "start" })
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("hides the overlay while a folder drag is in progress", () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
    try {
      virtuaCtl.scrollOffset = 40 // overlay shows folder 1
      render(tree())
      expect(headerCount(1)).toBe(2) // suppressed in-list + overlay
      // Drag a NON-sticky folder (folder 2) from its in-list header — folder 1's
      // in-list header is inert while its overlay is showing, and the overlay
      // itself has no drag grip.
      const grip = (
        document.querySelector('[data-folder-id="2"]') as HTMLElement
      ).parentElement as HTMLElement
      act(() => firePointer(grip, "pointerdown", { clientY: 100 }))
      const sectionButtons = Array.from(
        document.querySelectorAll("button")
      ).filter((button) => button.textContent === "Folders")
      expect(sectionButtons).toHaveLength(2)
      act(() => firePointer(window, "pointermove", { clientY: 120 })) // cross 6px
      // 拖拽面板只显示文件夹目标，段落浮层和文件夹浮层都应消失。
      expect(
        Array.from(document.querySelectorAll("button")).filter(
          (button) => button.textContent === "Folders"
        )
      ).toHaveLength(0)
      expect(headerCount(1)).toBe(1)
      act(() => firePointer(window, "pointercancel", { clientY: 120 }))
    } finally {
      rectSpy.mockRestore()
    }
  })

  it("拖拽开始时同时隐藏两个浮层，取消后按当前位置恢复", () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 200,
        width: 200,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect)
    try {
      virtuaCtl.itemSizes = Array(30).fill(32)
      virtuaCtl.scrollOffset = 40 // 段落浮层与文件夹 1 浮层同时可见
      renderSticky()
      expect(sectionOverlayOf("Folders")).not.toBeNull()
      expect(headerCount(1)).toBe(2)

      // 拖拽非当前吸顶的文件夹 2（文件夹 1 的真实行已被浮层抑制）。
      const grip = (
        document.querySelector('[data-folder-id="2"]') as HTMLElement
      ).parentElement as HTMLElement
      act(() => firePointer(grip, "pointerdown", { clientY: 100 }))
      act(() => firePointer(window, "pointermove", { clientY: 120 }))
      // 拖拽面替代虚拟列表期间，两个浮层都不渲染。
      expect(sectionOverlayOf("Folders")).toBeNull()
      expect(headerCount(1)).toBe(1)

      act(() => firePointer(window, "pointercancel", { clientY: 120 }))
      // 取消拖拽后按当前滚动位置恢复两个浮层。
      expect(sectionOverlayOf("Folders")).not.toBeNull()
      expect(headerCount(1)).toBe(2)
    } finally {
      rectSpy.mockRestore()
    }
  })
})

describe("SidebarConversationList — scrollToActive across a worktree merge", () => {
  const EXPANDED_KEY = "workspace:sidebar-folder-expanded"

  beforeEach(() => {
    // Root folder 1 + worktree child folder 2 (parent_id = 1), one conversation
    // in each. Select the worktree conversation via the active tab.
    const folders = [folder(1, "Root"), folder(2, "Worktree", 1)]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2)],
    })
    store.activeTabId = "tab-21"
    store.tabSpec = [
      {
        id: "tab-21",
        conversationId: 21,
        agentType: "claude_code",
        folderId: 2,
        title: "conv-21",
        isPinned: false,
      },
    ]
    // Collapse the parent (root) group so the merged worktree row is initially
    // absent from the flat model.
    localStorage.setItem(EXPANDED_KEY, JSON.stringify({ 1: false }))
  })

  afterEach(() => {
    localStorage.removeItem(EXPANDED_KEY)
  })

  it("expands the parent group to reveal and scroll to a merged worktree conversation", () => {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" ref={ref} />
      </NextIntlClientProvider>
    )

    // Parent collapsed → the worktree row is not in the flat model, so no scroll
    // can resolve yet.
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()

    act(() => {
      ref.current?.scrollToActive()
    })

    // The fix resolves the *display group* (parent folder 1), expands it, and the
    // deferred scroll then finds the worktree row. Pre-fix this stayed at 0
    // because it checked/expanded the child folder id (2) — never a rendered
    // group — so the row never entered the flat model.
    expect(virtuaCtl.scrollToIndex).toHaveBeenCalled()
  })
})

describe("SidebarConversationList — folder ⋯ opens the same menu as right-click", () => {
  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  it("opens the folder context menu via the ⋯ button — no right-click needed", () => {
    render(tree())
    // Closed: Radix mounts the menu content lazily, so its items aren't present.
    expect(document.body.textContent).not.toContain("Manage conversations")

    // The ⋯ button dispatches a synthetic `contextmenu` event that bubbles to the
    // same <ContextMenuTrigger> the right-click uses — single source of truth.
    const moreBtn = document.querySelector('[aria-label="More options"]')
    expect(moreBtn).not.toBeNull()
    act(() => {
      fireEvent.click(moreBtn as HTMLElement)
    })

    // The identical menu is now open — assert a label unique to the folder menu.
    expect(document.body.textContent).toContain("Manage conversations")
  })
})

describe("SidebarConversationList — worktree grouping (Show worktrees)", () => {
  // A repo (folder 1) with two conversations, plus a worktree child (folder 2,
  // branch "feature-x") holding one conversation.
  const wtHarness: { rerender: () => void } = { rerender: () => {} }
  function WtHarness({ showWorktrees }: { showWorktrees: boolean }) {
    const [, setTick] = useState(0)
    useEffect(() => {
      wtHarness.rerender = () => setTick((n) => n + 1)
    }, [])
    return (
      <SidebarConversationList
        showCompleted
        showWorktrees={showWorktrees}
        sortMode="created"
      />
    )
  }
  function wtTree(showWorktrees: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <WtHarness showWorktrees={showWorktrees} />
      </NextIntlClientProvider>
    )
  }

  function folderHeaderIds(): number[] {
    return Array.from(document.querySelectorAll("[data-folder-id]")).map((el) =>
      Number(el.getAttribute("data-folder-id"))
    )
  }

  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    probes.root = 0
    const wt = {
      ...folder(2, "wt-feature", 1),
      git_branch: "feature-x",
    } as unknown as FolderDetail
    const folders = [folder(1, "Repo"), wt]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(12, 1), conv(21, 2)],
      // The container's live HEAD, which labels its "root" sub-group. `gitHeads`
      // has to be seeded too: it — not `branches` — is what makes the list's
      // `ensureGitHead` call short-circuit, and without it every render here
      // would fire a real transport read.
      branches: new Map([[1, "main"]]),
      gitHeads: new Map([
        [
          1,
          {
            is_repo: true,
            branch: "main",
            detached: false,
            short_sha: "abc1234",
          },
        ],
      ]),
    })
  })

  it("merges worktree conversations flat under the parent when off", () => {
    render(wtTree(false))
    // Only the repo gets a header; the worktree child is hidden and its
    // conversation is merged into the repo bucket — no container/root split.
    expect(folderHeaderIds()).toEqual([1])
    const text = document.body.textContent ?? ""
    expect(text).toContain("conv-11")
    expect(text).toContain("conv-12")
    expect(text).toContain("conv-21")
    // No worktree header → no branch label; no root sub-group (probes.root===0,
    // the unambiguous check — the "root" label is a generic word to match on).
    expect(text).not.toContain("feature-x")
    expect(probes.root).toBe(0)
  })

  it("splits the repo into a container + root sub-group + worktree sub-group when on", () => {
    render(wtTree(true))
    // Container header (repo id 1) → root sub-group header (also repo id 1, its
    // own sessions) → worktree header (id 2). The repo id appears twice: the
    // container and its root sub-group both carry it.
    expect(folderHeaderIds()).toEqual([1, 1, 2])
    const text = document.body.textContent ?? ""
    // Order: container "Repo" → "root" sub-group + its own convs → worktree
    // branch "feature-x" + the worktree's conv.
    const iRoot = text.indexOf("root")
    const iRepoConv = text.indexOf("conv-11")
    const iBranch = text.indexOf("feature-x")
    const iWtConv = text.indexOf("conv-21")
    expect(iRoot).toBeGreaterThanOrEqual(0)
    expect(iRepoConv).toBeGreaterThan(iRoot)
    expect(iBranch).toBeGreaterThan(iRepoConv)
    expect(iWtConv).toBeGreaterThan(iBranch)
    // Exactly one container header (FolderOpen) + one root sub-group (FolderRoot).
    expect(probes.folder).toBe(1)
    expect(probes.root).toBe(1)
  })

  it("labels the root sub-group with the container's live branch", () => {
    render(wtTree(true))
    // The main worktree's branch, in the same `branch [ name ]` shape the
    // worktree sibling below it uses — so the subtree reads as one column of
    // branches rather than one anonymous "root" above a list of them.
    expect(document.body.textContent).toContain("main [ root ]")
  })

  it("falls back to a bare 'root' when the container's HEAD is unknown", () => {
    // Detached HEAD, a non-repo, or simply not resolved yet. The label degrades
    // to the plain word rather than rendering empty brackets.
    useAppWorkspaceStore.setState({
      branches: new Map([[1, null]]),
      gitHeads: new Map([
        [1, { is_repo: true, branch: null, detached: true, short_sha: "abc" }],
      ]),
    })
    render(wtTree(true))
    const text = document.body.textContent ?? ""
    expect(text).not.toContain("[ root ]")
    // Still present as its own sub-group — this is a label fallback, not a
    // missing row (the glyph probe is the unambiguous check).
    expect(probes.root).toBe(1)
  })

  it("collapsing the root sub-group hides the repo's own sessions but keeps the worktree", () => {
    render(wtTree(true))
    expect(document.body.textContent).toContain("conv-11")

    // Toggle the root sub-group header (the SECOND data-folder-id=1 button, after
    // the container). Its own sessions collapse; the worktree stays visible.
    const repoHeaders = document.querySelectorAll('[data-folder-id="1"]')
    expect(repoHeaders).toHaveLength(2)
    act(() => {
      fireEvent.click(repoHeaders[1] as HTMLElement)
    })

    const text = document.body.textContent ?? ""
    expect(text).not.toContain("conv-11")
    expect(text).not.toContain("conv-12")
    // The worktree sub-group is untouched.
    expect(text).toContain("feature-x")
    expect(text).toContain("conv-21")
  })

  it("labels a worktree sub-group `branch [ directory ]`", () => {
    // What a worktree registered through `open_worktree_folder_core` looks like:
    // the alias was seeded with the branch it was created on. `git_branch` on the
    // folder row is never written by the folder flow, so without the alias every
    // worktree fell back to its (long, derived) directory name alone.
    const cur = useAppWorkspaceStore.getState()
    const aliased = cur.allFolders.map((f) =>
      f.id === 2
        ? ({
            ...f,
            git_branch: null,
            alias: "feature-x",
          } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({ folders: aliased, allFolders: aliased })
    render(wtTree(true))

    // Same two-part label a repo header renders: what the worktree IS in front,
    // where it lives on disk bracketed behind it.
    expect(document.body.textContent ?? "").toContain(
      "feature-x [ wt-feature ]"
    )
  })

  it("leaves a worktree with no branch or alias on its bare directory name", () => {
    const cur = useAppWorkspaceStore.getState()
    const bare = cur.allFolders.map((f) =>
      f.id === 2
        ? ({ ...f, git_branch: null, alias: null } as unknown as FolderDetail)
        : f
    )
    useAppWorkspaceStore.setState({ folders: bare, allFolders: bare })
    render(wtTree(true))

    const text = document.body.textContent ?? ""
    expect(text).toContain("wt-feature")
    // No alias to lead with, so no empty brackets trailing the name either.
    expect(text).not.toContain("[ wt-feature ]")
  })

  it("空 worktree 保留标题，不显示提示或占用虚拟列表行", () => {
    const wtEmpty = {
      ...folder(3, "wt-empty", 1),
      git_branch: "feature-y",
    } as unknown as FolderDetail
    const cur = useAppWorkspaceStore.getState()
    useAppWorkspaceStore.setState({
      folders: [...cur.folders, wtEmpty],
      allFolders: [...cur.allFolders, wtEmpty],
    })
    render(wtTree(true))

    expect(document.querySelector('[data-folder-id="3"]')).not.toBeNull()
    expect(
      screen.queryByText(enMessages.Folder.sidebar.emptyFolderHint)
    ).toBeNull()
    expect(virtuaCtl.rowKinds).not.toContain("empty")
  })

  it("keeps the single-status-event budget (1 card, 0 headers) with worktrees on", () => {
    render(wtTree(true))
    // Initial mount: all three conversations render a card.
    expect(probes.card).toBe(3)

    // Replace exactly the worktree's conversation (conv 21) with a new object;
    // every other summary keeps its identity (mirrors updateConversationLocal).
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 21)
    next[idx] = { ...next[idx], status: "completed" }

    probes.card = 0
    probes.folder = 0
    probes.root = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    act(() => wtHarness.rerender())

    // Only the changed card re-renders; the container header AND the root
    // sub-group header (both keyed off `folders`, unchanged by a status event)
    // bail out, so the container split costs nothing extra per event. (The
    // worktree header shares the same memo + folder-derived props, so 0 root/
    // folder re-renders is sufficient evidence it bails too.)
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
    expect(probes.root).toBe(0)
  })

  describe("while tabs follow the folder", () => {
    beforeEach(() => resetFolderTabsStore())
    afterEach(() => resetFolderTabsStore())

    // The container's header and its root row both carry the repo's id; the
    // worktree's header carries its own.
    const containerHeader = () =>
      document.querySelectorAll<HTMLElement>('[data-folder-id="1"]')[0]!
    const rootHeader = () =>
      document.querySelectorAll<HTMLElement>('[data-folder-id="1"]')[1]
    const worktreeHeader = () =>
      document.querySelector<HTMLElement>('[data-folder-id="2"]')
    const marked = (header: HTMLElement | null | undefined) =>
      header?.parentElement?.hasAttribute("data-scope-selected") ?? false

    it("marks the root row, not the container above it, for the repo's own scope", () => {
      act(() => {
        useFolderTabsStore.setState({ enabled: true, scope: 1 })
      })
      render(wtTree(true))
      expect(marked(rootHeader())).toBe(true)
      expect(rootHeader()).toHaveAttribute("aria-current", "true")
      expect(marked(containerHeader())).toBe(false)
      expect(containerHeader()).not.toHaveAttribute("aria-current")

      act(() => {
        fireEvent.click(worktreeHeader()!)
      })
      expect(useFolderTabsStore.getState().scope).toBe(2)
      expect(marked(worktreeHeader())).toBe(true)
      expect(marked(rootHeader())).toBe(false)
      // Selecting the container still selects its main worktree — the root
      // row — and the container stays unmarked.
      act(() => {
        fireEvent.click(containerHeader())
      })
      expect(useFolderTabsStore.getState().scope).toBe(1)
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
      expect(marked(worktreeHeader())).toBe(false)

      act(() => {
        fireEvent.click(rootHeader()!)
      })
      expect(useFolderTabsStore.getState().scope).toBe(1)
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
    })

    it("marks a folded container for the scope folded away inside it", () => {
      act(() => {
        useFolderTabsStore.setState({ enabled: true, scope: 2 })
      })
      render(wtTree(true))
      expect(marked(containerHeader())).toBe(false)
      // Fold the container: its disclosure button sits right after its row
      // button.
      act(() => {
        fireEvent.click(containerHeader().nextElementSibling as HTMLElement)
      })
      expect(worktreeHeader()).toBeNull()
      expect(rootHeader()).toBeUndefined()
      expect(marked(containerHeader())).toBe(true)

      act(() => {
        useFolderTabsStore.setState({ scope: 1 })
      })
      expect(marked(containerHeader())).toBe(true)
      act(() => {
        useFolderTabsStore.setState({ scope: "global" })
      })
      expect(marked(containerHeader())).toBe(false)

      // Unfolded, the rows that show the scopes take the mark back.
      act(() => {
        fireEvent.click(containerHeader().nextElementSibling as HTMLElement)
      })
      act(() => {
        useFolderTabsStore.setState({ scope: 1 })
      })
      expect(marked(rootHeader())).toBe(true)
      expect(marked(containerHeader())).toBe(false)
    })
  })
})

describe("SidebarConversationList — assistants' conversations", () => {
  function assistantTree(showAssistant: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showAssistant={showAssistant}
          showRecent
          sortMode="created"
        />
      </NextIntlClientProvider>
    )
  }

  beforeEach(() => {
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        conv(12, 1, { source: "personal_agent" }),
        conv(13, 1, {
          source: "personal_agent",
          pinned_at: new Date(FIXED).toISOString(),
        }),
      ],
    })
  })

  it("leaves them out of every section unless asked for, pinned ones too", () => {
    render(assistantTree(false))
    // The owner's own: under its folder and in Recent.
    expect(screen.getAllByText("conv-11")).toHaveLength(2)
    expect(screen.queryByText("conv-12")).toBeNull()
    expect(screen.queryByText("conv-13")).toBeNull()
  })

  it("lists them like any other when asked for", () => {
    render(assistantTree(true))
    expect(screen.getAllByText("conv-12")).toHaveLength(2)
    // Pinned: in Pinned, and only there.
    expect(screen.getAllByText("conv-13")).toHaveLength(1)
  })

  // 本分支有意移除了空文件夹提示行（9ef0d7556），所以"算空"不再由提示文案体现；
  // 这里钉住的是它实际给出的结果：文件夹标题仍在，会话一条都不出现。
  it("hides a folder holding only theirs while they are hidden", () => {
    useAppWorkspaceStore.setState({
      conversations: [conv(12, 1, { source: "personal_agent" })],
    })
    render(assistantTree(false))
    expect(document.querySelector('[data-folder-id="1"]')).not.toBeNull()
    expect(screen.queryByText("conv-12")).toBeNull()
    expect(document.querySelectorAll("[data-conversation-id]")).toHaveLength(0)
    expect(
      screen.queryByText(enMessages.Folder.sidebar.noUnfinishedConversations)
    ).toBeNull()
  })
})

describe("SidebarConversationList — Recent section", () => {
  function recentTree(showRecent: boolean) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent={showRecent}
          sortMode="created"
        />
      </NextIntlClientProvider>
    )
  }

  const RECENT = enMessages.Folder.sidebar.sectionRecent

  beforeEach(() => {
    probes.card = 0
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1),
        // A folderless chat-mode conversation and a conversation whose folder
        // is NOT open — Recent must take the first and drop the second.
        conv(12, 99, { kind: "chat" }),
        conv(13, 42),
      ],
    })
  })

  it("renders nothing for the section when showRecent is off", () => {
    render(recentTree(false))
    expect(document.body.textContent).not.toContain(RECENT)
    // Each conversation renders exactly one card (no Recent duplicates).
    expect(probes.card).toBe(2)
  })

  it("lists folder and chat conversations together, without duplicate React keys", () => {
    // A duplicated key would make React drop one of the two rows and log an
    // error; assert on the console as well as the card count.
    const errors: unknown[][] = []
    const spy = vi
      .spyOn(console, "error")
      .mockImplementation((...args: unknown[]) => {
        errors.push(args)
      })
    try {
      render(recentTree(true))
      // 2 reachable conversations × (canonical row + Recent row) = 4 cards.
      expect(probes.card).toBe(4)
      expect(errors).toEqual([])
    } finally {
      spy.mockRestore()
    }

    expect(document.body.textContent).toContain(RECENT)
    // conv-13 lives in a folder that is not open, so it is unreachable in the
    // Folders section and must stay out of Recent too.
    expect(document.body.textContent).not.toContain("conv-13")
  })

  it("collapses independently of the other sections", () => {
    render(recentTree(true))
    const header = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === RECENT
    )
    expect(header).toBeTruthy()
    act(() => {
      fireEvent.click(header!)
    })
    // Its rows are gone; the Folders section's copies remain.
    expect(probes.card).toBe(4)
    expect(document.body.textContent).toContain("conv-11")
    expect(
      Array.from(document.querySelectorAll("[data-conversation-id]"))
    ).toHaveLength(2)
  })

  it("orders by last activity even though the sidebar sorts by creation time", () => {
    // The list under test is `sortMode="created"`. conv-11 was created first
    // but touched last; conv-12 is newer but idle. A section called "Recent"
    // must lead with conv-11 and show its activity stamp, not its birth date.
    // Timestamps hang off the real clock: this suite runs on real timers.
    const t0 = Date.now()
    // The collapse test above persists `{recent: true}` into
    // `workspace:sidebar-section-collapsed`, and the list hydrates from it.
    localStorage.clear()
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, {
          created_at: new Date(t0 - 5 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(12, 1, {
          created_at: new Date(t0 - 4 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 3 * MINUTE).toISOString(),
        }),
      ],
    })
    render(recentTree(true))

    // The Folders section emits the canonical copies first (creation order:
    // conv-12 is newer); everything after them is the Recent duplicate, in
    // activity order (conv-11 was touched last). Each row's text is its title
    // followed by its age label: the Folders copies keep their creation age
    // ("4m", "5m"), while the Recent copies read their last activity ("now"
    // for 30s ago, "3m"), so each row's position is explained by what it shows.
    const rows = Array.from(document.querySelectorAll("[data-conv-key]"))
    expect(rows.map((el) => el.textContent)).toEqual([
      "conv-124m",
      "conv-115m",
      "conv-11now",
      "conv-123m",
    ])
  })

  describe("paging", () => {
    // `recentLimit` starts at RECENT_PAGE_SIZE and only ever grew, so a list
    // expanded a few pages deep stayed that way for the rest of the session.
    // These cover the way back out.
    //
    // A literal rather than the constant: ten rows a page is the product
    // decision these assertions pin, so a changed page size has to be a
    // deliberate edit here too.
    const PAGE = 10
    const TOTAL = PAGE + 4

    // Recent duplicates every canonical row, so total cards = canonical + recent
    // slice. Counting the Recent slice alone keeps the assertions readable.
    const recentRowCount = () =>
      Array.from(document.querySelectorAll("[data-conversation-id]")).length -
      TOTAL

    const buttonWithText = (text: string) =>
      Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes(text)
      )
    const resetButton = () =>
      Array.from(document.querySelectorAll("button")).find(
        (b) => b.getAttribute("aria-label") === resetLabel
      )

    const showMoreLabel = (count: number) =>
      enMessages.Folder.sidebar.showMoreRecent.replace("{count}", String(count))
    const resetLabel = enMessages.Folder.sidebar.resetRecentLimit.replace(
      "{count}",
      String(PAGE)
    )

    beforeEach(() => {
      // The collapse test above persists `{recent: true}` into
      // `workspace:sidebar-section-collapsed`, and the list hydrates from it —
      // leave it and this whole section renders collapsed (zero rows).
      localStorage.clear()
      const folders = [folder(1, "Repo")]
      useAppWorkspaceStore.setState({
        folders,
        allFolders: folders,
        // Chat rows, deliberately: these assertions count Recent's slice as
        // "every card minus the canonical ones", which only holds when the
        // canonical section is unpaged. Folders have their own page size (and
        // their own paging tests below), Chat does not.
        conversations: Array.from({ length: TOTAL }, (_, i) =>
          conv(i + 1, 99, { kind: "chat" })
        ),
      })
    })

    it("folds a multi-page list back to the first page", () => {
      render(recentTree(true))
      expect(recentRowCount()).toBe(PAGE)
      // No reset on an untouched first page — there is nothing to fold back.
      expect(resetButton()).toBeUndefined()

      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(TOTAL - PAGE))!)
      })
      expect(recentRowCount()).toBe(TOTAL)

      // Everything is out, so the footer survives as a reset-only row: the
      // "show more" label is gone but the row itself is still the way back.
      expect(buttonWithText(showMoreLabel(0))).toBeUndefined()
      act(() => {
        fireEvent.click(buttonWithText(resetLabel)!)
      })
      expect(recentRowCount()).toBe(PAGE)
    })

    it("offers the reset at the row's right edge while pages remain", () => {
      // 3 pages' worth, so one "show more" click still leaves a remainder and
      // the footer keeps both affordances at once.
      const conversations = Array.from({ length: PAGE * 3 }, (_, i) =>
        conv(i + 1, 99, { kind: "chat" })
      )
      useAppWorkspaceStore.setState({ conversations })
      render(recentTree(true))

      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })
      const recentRows = () =>
        Array.from(document.querySelectorAll("[data-conversation-id]")).length -
        conversations.length
      expect(recentRows()).toBe(PAGE * 2)
      // Still more to reveal…
      expect(buttonWithText(showMoreLabel(PAGE))).toBeDefined()
      // …and the icon-only reset is a SIBLING of the row button, not nested
      // (buttons cannot nest) — so it is reachable on its own.
      const reset = resetButton()
      expect(reset).toBeDefined()
      expect(reset!.querySelector("button")).toBeNull()

      act(() => {
        fireEvent.click(reset!)
      })
      expect(recentRows()).toBe(PAGE)
    })

    it("keeps keyboard focus on the footer through a reset", () => {
      // The icon reset unmounts itself on activation, so without an explicit
      // hand-off focus falls to <body> — a keyboard user lands back at the top
      // of the document. Covers both variants: the icon (which disappears) and
      // the reset-only row (whose button survives as "show more").
      useAppWorkspaceStore.setState({
        conversations: Array.from({ length: PAGE * 3 }, (_, i) =>
          conv(i + 1, 99, { kind: "chat" })
        ),
      })
      render(recentTree(true))
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })

      const icon = resetButton()!
      act(() => {
        icon.focus()
        fireEvent.click(icon)
      })
      expect(document.activeElement).not.toBe(document.body)
      const footer = buttonWithText(showMoreLabel(PAGE * 2))!
      expect(document.activeElement).toBe(footer)

      // Now the reset-only variant: reveal everything, then reset from the row.
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE * 2))!)
      })
      act(() => {
        fireEvent.click(buttonWithText(showMoreLabel(PAGE))!)
      })
      const rowReset = buttonWithText(resetLabel)!
      act(() => {
        rowReset.focus()
        fireEvent.click(rowReset)
      })
      expect(document.activeElement).not.toBe(document.body)
      expect(document.activeElement).toBe(
        buttonWithText(showMoreLabel(PAGE * 2))
      )
    })
  })

  describe("kind filter", () => {
    const FILTER_KEY = "workspace:sidebar-recent-filter"
    const { noRecent, noRecentChats, noRecentFolders } =
      enMessages.Folder.sidebar

    // Cards rendered for one conversation: its canonical row (Folders or
    // Chat), plus a second one while Recent lists it too.
    const cardsFor = (id: number) =>
      document.querySelectorAll(`[data-conversation-id="${id}"]`).length

    // Radix arms its outside-pointer listener in a `setTimeout(0)` and jsdom has
    // no `PointerEvent`, so drive the header menu with real `MouseEvent`s under
    // the pointer-event names (same recipe as sidebar-section-header.test.tsx).
    async function settle() {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
      })
    }
    function press(target: Element) {
      for (const type of ["pointerdown", "pointerup", "click"]) {
        fireEvent(
          target,
          new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 })
        )
      }
    }
    // Open the header menu from the trigger carrying `triggerLabel` and pick
    // the option whose text is `option`.
    async function pick(triggerLabel: string, option: string) {
      await settle()
      press(document.querySelector(`[aria-label="${triggerLabel}"]`)!)
      await settle()
      const item = Array.from(
        document.querySelectorAll('[role="menuitemradio"]')
      ).find((el) => el.textContent === option)
      expect(item).toBeDefined()
      press(item!)
    }

    beforeEach(() => {
      // The collapse test above persists `{recent: true}`; left in place the
      // section renders collapsed, with no rows for a filter to narrow.
      localStorage.clear()
    })

    afterEach(() => {
      // The describes after this one reset only the storage keys they use, so
      // a filter left behind would quietly narrow Recent in all of them.
      localStorage.removeItem(FILTER_KEY)
    })

    it("restores the persisted filter on mount", () => {
      localStorage.setItem(FILTER_KEY, "chats")
      render(recentTree(true))
      // conv-12 (chat) stays in Recent; conv-11 (folder) keeps only its
      // Folders row.
      expect(cardsFor(12)).toBe(2)
      expect(cardsFor(11)).toBe(1)
    })

    it.each([
      // Only a folder conversation left, so "chats" empties Recent…
      { filter: "chats", only: conv(11, 1), hint: noRecentChats },
      // …and only a chat, so "folders" does.
      {
        filter: "folders",
        only: conv(12, 99, { kind: "chat" }),
        hint: noRecentFolders,
      },
    ])(
      "names the $filter filter when it narrows Recent to nothing",
      ({ filter, only, hint }) => {
        localStorage.setItem(FILTER_KEY, filter)
        useAppWorkspaceStore.setState({ conversations: [only] })
        render(recentTree(true))
        const text = document.body.textContent
        expect(text).toContain(hint)
        // Exactly one hint: neither the other filter's nor the unfiltered one.
        for (const other of [noRecent, noRecentChats, noRecentFolders]) {
          if (other !== hint) expect(text).not.toContain(other)
        }
      }
    )

    it("applies, persists and undoes a pick from the header menu", async () => {
      render(recentTree(true))
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(2)

      await pick("Show in Recent: All", "Folders")
      expect(localStorage.getItem(FILTER_KEY)).toBe("folders")
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(1)

      // Back to All from the (now relabelled) trigger: both kinds return.
      await pick("Show in Recent: Folders", "All")
      expect(localStorage.getItem(FILTER_KEY)).toBe("all")
      expect(cardsFor(11)).toBe(2)
      expect(cardsFor(12)).toBe(2)
    })
  })
})

describe("SidebarConversationList — folder paging", () => {
  // 一个文件夹最多先显示 5 条，其余折叠到该文件夹自己的“查看更多”行——
  // 与最近段落同一套手势，但每个文件夹独立计数、独立展开。
  const PAGE = 5
  const showMoreLabel = (count: number) =>
    enMessages.Folder.sidebar.showMoreRecent.replace("{count}", String(count))
  const resetLabel = enMessages.Folder.sidebar.resetRecentLimit.replace(
    "{count}",
    String(PAGE)
  )
  // 只看某一个文件夹的会话行，不受其它文件夹干扰。
  const rowsIn = (folderId: number) => {
    const ids = new Set(
      useAppWorkspaceStore
        .getState()
        .conversations.filter((c) => c.folder_id === folderId)
        .map((c) => c.id)
    )
    return Array.from(
      document.querySelectorAll("[data-conversation-id]")
    ).filter((el) => ids.has(Number(el.getAttribute("data-conversation-id"))))
  }
  const buttonsWithText = (text: string) =>
    Array.from(document.querySelectorAll("button")).filter((b) =>
      b.textContent?.includes(text)
    )

  beforeEach(() => {
    localStorage.clear()
    probes.card = 0
    store.activeTabId = null
    store.tabSpec = []
  })

  function seed(counts: Record<number, number>) {
    const ids = Object.keys(counts).map(Number)
    const folders = ids.map((id) => folder(id, `Repo ${id}`))
    const conversations: DbConversationSummary[] = []
    let next = 1
    for (const id of ids) {
      for (let i = 0; i < counts[id]; i++) {
        conversations.push(conv(next++, id))
      }
    }
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations,
    })
  }

  it("shows every row and no footer when a folder has five", () => {
    seed({ 1: PAGE })
    render(tree())
    expect(rowsIn(1)).toHaveLength(PAGE)
    // 没有任何“显示更多（n）”页脚，也没有收起图标。
    expect(
      Array.from(document.querySelectorAll("button")).filter((b) =>
        b.textContent?.includes("Show more")
      )
    ).toHaveLength(0)
    expect(document.querySelector(`[aria-label="${resetLabel}"]`)).toBeNull()
  })

  it("shows exactly five and a footer when a folder has more", () => {
    seed({ 1: 7 })
    render(tree())
    expect(rowsIn(1)).toHaveLength(PAGE)
    expect(buttonsWithText(showMoreLabel(2))).toHaveLength(1)
  })

  it("reveals the rest on click and folds back from the footer", () => {
    seed({ 1: 7 })
    render(tree())
    act(() => {
      fireEvent.click(buttonsWithText(showMoreLabel(2))[0])
    })
    expect(rowsIn(1)).toHaveLength(7)
    // 全部展开后页脚保留为纯收起行（否则最长的列表反而没有退路）。
    expect(buttonsWithText(showMoreLabel(0))).toHaveLength(0)
    act(() => {
      fireEvent.click(buttonsWithText(resetLabel)[0])
    })
    expect(rowsIn(1)).toHaveLength(PAGE)
  })

  it("pages two folders independently", () => {
    seed({ 1: 7, 2: 6 })
    render(tree())
    expect(rowsIn(1)).toHaveLength(PAGE)
    expect(rowsIn(2)).toHaveLength(PAGE)
    // 两个文件夹各自一行“查看更多”，剩余条数分别计算。
    expect(buttonsWithText(showMoreLabel(2))).toHaveLength(1)
    expect(buttonsWithText(showMoreLabel(1))).toHaveLength(1)

    act(() => {
      fireEvent.click(buttonsWithText(showMoreLabel(2))[0])
    })
    expect(rowsIn(1)).toHaveLength(7)
    expect(rowsIn(2)).toHaveLength(PAGE)
  })

  it("counts the filter's survivors, not the folder's total", () => {
    // 8 条里 3 条已完成；`showCompleted` 关掉后只剩 5 条 → 不需要分页。
    const conversations = Array.from({ length: 8 }, (_, i) =>
      conv(i + 1, 1, i < 3 ? { status: "completed" } : {})
    )
    const folders = [folder(1, "Repo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations,
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted={false} sortMode="created" />
      </NextIntlClientProvider>
    )
    expect(rowsIn(1)).toHaveLength(PAGE)
    expect(buttonsWithText(showMoreLabel(3))).toHaveLength(0)
  })

  it("reveals a paged-away conversation when the sidebar scrolls to it", () => {
    // 会话 7 被分页藏在页脚后面；选中它必须能把它带回可视区，而不是定位失败。
    // 列表按创建时间倒序，所以把 conv-7 做成最老的一条（排在最后）。
    const now = Date.now()
    const conversations = Array.from({ length: 7 }, (_, i) =>
      conv(i + 1, 1, {
        created_at: new Date(now - (i + 1) * MINUTE).toISOString(),
      })
    )
    const folders = [folder(1, "Repo")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations,
    })
    store.activeTabId = "tab-7"
    store.tabSpec = [
      {
        id: "tab-7",
        conversationId: 7,
        agentType: "claude_code",
        folderId: 1,
        title: "conv-7",
        isPinned: false,
      },
    ]
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" ref={ref} />
      </NextIntlClientProvider>
    )
    expect(rowsIn(1)).toHaveLength(PAGE)
    expect(virtuaCtl.scrollToIndex).not.toHaveBeenCalled()

    act(() => {
      ref.current?.scrollToActive()
    })
    expect(rowsIn(1)).toHaveLength(7)
    expect(virtuaCtl.scrollToIndex).toHaveBeenCalled()
  })
})

describe("SidebarConversationList — time labels", () => {
  beforeEach(() => {
    // Section collapse and folder expansion persist across tests otherwise.
    localStorage.clear()
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({ folders, allFolders: folders })
  })

  it("updates changed time labels without re-rendering the list or cards", () => {
    vi.useFakeTimers({ now: FIXED })
    try {
      const hour = 60 * MINUTE
      const crossing = new Date(FIXED - 2 * hour + 90_000).toISOString()
      const steady = new Date(FIXED - 48 * hour - 3 * hour).toISOString()
      useAppWorkspaceStore.setState({
        conversations: [
          conv(41, 1, { created_at: crossing, updated_at: crossing }),
          conv(42, 1, { created_at: steady, updated_at: steady }),
        ],
      })
      const view = render(tree())
      const rows = () =>
        Array.from(
          view.container.querySelectorAll("[data-conv-key]"),
          (row) => row.textContent
        )
      const initial = rows()
      expect(initial.join(" ")).toContain("conv-411h")
      expect(initial.join(" ")).toContain("conv-422d")
      const firstRenderCount = probes.virtualizer
      const firstCardCount = probes.card

      act(() => vi.advanceTimersByTime(MINUTE))
      expect(rows()).toEqual(initial)
      expect(probes.card).toBe(firstCardCount)
      expect(probes.virtualizer).toBe(firstRenderCount)

      act(() => vi.advanceTimersByTime(MINUTE))
      expect(rows().join(" ")).toContain("conv-412h")
      expect(rows().join(" ")).toContain("conv-422d")
      expect(probes.card).toBe(firstCardCount)
      expect(probes.virtualizer).toBe(firstRenderCount)
      view.unmount()
    } finally {
      vi.useRealTimers()
    }
  })

  it("labels Chat rows with the last activity they are ordered by", () => {
    // The list under test is `sortMode="created"`, and Chat orders by last
    // activity regardless. Timestamps hang off the real clock: this suite runs
    // on real timers, and the list's `now` is read at mount.
    const t0 = Date.now()
    const HOUR = 60 * MINUTE
    useAppWorkspaceStore.setState({
      conversations: [
        // Started two days ago, used 30s ago: Chat lists it first.
        conv(21, 99, {
          kind: "chat",
          created_at: new Date(t0 - 48 * HOUR).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(22, 99, {
          kind: "chat",
          created_at: new Date(t0 - HOUR).toISOString(),
          updated_at: new Date(t0 - HOUR).toISOString(),
        }),
        // Pinned (ordered by pin time) and Folders (ordered by creation here)
        // keep the creation age.
        conv(23, 99, {
          kind: "chat",
          created_at: new Date(t0 - 3 * HOUR).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
          pinned_at: new Date(t0 - 30_000).toISOString(),
        }),
        conv(24, 1, {
          created_at: new Date(t0 - 5 * MINUTE).toISOString(),
          updated_at: new Date(t0 - 30_000).toISOString(),
        }),
      ],
    })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList showCompleted sortMode="created" />
      </NextIntlClientProvider>
    )

    // Pinned, Folders, then Chat; each row's text is its title followed by
    // its age label. Chat reads "now" above "1h" (its order), not "2d" above
    // "1h".
    const rows = Array.from(document.querySelectorAll("[data-conv-key]"))
    expect(rows.map((el) => el.textContent)).toEqual([
      "conv-233h",
      "conv-245m",
      "conv-21now",
      "conv-221h",
    ])
  })
})

describe("SidebarConversationList — expand / collapse all", () => {
  const SECTION_COLLAPSED_KEY = "workspace:sidebar-section-collapsed"
  const FOLDER_EXPANDED_KEY = "workspace:sidebar-folder-expanded"
  const { sectionPinned, sectionFolders, sectionChats, sectionRecent } =
    enMessages.Folder.sidebar
  const ALL_SECTIONS = [
    sectionPinned,
    sectionFolders,
    sectionChats,
    sectionRecent,
  ]

  // The section header's toggle carries the state under test; its textContent is
  // exactly the label (the chevron is an svg).
  const sectionHeader = (label: string) =>
    Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent === label
    )
  const expandedOf = (label: string) =>
    sectionHeader(label)?.getAttribute("aria-expanded")

  function renderList() {
    const ref = createRef<SidebarConversationListHandle>()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted
          showRecent
          sortMode="created"
          ref={ref}
        />
      </NextIntlClientProvider>
    )
    return ref
  }

  beforeEach(() => {
    localStorage.removeItem(SECTION_COLLAPSED_KEY)
    localStorage.removeItem(FOLDER_EXPANDED_KEY)
    const folders = [folder(1, "Repo")]
    store.activeTabId = null
    store.tabSpec = []
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        // conv-11 is folder-bound (Folders + Recent), conv-12 is folderless
        // chat mode (Chat + Recent only), conv-14 is pinned (Pinned only).
        conv(11, 1),
        conv(12, 99, { kind: "chat" }),
        conv(14, 1, { pinned_at: new Date(FIXED).toISOString() }),
      ],
    })
  })

  afterEach(() => {
    localStorage.removeItem(SECTION_COLLAPSED_KEY)
    localStorage.removeItem(FOLDER_EXPANDED_KEY)
  })

  it("closes all four section headers, not just the folder groups", () => {
    const ref = renderList()
    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("true")

    act(() => ref.current?.collapseAll())

    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("false")
    // Not just the header state — every row is actually gone. The three
    // conversations cover the three ways a row can reach the list: conv-11 via
    // a folder group, conv-12 (folderless chat mode) via Chat + Recent, conv-14
    // via Pinned. What is left is four headers and nothing under them.
    for (const title of ["conv-11", "conv-12", "conv-14"])
      expect(document.body.textContent).not.toContain(title)
    expect(document.querySelectorAll("[data-conversation-id]")).toHaveLength(0)
    expect(
      JSON.parse(localStorage.getItem(SECTION_COLLAPSED_KEY) ?? "{}")
    ).toMatchObject({ pinned: true, folders: true, chats: true, recent: true })
  })

  it("re-opens every section AND the folder groups under them on expandAll", () => {
    const ref = renderList()
    act(() => ref.current?.collapseAll())
    act(() => ref.current?.expandAll())

    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("true")
    // Section collapse and per-folder collapse are stored separately, so
    // re-opening "Folders" is not enough on its own — conv-11 is only back if
    // its folder group was restored too.
    for (const title of ["conv-11", "conv-12", "conv-14"])
      expect(document.body.textContent).toContain(title)
    expect(
      JSON.parse(localStorage.getItem(SECTION_COLLAPSED_KEY) ?? "{}")
    ).toMatchObject({
      pinned: false,
      folders: false,
      chats: false,
      recent: false,
    })
  })

  it("is idempotent — a second collapseAll writes nothing new", () => {
    const ref = renderList()
    act(() => ref.current?.collapseAll())
    const afterFirst = localStorage.getItem(SECTION_COLLAPSED_KEY)

    act(() => ref.current?.collapseAll())

    expect(localStorage.getItem(SECTION_COLLAPSED_KEY)).toBe(afterFirst)
    for (const label of ALL_SECTIONS) expect(expandedOf(label)).toBe("false")
  })
})

describe("SidebarConversationList — folder groups", () => {
  function group(
    id: number,
    name: string,
    sortOrder: number,
    color = "inherit"
  ) {
    return { id, name, color, sort_order: sortOrder }
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: FIXED })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("renders a group heading and nests its member folder under it", () => {
    // sort_order 1/2/3 across the shared top-level space: loose folder, then
    // the group, then another loose folder — the interleaving the feature is for.
    const folders = [
      { ...folder(1, "Loose A"), sort_order: 1, group_id: null },
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
      { ...folder(9, "Loose B"), sort_order: 3, group_id: null },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 2)],
      conversations: [],
    })
    const { getByText, container } = render(tree())

    expect(getByText("Work")).not.toBeNull()
    // Rendered order follows the shared sort_order space, not "groups last".
    const labels = Array.from(
      container.querySelectorAll("[data-folder-id], [data-folder-group-id]")
    ).map((el) =>
      el.getAttribute("data-folder-group-id")
        ? `group:${el.getAttribute("data-folder-group-id")}`
        : `folder:${el.getAttribute("data-folder-id")}`
    )
    expect(labels).toEqual(["folder:1", "group:7", "folder:5", "folder:9"])
  })

  it("空分组只保留标题，不显示提示或占用虚拟列表行", () => {
    useAppWorkspaceStore.setState({
      folders: [],
      allFolders: [],
      folderGroups: [group(7, "Work", 1)],
      conversations: [conv(11, 1)],
    })
    const { getByText, queryByText } = render(tree())
    expect(getByText("Work")).not.toBeNull()
    expect(queryByText("No folders in this group")).toBeNull()
    expect(virtuaCtl.rowKinds).not.toContain("group-empty")
  })

  it("collapsing a group hides its members and persists the state", () => {
    const folders = [
      { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
    ] as FolderDetail[]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1)],
      conversations: [],
    })
    const { container, getByText } = render(tree())
    expect(container.querySelector('[data-folder-id="5"]')).not.toBeNull()

    act(() => {
      fireEvent.click(getByText("Work"))
    })
    expect(container.querySelector('[data-folder-id="5"]')).toBeNull()
    expect(
      JSON.parse(
        localStorage.getItem("workspace:sidebar-folder-group-expanded") ?? "{}"
      )
    ).toEqual({ 7: false })
  })

  // The heading's badge counts RUNNING sessions across the whole group (the
  // folder header's badge, one level up) — not how many folders it holds.
  function groupWith(
    members: number[],
    conversations: DbConversationSummary[],
    groupColor = "inherit"
  ) {
    // The collapse test above persists `{7: false}` and nothing clears
    // localStorage between tests, so a group seeded here would start collapsed
    // (members hidden) purely because of test order.
    localStorage.removeItem("workspace:sidebar-folder-group-expanded")
    const folders = members.map(
      (id, i) =>
        ({
          ...folder(id, `Member ${id}`),
          sort_order: i + 1,
          group_id: 7,
        }) as FolderDetail
    )
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      folderGroups: [group(7, "Work", 1, groupColor)],
      conversations,
    })
  }

  it("badges the group with the running sessions of ALL its folders", () => {
    groupWith(
      [5, 6],
      [
        conv(11, 5, { status: "in_progress" }),
        conv(12, 5, { status: "done" }),
        conv(13, 6, { status: "in_progress" }),
      ]
    )
    const { container } = render(tree())

    const heading = container.querySelector('[data-folder-group-id="7"]')
    expect(heading?.textContent).toContain("2")
    // Same label the folder headers use, so the two badges read as one signal.
    expect(
      heading?.querySelector('[title="2 sessions running"]')
    ).not.toBeNull()
  })

  it("renders no group badge when nothing in it is running", () => {
    groupWith([5], [conv(11, 5, { status: "done" })])
    const { container } = render(tree())

    const heading = container.querySelector('[data-folder-group-id="7"]')
    expect(heading?.textContent).toBe("Work")
  })

  // A folder / group colour is a label for the ROW, not a skin for the sessions
  // under it: the list must not wrap anything in a `data-theme` scope any more.
  it("never re-themes conversation cards with the folder colour", () => {
    groupWith([5], [conv(11, 5)])
    const { container } = render(tree())

    expect(container.querySelector("[data-conversation-id]")).not.toBeNull()
    expect(container.querySelectorAll("[data-theme]")).toHaveLength(0)
  })

  // The colour lands on the title text of both row kinds, through the same
  // mechanism, so a group and a folder tint identically.
  it("tints the group and folder titles with the chosen colour", () => {
    groupWith([5], [], "red")
    const { getByText } = render(tree())

    // `folder()` seeds every folder as "blue".
    for (const title of [getByText("Member 5"), getByText("Work")]) {
      expect(title.className).toContain("folder-title-tint")
      expect(title.className).not.toContain("text-sidebar-foreground/")
      const style = title.getAttribute("style") ?? ""
      expect(style).toContain("--folder-title-light")
      expect(style).toContain("--folder-title-dark")
    }
  })

  // `inherit` is the default, and it must stay on the plain sidebar colour —
  // the same one a folder title falls back to — rather than pick a tint.
  it("leaves an uncoloured group title on the default sidebar colour", () => {
    groupWith([5], [])
    const title = render(tree()).getByText("Work")

    expect(title.className).toContain("text-sidebar-foreground/75")
    expect(title.className).not.toContain("folder-title-tint")
    expect(title.getAttribute("style")).toBeNull()
  })

  // A group heading carries the Folders heading's Clone Repository / Open
  // Folder pair, and whatever folder they open is filed into that group.
  describe("adding a folder from a group heading", () => {
    const GROUP_EXPANDED_KEY = "workspace:sidebar-folder-group-expanded"
    const setFolderGroup = vi.fn<
      (folderId: number, groupId: number | null) => Promise<void>
    >(() => Promise.resolve())

    // Collapsing persists, and nothing else clears this key between tests.
    afterEach(() => {
      localStorage.removeItem(GROUP_EXPANDED_KEY)
    })

    beforeEach(() => {
      setFolderGroup.mockClear()
      folderDialogs.clone = null
      folderDialogs.browser = null
      localStorage.removeItem(GROUP_EXPANDED_KEY)
      const folders = [
        { ...folder(5, "Member"), sort_order: 1, group_id: 7 },
        { ...folder(9, "Loose"), sort_order: 2, group_id: null },
      ] as FolderDetail[]
      useAppWorkspaceStore.setState({
        folders,
        allFolders: folders,
        folderGroups: [group(7, "Work", 1)],
        conversations: [],
        setFolderGroup,
      })
    })

    /** The heading row of group 7 — the toggle and its trailing actions. */
    function groupRow() {
      const toggle = document.querySelector('[data-folder-group-id="7"]')
      if (!toggle?.parentElement) throw new Error("group 7 heading not found")
      return within(toggle.parentElement)
    }

    /** The Folders section heading's action with this label — the one copy of
     *  it that is NOT inside a group heading. */
    function headingAction(label: string): HTMLElement {
      const groupHeading = document.querySelector('[data-folder-group-id="7"]')
        ?.parentElement as HTMLElement | null | undefined
      const match = Array.from(
        document.querySelectorAll<HTMLElement>(`[aria-label="${label}"]`)
      ).find((el) => !groupHeading?.contains(el))
      if (!match) throw new Error(`Folders heading action ${label} not found`)
      return match
    }

    /** A folder as `openFolder` resolves it: brand new, so at the top level. */
    function opened(id: number, overrides: Partial<FolderDetail> = {}) {
      return {
        ...folder(id, `Opened ${id}`),
        sort_order: 3,
        group_id: null,
        ...overrides,
      } as FolderDetail
    }

    async function report(
      dialog: FolderDialogProbe | null,
      detail: FolderDetail
    ) {
      await act(async () => {
        dialog?.onFolderOpened?.(detail)
        // The placement awaits the (stubbed) move before it opens the group.
        await Promise.resolve()
      })
    }

    it("files a folder opened from the group's Open Folder into the group", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      expect(folderDialogs.browser?.open).toBe(true)

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("files a repository cloned from the group into the group", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Clone Repository"))
      })
      expect(folderDialogs.clone?.open).toBe(true)

      await report(folderDialogs.clone, opened(42))

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("leaves folders added from the Folders heading at the top level", async () => {
      render(tree())
      act(() => {
        fireEvent.click(headingAction("Open Folder"))
      })
      expect(folderDialogs.browser?.open).toBe(true)
      await report(folderDialogs.browser, opened(42))

      act(() => {
        fireEvent.click(headingAction("Clone Repository"))
      })
      expect(folderDialogs.clone?.open).toBe(true)
      await report(folderDialogs.clone, opened(43))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("files a clone into the group it started from, even if the dialog is reopened elsewhere", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Clone Repository"))
      })
      // What a slow clone keeps hold of: the callback of the render its Clone
      // click happened in (see the CloneDialog test pinning that side).
      const startedFromGroup = folderDialogs.clone?.onFolderOpened
      act(() => {
        fireEvent.click(headingAction("Clone Repository"))
      })
      expect(folderDialogs.clone?.onFolderOpened).not.toBe(startedFromGroup)

      await act(async () => {
        startedFromGroup?.(opened(42))
        await Promise.resolve()
      })

      expect(setFolderGroup).toHaveBeenCalledTimes(1)
      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
    })

    it("files every root one open-folder session opens", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // The dialog's "Change" step goes back and opens another root; both
      // were opened from this group.
      await report(folderDialogs.browser, opened(42))
      await report(folderDialogs.browser, opened(43))

      expect(setFolderGroup.mock.calls).toEqual([
        [42, 7],
        [43, 7],
      ])
    })

    it("does not carry a group into a later opening from the Folders heading", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      // The dialog is closed without opening anything, then reopened from the
      // section heading: that opening names no group, so none may stick.
      act(() => {
        fireEvent.click(headingAction("Open Folder"))
      })

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("opens a collapsed group to show the folder that landed in it", async () => {
      render(tree())
      act(() => {
        fireEvent.click(document.querySelector('[data-folder-group-id="7"]')!)
      })
      expect(document.querySelector('[data-folder-id="5"]')).toBeNull()

      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).toHaveBeenCalledWith(42, 7)
      expect(document.querySelector('[data-folder-id="5"]')).not.toBeNull()
      expect(
        JSON.parse(localStorage.getItem(GROUP_EXPANDED_KEY) ?? "{}")
      ).toEqual({ 7: true })
    })

    it("leaves a folder that is already in the group where it is", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // Re-moving a member would only shuffle it to the end of the group.
      await report(folderDialogs.browser, opened(5, { group_id: 7 }))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("leaves a worktree of an open repo with its repo", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })

      // Folder 9 is open, so this worktree renders under it wherever it sits
      // and has no row of its own to file.
      await report(folderDialogs.browser, opened(43, { parent_id: 9 }))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("keeps the folder at the top level when the group is gone by the time it opens", async () => {
      render(tree())
      act(() => {
        fireEvent.click(groupRow().getByLabelText("Open Folder"))
      })
      // Deleted from another window while the dialog was open.
      act(() => {
        useAppWorkspaceStore.setState({ folderGroups: [] })
      })

      await report(folderDialogs.browser, opened(42))

      expect(setFolderGroup).not.toHaveBeenCalled()
    })

    it("says so when the folder cannot be filed, and leaves the group shut", async () => {
      const toastError = vi.spyOn(toast, "error").mockImplementation(() => 0)
      setFolderGroup.mockImplementationOnce(() =>
        Promise.reject(new Error("boom"))
      )
      try {
        render(tree())
        act(() => {
          fireEvent.click(document.querySelector('[data-folder-group-id="7"]')!)
        })
        act(() => {
          fireEvent.click(groupRow().getByLabelText("Open Folder"))
        })

        await report(folderDialogs.browser, opened(42))

        expect(toastError).toHaveBeenCalledWith("Failed to move folder: boom")
        // Nothing landed, so there is nothing to open the group for.
        expect(document.querySelector('[data-folder-id="5"]')).toBeNull()
      } finally {
        toastError.mockRestore()
      }
    })
  })
})

describe("SidebarConversationList — folder and title search", () => {
  beforeEach(() => {
    const folders = [
      { ...folder(1, "Project Alpha"), alias: "Client Portal" },
      folder(2, "Other"),
      { ...folder(3, "Empty Directory"), alias: "Archive" },
      { ...folder(4, "Worktree", 1), git_branch: "feature-login" },
    ]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1, { tag_ids: [5] }),
        conv(12, 1, { status: "completed" }),
        conv(21, 2, { title: "Fix Login" }),
        conv(31, 9, { kind: "chat", title: "Login discussion" }),
        conv(41, 4),
      ],
    })
    store.activeTabId = null
    store.tabSpec = []
  })

  function search(query: string, tagFilter?: TagFilter, showWorktrees = false) {
    return (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SidebarConversationList
          showCompleted={false}
          showWorktrees={showWorktrees}
          sortMode="created"
          titleQuery={query}
          tagFilter={tagFilter}
        />
      </NextIntlClientProvider>
    )
  }
  const shownIds = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-conversation-id]")].map((el) =>
      Number(el.getAttribute("data-conversation-id"))
    )

  it.each(["  PROJECT alpha  ", "  cLiEnT portal  "])(
    "matches folder names and aliases with query %s, respecting completed visibility",
    (query) => {
      const { container } = render(search(query))
      expect(shownIds(container)).toEqual([11])
      expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
    }
  )

  it("keeps title search for folder sessions and folderless chats", () => {
    const { container } = render(search("  LOGIN  "))
    expect(shownIds(container).sort()).toEqual([21, 31, 41])
  })

  it.each(["empty directory", " ARCHIVE "])(
    "keeps a matching empty folder for %s and restores folders on clearing",
    (query) => {
      const { container, rerender } = render(search(query))
      expect(container.querySelector('[data-folder-id="3"]')).not.toBeNull()
      expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
      expect(shownIds(container)).toEqual([])
      expect(
        screen.queryByText(enMessages.Folder.sidebar.emptyFolderHint)
      ).toBeNull()
      expect(virtuaCtl.rowKinds).not.toContain("empty")
      rerender(search("   "))
      expect(shownIds(container).sort()).toEqual([11, 21, 31, 41])
      expect(container.querySelector('[data-folder-id="2"]')).not.toBeNull()
    }
  )

  it("普通空文件夹及会话全部被完成状态过滤时不显示下级占位行", () => {
    useAppWorkspaceStore.setState({
      conversations: [conv(12, 1, { status: "completed" })],
    })
    const { container } = render(search(""))
    expect(container.querySelector('[data-folder-id="1"]')).not.toBeNull()
    expect(container.querySelector('[data-folder-id="3"]')).not.toBeNull()
    expect(shownIds(container)).toEqual([])
    expect(
      screen.queryByText(enMessages.Folder.sidebar.emptyFolderHint)
    ).toBeNull()
    expect(
      screen.queryByText(enMessages.Folder.sidebar.noUnfinishedConversations)
    ).toBeNull()
    expect(virtuaCtl.rowKinds).not.toContain("empty")
  })

  it("intersects folder matches with tags and hides empty tag results", () => {
    const { container, rerender } = render(
      search("portal", { tagIds: [5], mode: "any" })
    )
    expect(shownIds(container)).toEqual([11])
    rerender(search("portal", { tagIds: [6], mode: "any" }))
    expect(shownIds(container)).toEqual([])
    expect(container.querySelector('[data-folder-id="1"]')).toBeNull()
    rerender(search("archive", { tagIds: [5], mode: "any" }))
    expect(container.querySelector('[data-folder-id="3"]')).toBeNull()
  })

  it.each([false, true])(
    "keeps matching empty worktrees reachable with showWorktrees=%s",
    (showWorktrees) => {
      useAppWorkspaceStore.setState({ conversations: [] })
      const { container } = render(
        search("feature-login", undefined, showWorktrees)
      )
      expect(container.querySelector('[data-folder-id="1"]')).not.toBeNull()
      expect(!!container.querySelector('[data-folder-id="4"]')).toBe(
        showWorktrees
      )
      expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
    }
  )
})

describe("SidebarConversationList — tag filter", () => {
  // Rendered with its own filter prop; the provider stays mounted so `t` is
  // stable, exactly like `tree()`.
  const filterHarness: { set: (f: TagFilter) => void } = { set: () => {} }
  function FilteredHarness({ initial }: { initial: TagFilter }) {
    const [filter, setFilter] = useState(initial)
    useEffect(() => {
      filterHarness.set = setFilter
    }, [])
    return (
      <SidebarConversationList
        showCompleted
        sortMode="created"
        tagFilter={filter}
      />
    )
  }
  const filtered = (initial: TagFilter) => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <FilteredHarness initial={initial} />
    </NextIntlClientProvider>
  )

  beforeEach(() => {
    probes.card = 0
    probes.folder = 0
    store.activeTabId = null
    store.tabSpec = []
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [
        conv(11, 1, { tag_ids: [5] }),
        conv(12, 1),
        conv(21, 2, { tag_ids: [6] }),
        conv(31, 9, { kind: "chat" }),
      ],
    })
  })

  const shownIds = (container: HTMLElement) =>
    [...container.querySelectorAll("[data-conversation-id]")].map((el) =>
      Number(el.getAttribute("data-conversation-id"))
    )

  it("shows only matching conversations and drops folders with no match", () => {
    const { container, getByText } = render(
      filtered({ tagIds: [5], mode: "any" })
    )
    expect(shownIds(container)).toEqual([11])
    expect(container.querySelector('[data-folder-id="1"]')).not.toBeNull()
    expect(container.querySelector('[data-folder-id="2"]')).toBeNull()
    // The Chat section is still there, saying why it is empty.
    expect(getByText("No conversations with these tags")).toBeTruthy()
  })

  it("matches all selected tags in all mode", () => {
    useAppWorkspaceStore.setState({
      conversations: [
        conv(11, 1, { tag_ids: [5, 6] }),
        conv(12, 1, { tag_ids: [5] }),
      ],
    })
    const { container } = render(filtered({ tagIds: [5, 6], mode: "all" }))
    expect(shownIds(container)).toEqual([11])
  })

  it("puts every folder back once the filter is cleared", () => {
    const { container } = render(filtered({ tagIds: [5], mode: "any" }))
    act(() => filterHarness.set({ tagIds: [], mode: "any" }))
    expect(shownIds(container).sort()).toEqual([11, 12, 21, 31])
    expect(container.querySelector('[data-folder-id="2"]')).not.toBeNull()
  })

  it("still re-renders only the changed card under an active filter", () => {
    render(filtered({ tagIds: [5, 6], mode: "any" }))
    const prev = useAppWorkspaceStore.getState().conversations
    const next = prev.slice()
    const idx = next.findIndex((c) => c.id === 21)
    next[idx] = { ...next[idx], status: "completed" }
    probes.card = 0
    probes.folder = 0
    act(() => {
      useAppWorkspaceStore.setState({ conversations: next })
    })
    expect(probes.card).toBe(1)
    expect(probes.folder).toBe(0)
  })
})

describe("SidebarConversationList — folder header and folder-tabs mode", () => {
  beforeEach(() => {
    const folders = [folder(1, "Folder 1"), folder(2, "Folder 2")]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1), conv(21, 2)],
    })
    store.activeTabId = null
    store.tabSpec = []
    resetFolderTabsStore()
  })
  afterEach(() => resetFolderTabsStore())

  const header = (folderId: number) =>
    document.querySelector(`[data-folder-id="${folderId}"]`) as HTMLElement
  const disclosureButtons = () =>
    document.querySelectorAll('[aria-label="Expand or collapse folder"]')

  it("normal mode keeps the row button as the disclosure, with no extra button", () => {
    render(tree())
    const before = header(1).getAttribute("aria-expanded")
    expect(before === "true" || before === "false").toBe(true)
    expect(header(1)).not.toHaveAttribute("aria-current")
    expect(header(1).parentElement).not.toHaveAttribute("data-scope-selected")
    expect(disclosureButtons()).toHaveLength(0)
    act(() => {
      fireEvent.click(header(1))
    })
    expect(header(1)).toHaveAttribute(
      "aria-expanded",
      before === "true" ? "false" : "true"
    )
    expect(useFolderTabsStore.getState().scope).toBe("global")
  })

  it("folder-tabs mode: the row selects the folder, a separate chevron button toggles it", () => {
    act(() => {
      useFolderTabsStore.setState({ enabled: true, scope: 2 })
    })
    render(tree())
    expect(header(1)).not.toHaveAttribute("aria-expanded")
    expect(header(2)).toHaveAttribute("aria-current", "true")
    // The folder on screen wears the selected-row tint, not only the ARIA.
    const row = (folderId: number) => header(folderId).parentElement!
    expect(row(2)).toHaveAttribute("data-scope-selected", "true")
    expect(row(2).className).toContain("bg-primary-soft")
    expect(row(1)).not.toHaveAttribute("data-scope-selected")
    expect(row(1).className).not.toContain("bg-primary-soft")
    act(() => {
      fireEvent.click(header(1))
    })
    expect(useFolderTabsStore.getState().scope).toBe(1)
    expect(header(1)).toHaveAttribute("aria-current", "true")
    expect(row(1)).toHaveAttribute("data-scope-selected", "true")
    expect(row(2)).not.toHaveAttribute("data-scope-selected")
    // The row's own disclosure button sits right after the row button.
    const toggle = () => header(1).nextElementSibling as HTMLElement
    expect(toggle()).toHaveAttribute("aria-label", "Expand or collapse folder")
    expect(disclosureButtons()).toHaveLength(2)
    const before = toggle().getAttribute("aria-expanded")
    expect(before === "true" || before === "false").toBe(true)
    act(() => {
      fireEvent.click(toggle())
    })
    expect(toggle()).toHaveAttribute(
      "aria-expanded",
      before === "true" ? "false" : "true"
    )
    expect(useFolderTabsStore.getState().scope).toBe(1)
  })
})

describe("SidebarConversationList — Recent time grouping", () => {
  const groups = () =>
    Array.from(document.querySelectorAll("[data-recent-time-group]")).map(
      (el) => el.getAttribute("data-recent-time-group")
    )
  const recent = () => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SidebarConversationList showCompleted showRecent />
    </NextIntlClientProvider>
  )

  beforeEach(() => {
    localStorage.clear()
    const folders = [folder(1, "Folder 1")]
    useAppWorkspaceStore.setState({ folders, allFolders: folders })
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
  })

  it("groups by time by default and the header toggle flattens it", () => {
    const now = new Date(2026, 10, 21, 12).getTime()
    vi.useFakeTimers({ now })
    useAppWorkspaceStore.setState({
      conversations: [
        conv(101, 1, {
          status: "in_progress",
          updated_at: new Date(now - MINUTE).toISOString(),
        }),
        conv(102, 1, {
          status: "completed",
          updated_at: new Date(2026, 10, 20, 12).toISOString(),
        }),
      ],
    })
    render(recent())
    expect(groups()).toEqual(["priorities", "yesterday"])

    fireEvent.click(
      document.querySelector(
        `[aria-label="${enMessages.Folder.sidebar.recentGroupingModeFlat}"]`
      )!
    )
    expect(groups()).toEqual([])
    expect(localStorage.getItem(RECENT_GROUPING_MODE_KEY)).toBe("flat")
    expect(document.querySelector('[data-conversation-id="101"]')).toBeTruthy()
    expect(document.querySelector('[data-conversation-id="102"]')).toBeTruthy()
  })

  it("restores a saved flat mode", () => {
    localStorage.setItem(RECENT_GROUPING_MODE_KEY, "flat")
    useAppWorkspaceStore.setState({ conversations: [conv(101, 1)] })
    render(recent())
    expect(groups()).toEqual([])
  })

  it("moves Today to Yesterday at local midnight with no data change", () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 21, 23, 59, 30).getTime() })
    useAppWorkspaceStore.setState({
      conversations: [
        conv(101, 1, {
          status: "completed",
          updated_at: new Date(2026, 10, 21, 23).toISOString(),
        }),
      ],
    })
    render(recent())
    expect(groups()).toEqual(["today"])
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(groups()).toEqual(["yesterday"])
  })
})

describe("SidebarConversationList — a folder's agent and connections", () => {
  const ONE = testSources("claude_code", [testSource("claude_code")])
  const TWO = testSources("claude_code", [
    testSource("claude_code"),
    testSource("claude_code@work", "Work"),
  ])

  function seed(over: Partial<FolderDetail>) {
    const folders = [{ ...folder(1, "Folder 1"), ...over } as FolderDetail]
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      conversations: [conv(11, 1)],
    })
  }

  async function openMenu(kinds: KindSources[]) {
    sources.listSources.mockResolvedValue(kinds)
    render(tree())
    // Read now, and waited for.
    await act(() => refreshSources())
    act(() => {
      fireEvent.click(document.querySelector('[aria-label="More options"]')!)
    })
  }

  beforeEach(() => {
    resetSourcesForTest()
    store.activeTabId = null
    store.tabSpec = []
    stableAgents.sortedTypes = ["claude_code"]
    folderDialogs.connections = null
  })

  afterEach(() => {
    resetSourcesForTest()
    sources.listSources.mockImplementation(sources.unread)
    folderApi.updateFolderDefaultAgent.mockClear()
  })

  it("sets the default agent by its kind, whatever connections it has", async () => {
    seed({ default_agent_type: null })
    await openMenu([TWO])
    act(() => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Set default agent" })
      )
    })
    act(() => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Claude Code" }))
    })
    await waitFor(() =>
      expect(folderApi.updateFolderDefaultAgent).toHaveBeenCalledWith(
        1,
        "claude_code"
      )
    )
  })

  it("opens the folder's connections once an agent has two", async () => {
    seed({})
    await openMenu([TWO])
    act(() => {
      fireEvent.click(screen.getByRole("menuitem", { name: "Connections…" }))
    })
    await waitFor(() => expect(folderDialogs.connections?.folderId).toBe(1))
  })

  it("has no connections to choose with one each", async () => {
    seed({})
    await openMenu([ONE])
    expect(screen.queryByRole("menuitem", { name: "Connections…" })).toBeNull()
  })

  it("keeps a limit in reach when one connection is left", async () => {
    seed({ source_limits: { claude_code: ["claude_code@gone"] } })
    await openMenu([ONE])
    expect(
      screen.getByRole("menuitem", { name: "Connections…" })
    ).toBeInTheDocument()
  })
})

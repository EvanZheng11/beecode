import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  openRequests: new Map<number, unknown[]>(),
  openFilePreview: vi.fn(),
  getConversation: vi.fn(),
  getSnapshot: vi.fn(),
  listConnections: vi.fn(),
  attach: vi.fn(),
  detach: vi.fn(),
}))

vi.mock("@/contexts/acp-connections-context", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/contexts/acp-connections-context")
  >()),
  useAcpActions: () => ({
    attachDelegationChild: mocks.attach,
    detachDelegationChild: mocks.detach,
  }),
}))

vi.mock("./sub-agent-session-dialog", () => ({
  SubAgentSessionDialog: ({
    childConversationId,
    childConnectionId,
    onOpenChange,
  }: {
    childConversationId: number
    childConnectionId: string
    onOpenChange: (open: boolean) => void
  }) => (
    <button onClick={() => onOpenChange(false)}>
      {childConnectionId}:{childConversationId}
    </button>
  ),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({ openFilePreview: mocks.openFilePreview }),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  getConversation: mocks.getConversation,
  acpGetSessionSnapshot: mocks.getSnapshot,
  acpListConnections: mocks.listConnections,
}))

// A delegation's open requests, by child conversation.
vi.mock("@/stores/conversation-runtime/selectors", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/stores/conversation-runtime/selectors")
  >()),
  selectOpenRequests: (_state: unknown, conversationId: number) =>
    mocks.openRequests.get(conversationId) ?? [],
}))

import enMessages from "@/i18n/messages/en.json"
import {
  StaticConnectionStoreProvider,
  type ConnectionState,
  type ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import { EMPTY_ATTENTION_INDEX } from "@/lib/conversation-attention"
import { StaticDelegationProvider } from "@/contexts/delegation-context"
import { collectLiveRuns } from "@/lib/live-runs"
import type { AsyncTaskRecord } from "@/lib/types"
import { OverlayHostHiddenProvider } from "@/components/ui/overlay-host-hidden"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { COLLAB_OP_KEY } from "@/lib/collab-tool"
import type { AgentType } from "@/lib/types"
import { SessionViewerHostContext } from "./session-viewer-host-context"
import { TurnAgentProvider } from "./turn-agent-context"
import {
  LiveRunsChip,
  LiveRunsGroups,
  type LiveRunsList,
} from "./live-runs-chip"
import { SessionViewerHost } from "./session-viewer-host"

const m = enMessages.Folder.chat

function task(overrides: Partial<AsyncTaskRecord> = {}): AsyncTaskRecord {
  return {
    task_id: "t1",
    name: "pnpm test",
    task_type: "shell",
    description: "pnpm test --watch",
    show_in_transcript: false,
    can_stop: true,
    state: "running",
    ...overrides,
  }
}

function runs(overrides: Partial<LiveRunsList> = {}): LiveRunsList {
  const base: Omit<LiveRunsList, "count"> = {
    tasks: [task()],
    subagents: [
      {
        key: "bg:a1",
        part: null,
        background: true,
        description: "Survey the runners",
        startedAt: null,
      },
    ],
    delegations: [{ childConnectionId: "child-1", binding: null }],
    ...overrides,
  }
  return {
    ...base,
    count: base.tasks.length + base.subagents.length + base.delegations.length,
  }
}

function store(
  connections: Record<string, Partial<ConnectionState>> = {}
): ConnectionStoreApi {
  return {
    getConnection: (key) => connections[key] as ConnectionState | undefined,
    getConnectPending: () => undefined,
    getConnectError: () => undefined,
    getActiveKey: () => null,
    subscribeKey: () => () => {},
    subscribeActiveKey: () => () => {},
    getAttention: () => EMPTY_ATTENTION_INDEX,
    subscribeAttention: () => () => {},
  }
}

function renderChip(ui: ReactElement, connectionStore = store()) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StaticConnectionStoreProvider store={connectionStore}>
        {ui}
      </StaticConnectionStoreProvider>
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  mocks.getSnapshot.mockReset()
  mocks.listConnections.mockReset()
  mocks.attach.mockClear()
  mocks.detach.mockClear()
  mocks.openFilePreview.mockReset()
  mocks.getConversation.mockReset()
  mocks.openRequests.clear()
})

describe("LiveRunsChip", () => {
  it("says how many are running, every row counted", () => {
    renderChip(<LiveRunsChip runs={runs()} interactive />)
    expect(screen.getByRole("button", { name: "3 running" })).toBeVisible()
  })

  it("opens the list, a group per kind headed by what it holds", async () => {
    renderChip(
      <LiveRunsChip
        runs={runs()}
        interactive
        agentName="Claude"
        onStopAsyncTask={vi.fn()}
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    const list = await screen.findByRole("dialog")
    const headings = within(list)
      .getAllByRole("heading")
      .map((h) => h.textContent)
    expect(headings).toEqual([
      `${m.asyncTasks.title}1`,
      `${m.subAgentOverlay.title}1`,
      `${m.liveRuns.groupDelegations}1`,
    ])
    expect(within(list).getByText("pnpm test")).toBeVisible()
    // A background sub-agent whose card isn't loaded: the producer's words.
    expect(within(list).getByText("Survey the runners")).toBeVisible()
    expect(within(list).getByText(m.liveRuns.background)).toBeVisible()
    // A delegation with no card: listed bare, and never with a stop.
    expect(within(list).getByText(m.liveRuns.delegatedFallback)).toBeVisible()
    expect(
      within(list).getAllByRole("button", { name: m.asyncTasks.stop })
    ).toHaveLength(1)
  })

  it("按各自的子连接打开没有卡片绑定的同名委派", async () => {
    const children = ["child-a", "child-b"]
    mocks.listConnections.mockResolvedValue([
      { id: "child-b", agent_type: "open_code" },
      { id: "child-a", agent_type: "pi" },
    ])
    mocks.getSnapshot.mockImplementation(async (id: string) => ({
      connection_id: id,
      conversation_id: id === "child-a" ? 31 : 42,
    }))
    renderChip(
      <SessionViewerHost>
        <LiveRunsChip
          runs={runs({
            tasks: [],
            subagents: [],
            delegations: children.map((childConnectionId) => ({
              childConnectionId,
              binding: null,
            })),
          })}
          interactive
        />
      </SessionViewerHost>,
      store({ "child-a": { agentType: "pi" } })
    )
    expect(mocks.getSnapshot).not.toHaveBeenCalled()
    for (const [index, childConnectionId] of children.entries()) {
      await userEvent.click(screen.getByRole("button", { name: "2 running" }))
      const list = await screen.findByRole("dialog")
      const rows = within(list).getAllByRole("button", {
        name: m.liveRuns.delegatedFallback,
      })
      await userEvent.click(rows[index])
      const drawer = await screen.findByRole("button", {
        name: `${childConnectionId}:${index === 0 ? 31 : 42}`,
      })
      expect(list).not.toBeInTheDocument()
      await userEvent.click(drawer)
    }
    expect(mocks.attach).toHaveBeenCalledTimes(1)
    expect(mocks.attach).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionId: "child-b",
        agentType: "open_code",
        hydrate: true,
      })
    )
    expect(mocks.detach.mock.calls).toEqual([["child-b"]])
  })

  it("同一子连接的多个抽屉共享订阅，最后一个关闭时才释放", async () => {
    mocks.getSnapshot.mockResolvedValue({
      connection_id: "child-1",
      conversation_id: 31,
    })
    mocks.listConnections.mockResolvedValue([
      { id: "child-1", agent_type: "open_code" },
    ])
    const sharedStore = store()
    const renderViewer = () =>
      renderChip(
        <SessionViewerHost parentConnectionId="parent-1">
          <LiveRunsChip runs={runs({ tasks: [], subagents: [] })} interactive />
        </SessionViewerHost>,
        sharedStore
      )
    const first = renderViewer()
    const second = renderViewer()
    for (const view of [first, second]) {
      await userEvent.click(
        within(view.container).getByRole("button", { name: "1 running" })
      )
      await userEvent.click(
        await screen.findByText(m.liveRuns.delegatedFallback)
      )
      expect(
        await within(view.container).findByText("child-1:31")
      ).toBeVisible()
    }
    expect(mocks.attach).toHaveBeenCalledTimes(1)
    expect(mocks.attach).toHaveBeenCalledWith(
      expect.objectContaining({ parentConnectionId: "parent-1" })
    )
    first.unmount()
    expect(mocks.detach).not.toHaveBeenCalled()
    second.unmount()
    expect(mocks.detach.mock.calls).toEqual([["child-1"]])
  })

  it("父会话重连不会拆掉已打开的子会话订阅", async () => {
    mocks.getSnapshot.mockResolvedValueOnce({
      connection_id: "child-1",
      conversation_id: 31,
    })
    mocks.listConnections.mockResolvedValue([
      { id: "child-1", agent_type: "open_code" },
    ])
    const sharedStore = store()
    const view = (parent: string) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StaticConnectionStoreProvider store={sharedStore}>
          <SessionViewerHost parentConnectionId={parent}>
            <LiveRunsChip
              runs={runs({ tasks: [], subagents: [] })}
              interactive
            />
          </SessionViewerHost>
        </StaticConnectionStoreProvider>
      </NextIntlClientProvider>
    )
    const { rerender } = render(view("parent-a"))
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    await userEvent.click(await screen.findByText(m.liveRuns.delegatedFallback))
    expect(await screen.findByText("child-1:31")).toBeVisible()
    rerender(view("parent-b"))
    expect(mocks.detach).not.toHaveBeenCalled()
    expect(mocks.getSnapshot).toHaveBeenCalledTimes(1)
    expect(screen.getByText("child-1:31")).toBeVisible()
  })

  it("快照错配或连接列表读取失败时允许重试，不打开其他会话", async () => {
    mocks.listConnections.mockRejectedValueOnce(new Error("offline"))
    mocks.listConnections.mockResolvedValue([
      { id: "child-1", agent_type: "open_code" },
    ])
    mocks.getSnapshot
      .mockResolvedValueOnce({ connection_id: "other", conversation_id: 15 })
      .mockResolvedValue({ connection_id: "child-1", conversation_id: 26 })
    renderChip(
      <SessionViewerHost>
        <LiveRunsChip runs={runs({ tasks: [], subagents: [] })} interactive />
      </SessionViewerHost>
    )
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    await userEvent.click(await screen.findByText(m.liveRuns.delegatedFallback))
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await screen.findByText(m.messageList.errorTitle)).toBeVisible()
      expect(mocks.attach).not.toHaveBeenCalled()
      await userEvent.click(
        screen.getByRole("button", { name: m.messageList.errorActionReload })
      )
    }
    expect(await screen.findByText("child-1:26")).toBeVisible()
  })

  it("打开运行中的 OpenCode subagent，按发起调用跟随实时内容", async () => {
    const part = {
      type: "tool-call" as const,
      toolCallId: "call-opencode-2",
      toolName: "subagent",
      input: JSON.stringify({ agent: "explore", description: "Find callers" }),
      state: "input-available" as const,
      agentTranscript: [{ type: "text" as const, text: "Checking routes" }],
    }
    renderChip(
      <StaticDelegationProvider
        value={{
          findByParentToolUseId: () => undefined,
          findByChildConversationId: () => undefined,
          findByTaskId: () => undefined,
          bindingsForParent: () => [],
        }}
      >
        <SessionViewerHost>
          <LiveRunsChip
            runs={collectLiveRuns({
              asyncTasks: [],
              foregroundAgents: [part],
              backgroundTasks: [],
              findLaunchCard: () => null,
              delegatedChildren: [],
              delegationBindings: [],
            })}
            interactive
          />
        </SessionViewerHost>
      </StaticDelegationProvider>
    )
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    const list = await screen.findByRole("dialog")
    await userEvent.click(within(list).getByRole("button"))
    expect(list).not.toBeInTheDocument()
    expect(await screen.findByTestId("agent-call-session-live")).toBeVisible()
    expect(document.body.textContent).toContain("Checking routes")
  })

  it("leaves out the groups with nothing in them", async () => {
    renderChip(
      <LiveRunsChip
        runs={runs({ subagents: [], delegations: [] })}
        interactive
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    const list = await screen.findByRole("dialog")
    expect(within(list).getAllByRole("heading")).toHaveLength(1)
  })

  it("opens the tracked Antigravity command from the running list", async () => {
    const open = vi.fn()
    const commandRuns = collectLiveRuns<
      NonNullable<LiveRunsList["delegations"][number]["binding"]>
    >({
      asyncTasks: [task({ can_stop: false })],
      foregroundAgents: [],
      nativeShellTasks: true,
      backgroundTasks: [
        {
          task_id: "parent/command",
          kind: "shell",
          tool_use_id: "call-command",
          description: "Run PythonRunnerProtocolTest in isolation",
          started_at_ms: 1,
        },
      ],
      findLaunchCard: () => null,
      delegatedChildren: [],
      delegationBindings: [],
    })
    renderChip(
      <SessionViewerHostContext.Provider value={{ open }}>
        <LiveRunsChip runs={commandRuns} interactive />
      </SessionViewerHostContext.Provider>
    )
    await userEvent.click(screen.getByRole("button", { name: "2 running" }))
    expect(screen.queryByRole("button", { name: "pnpm test" })).toBeNull()
    await userEvent.click(
      screen.getByRole("button", {
        name: "Run PythonRunnerProtocolTest in isolation",
      })
    )
    expect(open).toHaveBeenCalledWith({
      kind: "backgroundCommand",
      taskId: "parent/command",
      sessionId: "parent",
      toolCallId: "call-command",
      title: "Run PythonRunnerProtocolTest in isolation",
    })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("opens a running Claude Code sub-agent's live drawer from the running list", async () => {
    const open = vi.fn()
    const part = {
      type: "tool-call" as const,
      toolCallId: "claude-task-1",
      toolName: "Task",
      input: JSON.stringify({
        subagent_type: "Explore",
        description: "Find callers",
      }),
      state: "input-available" as const,
    }
    renderChip(
      <SessionViewerHostContext.Provider value={{ open }}>
        <LiveRunsChip
          runs={runs({
            tasks: [],
            delegations: [],
            subagents: [
              {
                key: "call:claude-task-1",
                part,
                background: false,
                description: null,
                startedAt: null,
              },
            ],
          })}
          interactive
        />
      </SessionViewerHostContext.Provider>
    )
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    const list = await screen.findByRole("dialog")
    await userEvent.click(
      within(list).getByRole("button", { name: /Find callers|Explore/ })
    )
    expect(open).toHaveBeenCalledWith({
      kind: "agentCall",
      toolCallId: "claude-task-1",
      part,
    })
    expect(screen.queryByRole("dialog")).toBeNull()
  })

  it("opens the real drawer for an Antigravity task without a tool call ID", async () => {
    const result = (toolUseId: string, output: string) => ({
      type: "tool_result",
      tool_use_id: toolUseId,
      output_preview: output,
      is_error: false,
    })
    mocks.getConversation.mockResolvedValue({
      turns: [
        {
          id: "turn",
          role: "assistant",
          blocks: [
            result("agy-task:parent/task-67", "TypeScript check started"),
            result("agy-task:parent/task-68", "Unrelated output"),
          ],
        },
      ],
    })
    const commandRuns = collectLiveRuns<
      NonNullable<LiveRunsList["delegations"][number]["binding"]>
    >({
      asyncTasks: [],
      foregroundAgents: [],
      nativeShellTasks: true,
      backgroundTasks: [
        {
          task_id: "parent/task-67",
          kind: "shell",
          tool_use_id: null,
          description: "Verify FE tests, build, and tsc",
          started_at_ms: 1,
        },
      ],
      findLaunchCard: () => null,
      delegatedChildren: [],
      delegationBindings: [],
    })
    renderChip(
      <SessionViewerHost
        activeBackgroundCommands={commandRuns.backgroundCommands}
      >
        <LiveRunsChip runs={commandRuns} interactive />
      </SessionViewerHost>
    )
    await userEvent.click(screen.getByRole("button", { name: "1 running" }))
    await userEvent.click(
      screen.getByRole("button", { name: "Verify FE tests, build, and tsc" })
    )
    const drawer = await screen.findByRole("dialog", {
      name: m.asyncTasks.title,
    })
    expect(
      await within(drawer).findByText("TypeScript check started")
    ).toBeVisible()
    expect(within(drawer).getByText(m.activity.row.taskRunning)).toBeVisible()
    expect(screen.queryByText("Unrelated output")).toBeNull()
    expect(mocks.getConversation).toHaveBeenCalledWith("antigravity", "parent")
  })

  it("stops a task, and keeps the stop on its way through closing the list", async () => {
    let resolveStop: (stopped: boolean) => void = () => {}
    const onStop = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveStop = resolve
        })
    )
    renderChip(
      <LiveRunsChip runs={runs()} interactive onStopAsyncTask={onStop} />
    )
    const chip = screen.getByRole("button", { name: "3 running" })
    await userEvent.click(chip)
    await userEvent.click(
      await screen.findByRole("button", { name: m.asyncTasks.stop })
    )
    expect(onStop).toHaveBeenCalledWith("t1")

    // Closed and opened again before the adapter answered: no second stop.
    await userEvent.keyboard("{Escape}")
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await userEvent.click(chip)
    expect(
      await screen.findByRole("button", { name: m.asyncTasks.stop })
    ).toBeDisabled()

    // The adapter declined: the button comes back, to try again.
    await act(async () => {
      resolveStop(false)
    })
    expect(
      screen.getByRole("button", { name: m.asyncTasks.stop })
    ).toBeEnabled()
  })

  it("offers no stop without a live connection to send it on", async () => {
    renderChip(<LiveRunsChip runs={runs()} interactive />)
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    await screen.findByRole("dialog")
    expect(
      screen.queryByRole("button", { name: m.asyncTasks.stop })
    ).not.toBeInTheDocument()
  })

  it("stops every task that can be stopped at once", async () => {
    const settle = new Map<string, (stopped: boolean) => void>()
    const onStop = vi.fn(
      (taskId: string) =>
        new Promise<boolean>((resolve) => settle.set(taskId, resolve))
    )
    renderChip(
      <LiveRunsChip
        runs={runs({
          tasks: [
            task(),
            task({ task_id: "t2", name: "pnpm dev" }),
            task({ task_id: "t3", name: "watch CI", can_stop: false }),
          ],
          subagents: [],
          delegations: [],
        })}
        interactive
        onStopAsyncTask={onStop}
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    await userEvent.click(
      await screen.findByRole("button", { name: m.liveRuns.stopAll })
    )
    expect(onStop.mock.calls).toEqual([["t1"], ["t2"]])
    // Each row waits for its own answer.
    const rows = () =>
      screen.getAllByRole("button", { name: m.asyncTasks.stop })
    expect(rows()).toHaveLength(2)
    rows().forEach((stop) => expect(stop).toBeDisabled())
    expect(
      screen.getByRole("button", { name: m.liveRuns.stopAll })
    ).toBeDisabled()

    // One the agent declined can be tried again, without the other.
    await act(async () => {
      settle.get("t2")?.(false)
    })
    expect(rows()[0]).toBeDisabled()
    expect(rows()[1]).toBeEnabled()
    await userEvent.click(
      screen.getByRole("button", { name: m.liveRuns.stopAll })
    )
    expect(onStop.mock.calls).toEqual([["t1"], ["t2"], ["t2"]])
  })

  it("offers to stop all only from two tasks that can be stopped", async () => {
    renderChip(
      <LiveRunsChip
        runs={runs({
          tasks: [task(), task({ task_id: "t2", can_stop: false })],
          subagents: [],
          delegations: [],
        })}
        interactive
        onStopAsyncTask={vi.fn()}
      />
    )
    await userEvent.click(screen.getByRole("button", { name: "2 running" }))
    await screen.findByRole("dialog")
    expect(
      screen.queryByRole("button", { name: m.liveRuns.stopAll })
    ).not.toBeInTheDocument()
  })

  describe("Claude background viewer entries", () => {
    const CLAUDE_SESSION = "claude-session-1"

    function claudeRuns(
      overrides: Partial<
        Omit<Parameters<typeof collectLiveRuns>[0], "delegationBindings">
      > = {}
    ) {
      return collectLiveRuns<
        NonNullable<LiveRunsList["delegations"][number]["binding"]>
      >({
        asyncTasks: [],
        foregroundAgents: [],
        backgroundTasks: [],
        findLaunchCard: () => null,
        delegatedChildren: [],
        delegationBindings: [],
        claudeConversationId: CLAUDE_SESSION,
        ...overrides,
      })
    }

    function renderWithHost(runList: LiveRunsList, open = vi.fn()) {
      renderChip(
        <SessionViewerHostContext.Provider value={{ open }}>
          <LiveRunsChip runs={runList} interactive />
        </SessionViewerHostContext.Provider>
      )
      return open
    }

    const BACKGROUND_AGENT = {
      task_id: "agent-a",
      kind: "agent" as const,
      tool_use_id: "toolu_1",
      description: "Survey the runners",
      started_at_ms: 1,
    }

    it("opens a background agent without a launch card, and closes the list", async () => {
      const open = renderWithHost(
        claudeRuns({
          backgroundTasks: [{ ...BACKGROUND_AGENT, tool_use_id: null }],
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "1 running" }))
      await userEvent.click(
        screen.getByRole("button", { name: /Survey the runners/ })
      )
      expect(open).toHaveBeenCalledWith({
        kind: "claudeBackground",
        mode: "agent",
        conversationId: CLAUDE_SESSION,
        agentId: "agent-a",
        title: "Survey the runners",
      })
      expect(screen.queryByRole("dialog")).toBeNull()
    })

    it("opens a background agent whose launch card is loaded", async () => {
      const card = {
        type: "tool-call" as const,
        toolCallId: "toolu_1",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "Explore",
          description: "Survey the runners",
          prompt: "...",
        }),
        state: "output-available" as const,
      }
      const open = renderWithHost(
        claudeRuns({
          backgroundTasks: [BACKGROUND_AGENT],
          findLaunchCard: () => card,
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "1 running" }))
      await userEvent.click(
        screen.getByRole("button", { name: /Survey the runners/ })
      )
      expect(open).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "claudeBackground",
          mode: "agent",
          conversationId: CLAUDE_SESSION,
          agentId: "agent-a",
        })
      )
      expect(screen.queryByRole("dialog")).toBeNull()
    })

    it("opens a workflow task by its tool call ID", async () => {
      const open = renderWithHost(
        claudeRuns({
          asyncTasks: [
            task({
              task_id: "air-1",
              name: "release-check",
              task_type: "workflow",
              tool_call_id: "toolu_wf1",
            }),
          ],
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "1 running" }))
      await userEvent.click(
        screen.getByRole("button", { name: "release-check" })
      )
      expect(open).toHaveBeenCalledWith({
        kind: "claudeBackground",
        mode: "workflow",
        conversationId: CLAUDE_SESSION,
        workflowId: "toolu_wf1",
        title: "release-check",
      })
      expect(screen.queryByRole("dialog")).toBeNull()
    })

    it("falls back to the task ID for a workflow without a tool call ID", async () => {
      const open = renderWithHost(
        claudeRuns({
          asyncTasks: [
            task({
              task_id: "air-1",
              name: "release-check",
              task_type: "workflow",
            }),
          ],
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "1 running" }))
      await userEvent.click(
        screen.getByRole("button", { name: "release-check" })
      )
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "workflow", workflowId: "air-1" })
      )
    })

    it("offers no entries off a Claude connection", async () => {
      const open = renderWithHost(
        claudeRuns({
          claudeConversationId: null,
          asyncTasks: [
            task({
              task_id: "air-1",
              name: "release-check",
              task_type: "workflow",
              tool_call_id: "toolu_wf1",
            }),
          ],
          backgroundTasks: [{ ...BACKGROUND_AGENT, tool_use_id: null }],
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "2 running" }))
      await screen.findByRole("dialog")
      expect(screen.queryByRole("button", { name: "release-check" })).toBeNull()
      expect(
        screen.queryByRole("button", { name: /Survey the runners/ })
      ).toBeNull()
      expect(open).not.toHaveBeenCalled()
    })

    it("falls back to the launch call's live drawer off a Claude connection", async () => {
      const card = {
        type: "tool-call" as const,
        toolCallId: "toolu_1",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "Explore",
          description: "Survey the runners",
          prompt: "...",
        }),
        state: "output-available" as const,
      }
      const open = renderWithHost(
        claudeRuns({
          claudeConversationId: null,
          backgroundTasks: [BACKGROUND_AGENT],
          findLaunchCard: () => card,
        })
      )
      await userEvent.click(screen.getByRole("button", { name: "1 running" }))
      await userEvent.click(
        screen.getByRole("button", { name: /Survey the runners/ })
      )
      expect(open).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledWith({
        kind: "agentCall",
        toolCallId: "toolu_1",
        part: card,
      })
      expect(screen.queryByRole("dialog")).toBeNull()
    })

    it("offers no entries without a viewer host", async () => {
      renderChip(
        <LiveRunsChip
          runs={claudeRuns({
            asyncTasks: [
              task({
                task_id: "air-1",
                name: "release-check",
                task_type: "workflow",
              }),
            ],
          })}
          interactive
        />
      )
      await userEvent.click(screen.getByRole("button", { name: "1 running" }))
      await screen.findByRole("dialog")
      expect(screen.queryByRole("button", { name: "release-check" })).toBeNull()
    })
  })

  it("marks the chip while a delegated sub-agent waits on the user", () => {
    mocks.openRequests.set(7, [
      { request_id: "r1", response_route: "live", type: "unknown" },
    ])
    renderChip(
      <LiveRunsChip
        runs={runs({
          delegations: [
            {
              childConnectionId: "child-1",
              binding: {
                parentToolUseId: "toolu_1",
                childConnectionId: "child-1",
                childConversationId: 7,
                agentType: "claude_code",
                status: "running",
              } as never,
            },
          ],
        })}
        interactive
      />
    )
    expect(
      screen.getByRole("button", {
        name: `3 running · ${m.liveRuns.awaiting}`,
      })
    ).toBeVisible()
  })

  it("closes the list and stops answering while the row slides away", async () => {
    const { rerender } = renderChip(<LiveRunsChip runs={runs()} interactive />)
    await userEvent.click(screen.getByRole("button", { name: "3 running" }))
    expect(await screen.findByRole("dialog")).toBeVisible()
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <StaticConnectionStoreProvider store={store()}>
          <LiveRunsChip runs={runs()} interactive={false} />
        </StaticConnectionStoreProvider>
      </NextIntlClientProvider>
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "3 running" })).toBeDisabled()
  })

  it("pauses elapsed ticks while mounted inside a hidden tab host", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-12-09T12:00:10Z"))
      const startedAt = Date.now() - 10_000
      const listRuns = runs({
        tasks: [],
        delegations: [],
        subagents: [
          {
            key: "bg:a1",
            part: null,
            background: true,
            description: "Survey the runners",
            startedAt,
          },
        ],
      })
      const tree = (hidden: boolean) => (
        <NextIntlClientProvider locale="en" messages={enMessages}>
          <StaticConnectionStoreProvider store={store()}>
            <OverlayHostHiddenProvider hidden={hidden}>
              <LiveRunsGroups
                runs={listRuns}
                stopping={new Set()}
                onNavigate={vi.fn()}
              />
            </OverlayHostHiddenProvider>
          </StaticConnectionStoreProvider>
        </NextIntlClientProvider>
      )

      const { rerender } = render(tree(false))
      expect(screen.getByText(/10s/)).toBeVisible()

      rerender(tree(true))
      act(() => vi.advanceTimersByTime(5_000))
      // Frozen while hidden: no timer tick runs for an invisible tab.
      expect(screen.getByText(/10s/)).toBeInTheDocument()

      rerender(tree(false))
      expect(screen.getByText(/15s/)).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("LiveRunsGroups: collab sub-agent ops", () => {
  const CHILD = "019a1cf0-5aaa-7bbb-8ccc-0123456789ab"
  // A running codex / TRAE CLI `wait` on one child, as the live stream
  // classifies it (`isCodexCollabInput`).
  const waitPart: AdaptedToolCallPart = {
    type: "tool-call",
    toolCallId: "call-wait",
    toolName: "collab_agent",
    input: JSON.stringify({
      prompt: "",
      senderThreadId: "t-main",
      receiverThreadIds: [CHILD],
      agentsStates: { [CHILD]: { status: "running", message: null } },
      status: "inProgress",
      [COLLAB_OP_KEY]: "wait_agent",
    }),
    state: "input-available",
  }

  function renderGroups(agentType: AgentType, part = waitPart) {
    const open = vi.fn()
    const onNavigate = vi.fn()
    renderChip(
      <TurnAgentProvider value={{ agentType, conversationId: 1 }}>
        <SessionViewerHostContext.Provider value={{ open }}>
          <LiveRunsGroups
            runs={runs({
              tasks: [],
              delegations: [],
              subagents: [
                {
                  key: `fg:${part.toolCallId}`,
                  part,
                  background: false,
                  description: null,
                  startedAt: null,
                },
              ],
            })}
            stopping={new Set()}
            onNavigate={onNavigate}
          />
        </SessionViewerHostContext.Provider>
      </TurnAgentProvider>
    )
    return { open, onNavigate }
  }

  it("says what the op is, not that a sub-agent is starting", () => {
    renderGroups("trae")
    expect(screen.getByText(`${m.collabAgent.opWait} #019a1cf0`)).toBeVisible()
    expect(screen.queryByText(m.contentParts.agentFallbackTitle)).toBeNull()
    // TRAE CLI's child thread is no session codeg can read: nothing to open.
    expect(screen.queryByRole("button")).toBeNull()
  })

  it("Codex 未返回子会话编号时按发起调用打开实时抽屉", async () => {
    const part = {
      ...waitPart,
      toolCallId: "call-spawn",
      input: JSON.stringify({
        prompt: "检查构建",
        senderThreadId: "t-main",
        receiverThreadIds: [],
        agentsStates: {},
        status: "inProgress",
        [COLLAB_OP_KEY]: "spawn_agent",
      }),
    }
    const { open, onNavigate } = renderGroups("codex", part)
    await userEvent.click(screen.getByRole("button", { name: /检查构建/ }))
    expect(onNavigate).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledWith({
      kind: "agentCall",
      toolCallId: "call-spawn",
      part,
    })
  })

  it("opens a codex child's session from its row", async () => {
    const { open, onNavigate } = renderGroups("codex")
    await userEvent.click(
      screen.getByRole("button", { name: `${m.collabAgent.opWait} #019a1cf0` })
    )
    expect(onNavigate).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "agentSession",
        sessionId: CHILD,
        agentType: "codex",
        live: true,
      })
    )
  })
})

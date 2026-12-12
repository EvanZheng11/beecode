import { act, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  openFilePreview: vi.fn(),
  getConversation: vi.fn(),
}))

vi.mock("@/contexts/workspace-context", () => ({
  useWorkspaceActions: () => ({ openFilePreview: mocks.openFilePreview }),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  getConversation: mocks.getConversation,
}))

import enMessages from "@/i18n/messages/en.json"
import {
  StaticConnectionStoreProvider,
  type ConnectionState,
  type ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import { EMPTY_ATTENTION_INDEX } from "@/lib/conversation-attention"
import { collectLiveRuns } from "@/lib/live-runs"
import type { AsyncTaskRecord } from "@/lib/types"
import { LiveRunsChip, type LiveRunsList } from "./live-runs-chip"
import { SessionViewerHost } from "./session-viewer-host"
import { SessionViewerHostContext } from "./session-viewer-host-context"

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
  mocks.openFilePreview.mockReset()
  mocks.getConversation.mockReset()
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
    renderChip(
      <LiveRunsChip runs={runs()} interactive />,
      store({
        "child-1": {
          pendingPermission: {
            request_id: "r1",
          } as ConnectionState["pendingPermission"],
          pendingAskQuestion: null,
          pendingPlanApproval: null,
        },
      })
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
})

import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { SubAgentOverlay } from "./sub-agent-overlay"
import enMessages from "@/i18n/messages/en.json"
import {
  SessionViewerHostContext,
  type SessionViewerRequest,
} from "@/components/message/session-viewer-host-context"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { COLLAB_AGENT_TOOL_NAME, COLLAB_OP_KEY } from "@/lib/collab-tool"
import type { DelegationBinding } from "@/contexts/delegation-context"
import type { DelegationCardSource } from "@/hooks/use-delegation-card-model"

const teamViewer = vi.hoisted(() => ({
  tryOpenTeamViewerFromDelegation: vi.fn(() => false),
  openTeamViewerAttempt: vi.fn(() => true),
}))
vi.mock("@/components/agent-team/viewer-store", () => ({
  tryOpenTeamViewerFromDelegation: teamViewer.tryOpenTeamViewerFromDelegation,
  openTeamViewerAttempt: teamViewer.openTeamViewerAttempt,
}))
const { tryOpenTeamViewerFromDelegation } =
  await import("@/components/agent-team/viewer-store")
const mockedTeamOpen = vi.mocked(tryOpenTeamViewerFromDelegation)

// The rows resolve their model from `useDelegatedSubSession` (live binding) and
// the connections store (child pending-permission). Stub both — the same
// contexts DelegatedSubThread's own test stubs.
vi.mock("@/hooks/use-delegated-sub-session", () => ({
  useDelegatedSubSession: vi.fn(),
}))

vi.mock("@/contexts/acp-connections-context", async () => {
  const actual = await vi.importActual<
    typeof import("@/contexts/acp-connections-context")
  >("@/contexts/acp-connections-context")
  return {
    ...actual,
    useConnectionStore: () => ({
      subscribeKey: () => () => {},
      getConnection: () => undefined,
      getConnectPending: () => undefined,
      getConnectError: () => undefined,
      getActiveKey: () => null,
      subscribeActiveKey: () => () => {},
    }),
  }
})

// SubAgentSessionDialog pulls in MessageListView + the runtime provider tree.
// Stub it to a sentinel exposing the open state + target conversation id.
vi.mock("@/components/message/sub-agent-session-dialog", () => ({
  SubAgentSessionDialog: ({
    open,
    childConversationId,
  }: {
    open: boolean
    childConversationId: number
  }) =>
    open ? (
      <div
        data-testid="sub-agent-session-dialog"
        data-conversation-id={childConversationId}
      />
    ) : null,
}))

const { useDelegatedSubSession } =
  await import("@/hooks/use-delegated-sub-session")
const mockedHook = vi.mocked(useDelegatedSubSession)

/** Per-parentToolUseId binding map the mocked hook reads from. */
let bindings: Record<string, DelegationBinding | undefined> = {}

function bindingOf(overrides: Partial<DelegationBinding>): DelegationBinding {
  return {
    parentConnectionId: "p1",
    parentToolUseId: "pt-1",
    childConnectionId: "c1",
    childConversationId: 99,
    agentType: "codex",
    status: "running",
    task: null,
    taskId: null,
    assistantId: null,
    assistantName: null,
    botUid: null,
    ...overrides,
  }
}

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

function source(
  parentToolUseId: string,
  args: Record<string, unknown>
): DelegationCardSource {
  return { parentToolUseId, input: JSON.stringify(args) }
}

describe("SubAgentOverlay", () => {
  beforeEach(() => {
    bindings = {}
    mockedTeamOpen.mockReset()
    mockedTeamOpen.mockReturnValue(false)
    mockedHook.mockReset()
    mockedHook.mockImplementation((id: string) => ({
      binding: bindings[id],
      detail: null,
      loading: false,
      error: null,
    }))
  })

  it("renders nothing when there are no delegations", () => {
    const { container } = renderWithIntl(
      <SubAgentOverlay delegations={[]} overlayKey="k-empty" />
    )
    expect(container.firstChild).toBeNull()
  })

  it("collapses to a pill summarizing the count by default", () => {
    const delegations = [
      source("pt-1", { agent_type: "codex", task: "Investigate flaky test" }),
      source("pt-2", { agent_type: "claude_code", task: "Write the fix" }),
    ]
    renderWithIntl(
      <SubAgentOverlay delegations={delegations} overlayKey="k-1" />
    )
    expect(screen.getByText("Sub-agents 2")).toBeInTheDocument()
    // Rows are hidden while collapsed.
    expect(screen.queryByText("Investigate flaky test")).not.toBeInTheDocument()
  })

  it("clicking the pill expands the list with icon/name/task per sub-agent", () => {
    const delegations = [
      source("pt-1", { agent_type: "codex", task: "Investigate flaky test" }),
      source("pt-2", { agent_type: "claude_code", task: "Write the fix" }),
    ]
    renderWithIntl(
      <SubAgentOverlay delegations={delegations} overlayKey="k-2" />
    )
    fireEvent.click(screen.getByText("Sub-agents 2").closest("button")!)

    // Header title + both rows (one per delegation).
    expect(screen.getByText("Sub-agents")).toBeInTheDocument()
    expect(screen.getAllByTestId("sub-agent-row")).toHaveLength(2)
    expect(screen.getByText("Investigate flaky test")).toBeInTheDocument()
    expect(screen.getByText("Write the fix")).toBeInTheDocument()
  })

  it("names a row after the assistant it runs as", () => {
    bindings["pt-1"] = bindingOf({
      assistantId: 3,
      assistantName: "Reviewer",
      botUid: null,
      agentType: "codex",
    })
    renderWithIntl(
      <SubAgentOverlay
        delegations={[source("pt-1", { assistant_id: 3, task: "Review" })]}
        overlayKey="k-assistant"
      />
    )
    fireEvent.click(screen.getByText("Sub-agents 1").closest("button")!)
    expect(screen.getByTestId("sub-agent-row")).toHaveTextContent(
      "Reviewer · Codex"
    )
  })

  it("opens the child session dialog when a row with a child id is clicked", () => {
    bindings["pt-1"] = bindingOf({
      parentToolUseId: "pt-1",
      childConversationId: 77,
      status: "running",
    })
    const delegations = [
      source("pt-1", { agent_type: "codex", task: "Investigate flaky test" }),
    ]
    renderWithIntl(
      <SubAgentOverlay
        delegations={delegations}
        overlayKey="k-3"
        defaultExpanded
      />
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()

    fireEvent.click(
      screen.getByText("Investigate flaky test").closest("button")!
    )

    const dialog = screen.getByTestId("sub-agent-session-dialog")
    expect(dialog).toBeInTheDocument()
    expect(dialog).toHaveAttribute("data-conversation-id", "77")
  })

  it("委派行把执行编号、委派编号和子会话编号分开交给团队查看器", () => {
    bindings["pt-1"] = bindingOf({
      parentToolUseId: "pt-1",
      taskId: "d1",
      childConversationId: 77,
    })
    renderWithIntl(
      <SessionViewerHostContext.Provider
        value={{ open: () => {}, parentConversationId: 7 }}
      >
        <SubAgentOverlay
          delegations={[
            source("pt-1", { agent_type: "codex", task: "查证停更" }),
          ]}
          overlayKey="k-team-hints"
          defaultExpanded
        />
      </SessionViewerHostContext.Provider>
    )
    fireEvent.click(screen.getByText("查证停更").closest("button")!)
    expect(mockedTeamOpen).toHaveBeenCalledWith(7, {
      attemptId: "pt-1",
      delegationId: "d1",
      childConversationId: 77,
    })
  })

  it("renders a graceful fallback row for a delegation with unparseable input", () => {
    const delegations = [
      source("pt-1", { agent_type: "codex", task: "Real task" }),
      { parentToolUseId: "pt-2", input: "not-json" } as DelegationCardSource,
    ]
    renderWithIntl(
      <SubAgentOverlay
        delegations={delegations}
        overlayKey="k-4"
        defaultExpanded
      />
    )
    // The collapsed count never disagrees with the list: both rows render.
    expect(screen.getAllByTestId("sub-agent-row")).toHaveLength(2)
    expect(screen.getByText("Real task")).toBeInTheDocument()
    // The unresolvable one degrades to the "Sub-agent" (unknown agent) label.
    expect(screen.getByText("Sub-agent")).toBeInTheDocument()
  })

  it("renders fallback rows even when every delegation is unresolvable", () => {
    const delegations = [
      { parentToolUseId: "pt-1", input: "not-json" } as DelegationCardSource,
      { parentToolUseId: "pt-2", input: "also-bad" } as DelegationCardSource,
    ]
    renderWithIntl(
      <SubAgentOverlay
        delegations={delegations}
        overlayKey="k-5"
        defaultExpanded
      />
    )
    expect(screen.getAllByTestId("sub-agent-row")).toHaveLength(2)
    expect(screen.getAllByText("Sub-agent")).toHaveLength(2)
  })

  it("shows the broker task id (short, #-prefixed) after each agent name", () => {
    const delegations: DelegationCardSource[] = [
      {
        ...source("pt-1", { agent_type: "codex", task: "Investigate" }),
        // The ack output carries the broker-minted task_id.
        output: JSON.stringify({ task_id: "abc12345def67890" }),
      },
    ]
    renderWithIntl(
      <SubAgentOverlay
        delegations={delegations}
        overlayKey="k-taskid"
        defaultExpanded
      />
    )
    // Truncated to 8 chars in the row, full id in the tooltip.
    const badge = screen.getByText("#abc12345")
    expect(badge).toBeInTheDocument()
    expect(badge).toHaveAttribute("title", "abc12345def67890")
  })

  it("omits the task id badge when no id has been minted yet", () => {
    const delegations = [
      source("pt-1", { agent_type: "codex", task: "Investigate" }),
    ]
    renderWithIntl(
      <SubAgentOverlay
        delegations={delegations}
        overlayKey="k-noid"
        defaultExpanded
      />
    )
    expect(screen.getByTestId("sub-agent-row")).toBeInTheDocument()
    expect(screen.queryByText(/^#/)).not.toBeInTheDocument()
  })

  it("includes native sub-agent calls in the count, dedupes against delegations, and renders name/description/status", () => {
    const delegations = [
      source("pt-1", { agent_type: "codex", task: "Delegated task" }),
    ]
    const nativeSubAgents: AdaptedToolCallPart[] = [
      // 同一 toolCallId 已经在 delegations 里，不重复计算
      {
        type: "tool-call",
        toolCallId: "pt-1",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "Explore",
          description: "Duplicate should be skipped",
        }),
        state: "input-available",
      },
      {
        type: "tool-call",
        toolCallId: "nat-1",
        toolName: "Task",
        input: JSON.stringify({
          subagent_type: "Explore",
          description: "Inspect the codebase",
        }),
        state: "input-available",
      },
      {
        type: "tool-call",
        toolCallId: "nat-2",
        toolName: "Agent",
        input: JSON.stringify({
          subagent_type: "Reviewer",
          description: "Check edge cases",
        }),
        state: "output-error",
        errorText: "boom",
      },
    ]

    renderWithIntl(
      <SubAgentOverlay
        delegations={delegations}
        nativeSubAgents={nativeSubAgents}
        overlayKey="k-mixed"
      />
    )
    // 1 delegation + 2 unique native = 3
    expect(screen.getByText("Sub-agents 3")).toBeInTheDocument()
    fireEvent.click(screen.getByText("Sub-agents 3").closest("button")!)

    expect(screen.getAllByTestId("sub-agent-row")).toHaveLength(1)
    expect(screen.getAllByTestId("native-sub-agent-row")).toHaveLength(2)
    expect(screen.getByText("Explore")).toBeInTheDocument()
    expect(screen.getByText("Inspect the codebase")).toBeInTheDocument()
    expect(screen.getByText("Reviewer")).toBeInTheDocument()
    expect(screen.getByText("Check edge cases")).toBeInTheDocument()
  })

  it("opens agentCall in viewerHost when clicking a native sub-agent without a child session", () => {
    const opened: SessionViewerRequest[] = []
    const part: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "nat-call-1",
      toolName: "Task",
      input: JSON.stringify({
        subagent_type: "Explore",
        description: "Find callers",
      }),
      state: "input-available",
    }

    renderWithIntl(
      <SessionViewerHostContext.Provider
        value={{ open: (req) => opened.push(req) }}
      >
        <SubAgentOverlay
          delegations={[]}
          nativeSubAgents={[part]}
          overlayKey="k-nat-call"
          defaultExpanded
        />
      </SessionViewerHostContext.Provider>
    )

    fireEvent.click(screen.getByTestId("native-sub-agent-row"))
    expect(opened).toEqual([
      { kind: "agentCall", toolCallId: "nat-call-1", part },
    ])
  })

  it("opens agentSession in viewerHost when clicking a native sub-agent with childSessionId or a codex collab spawn", () => {
    const opened: SessionViewerRequest[] = []
    const threadUuid = "019f07aa-f57b-7000-8000-1234567890ab"
    const antigravityPart: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "nat-agy-1",
      toolName: "Agent",
      input: JSON.stringify({
        subagent_type: "research",
        description: "Search docs",
      }),
      state: "output-available",
      meta: { antigravitySubagent: { childSessionId: "agy-child-1" } },
    }
    const collabPart: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "nat-collab-1",
      toolName: COLLAB_AGENT_TOOL_NAME,
      input: JSON.stringify({
        [COLLAB_OP_KEY]: "spawnAgent",
        prompt: "Build the module",
        senderThreadId: "sender-1",
        receiverThreadIds: [threadUuid],
        agentsStates: {
          [threadUuid]: { status: "running", message: null },
        },
      }),
      state: "input-available",
    }

    renderWithIntl(
      <SessionViewerHostContext.Provider
        value={{ open: (req) => opened.push(req) }}
      >
        <SubAgentOverlay
          delegations={[]}
          nativeSubAgents={[antigravityPart, collabPart]}
          overlayKey="k-nat-session"
          defaultExpanded
        />
      </SessionViewerHostContext.Provider>
    )

    const rows = screen.getAllByTestId("native-sub-agent-row")
    expect(rows).toHaveLength(2)
    fireEvent.click(rows[0]!)
    fireEvent.click(rows[1]!)

    expect(opened).toEqual([
      {
        kind: "agentSession",
        sessionId: "agy-child-1",
        agentType: "antigravity",
        subagentType: "research",
        description: "Search docs",
        live: false,
      },
      {
        kind: "agentSession",
        sessionId: threadUuid,
        agentType: "codex",
        subagentType: null,
        description: null,
        live: true,
      },
    ])
  })

  it("renders a non-clickable row when neither child session nor viewerHost is available", () => {
    const part: AdaptedToolCallPart = {
      type: "tool-call",
      toolCallId: "nat-no-host",
      toolName: "Agent",
      input: JSON.stringify({
        subagent_type: "Explore",
        description: "No host here",
      }),
      state: "output-available",
    }

    renderWithIntl(
      <SubAgentOverlay
        delegations={[]}
        nativeSubAgents={[part]}
        overlayKey="k-no-host"
        defaultExpanded
      />
    )

    const row = screen.getByTestId("native-sub-agent-row")
    expect(row.tagName).toBe("DIV")
  })
})

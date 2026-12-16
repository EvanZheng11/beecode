/**
 * 真实 useAgentTeam 快照从消息流、浮动列表和运行中入口打开原团队抽屉的回归。
 *
 * 这里传入的是后端形状的 TeamSnapshot，不构造 delegate_to_agent 工具调用：
 * 团队执行没有对应工具卡片时，三个入口仍须指向同一 runId + attemptId。
 */
import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  StaticConnectionStoreProvider,
  type ConnectionState,
  type ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import {
  StaticDelegationProvider,
  type DelegationBinding,
} from "@/contexts/delegation-context"
import { EMPTY_ATTENTION_INDEX } from "@/lib/conversation-attention"
import type { TeamSnapshot } from "@/lib/agent-team-types"
import type {
  AsyncTaskRecord,
  DbConversationDetail,
  MessageTurn,
} from "@/lib/types"
import {
  resetConversationRuntimeStore,
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import type { ThreadRenderItem } from "./message-list-view"

const teamViewer = vi.hoisted(() => ({
  open: vi.fn(),
  openTeamViewerAttempt: vi.fn(() => true),
  tryOpenTeamViewerFromDelegation: vi.fn(() => false),
}))
vi.mock("@/components/agent-team/viewer-store", () => ({
  openTeamViewerAttempt: teamViewer.openTeamViewerAttempt,
  tryOpenTeamViewerFromDelegation: teamViewer.tryOpenTeamViewerFromDelegation,
}))
const { openTeamViewerAttempt } =
  await import("@/components/agent-team/viewer-store")

const rendered = vi.hoisted(() => ({
  rows: [] as ThreadRenderItem[],
}))

vi.mock("@/lib/api", () => ({
  getFolderConversation: vi.fn(() => new Promise(() => {})),
  getFolderConversationTurns: vi.fn(),
  getFolderConversationOutline: vi.fn(() => new Promise(() => {})),
  readFileBase64: vi.fn(),
  readWorkspaceFileBase64: vi.fn(),
}))
vi.mock("@/stores/personal-agent-roster-store", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/stores/personal-agent-roster-store")
  >()),
  useRoster: () => null,
}))
vi.mock("@/components/message/virtualized-message-thread", () => ({
  VirtualizedMessageThread: ({
    items,
    renderItem,
  }: {
    items: ThreadRenderItem[]
    renderItem: (item: ThreadRenderItem, index: number) => ReactNode
  }) => {
    rendered.rows = items
    return (
      <div>
        {items.map((item, index) => (
          <div key={item.key}>{renderItem(item, index)}</div>
        ))}
      </div>
    )
  },
}))
vi.mock("@/components/ai-elements/message-thread", () => ({
  MessageThread: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  MessageThreadScrollButton: () => null,
}))
vi.mock("use-stick-to-bottom", () => ({
  useStickToBottomContext: () => ({ scrollToBottom: () => {} }),
}))
vi.mock("@/components/chat/agent-plan-overlay", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/components/chat/agent-plan-overlay")
  >()),
  AgentPlanOverlay: () => null,
}))
vi.mock("@/components/message/sub-agent-session-dialog", () => ({
  SubAgentSessionDialog: () => null,
}))
vi.mock("@/components/message/session-viewer-host", async () => {
  const { useSessionViewerHost } =
    await import("@/components/message/session-viewer-host-context")
  return {
    SessionViewerHost: ({ children }: { children: ReactNode }) => (
      <>{children}</>
    ),
    useSessionViewerHost,
  }
})
vi.mock("@/components/message/selection-action-bubble", () => ({
  SelectionActionBubble: () => null,
}))
vi.mock("@/components/message/use-transcript-known-invocations", () => ({
  useTranscriptKnownInvocations: () => null,
}))
vi.mock("@/hooks/use-model-labels", () => ({
  useModelLabels: () => (id: string | null | undefined) => id ?? null,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useChatAnimationsEnabled: () => false,
}))
vi.mock("@/contexts/workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/workspace-context")>()),
  useWorkspaceActions: () => ({ openFilePreview: vi.fn() }),
}))
vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => "page",
}))

import { SessionViewerHostContext } from "@/components/message/session-viewer-host-context"
import {
  MessageListView,
  dedupeTeamAttempts,
  type LiveRunsSource,
} from "./message-list-view"

const CID = 41
const at = (n: number) => new Date(1_700_000_000_000 + n * 1000).toISOString()

const TURNS: MessageTurn[] = [
  {
    id: "u1",
    role: "user",
    blocks: [{ type: "text", text: "定位停更" }],
    timestamp: at(1),
  },
  {
    id: "a1",
    role: "assistant",
    blocks: [{ type: "text", text: "已派出队友" }],
    timestamp: at(2),
  },
]

function detail(): DbConversationDetail {
  return {
    summary: {
      id: CID,
      folder_id: 1,
      agent_type: "claude_code",
      title: "t",
      title_locked: false,
      status: "in_progress",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "ext-41",
      message_count: TURNS.length,
      child_count: 0,
      created_at: at(0),
      updated_at: at(1),
      pinned_at: null,
    },
    turns: TURNS,
    session_stats: null,
  }
}

const settings: TeamSnapshot["settings"] = {
  maxParallel: 1,
  fallback: "off",
  allowTemp: false,
  strictEffort: false,
  candidates: {},
}

function teamSnapshot(): TeamSnapshot {
  return {
    enabled: true,
    settings,
    run: {
      id: "run-9",
      revision: 1,
      status: "running",
      plan: {
        goal: "定位停更",
        members: [{ id: "m1", name: "复现员", candidates: [] }],
        tasks: [
          {
            id: "t1",
            memberId: "m1",
            title: "复现停更",
            prompt: "试两种关闭顺序",
            dependsOn: [],
            access: "read",
          },
        ],
      },
      settings,
      tasks: { t1: "running" },
      attempts: [
        {
          id: "attempt-1",
          taskId: "t1",
          memberId: "m1",
          candidate: 0,
          delegationId: "deleg-1",
          childConversationId: 101,
          status: "running",
        },
      ],
      messages: [],
      disputes: [],
      events: [],
    },
  }
}

const EMPTY_CONNECTION_STORE: ConnectionStoreApi = {
  getConnection: () => undefined,
  getConnectPending: () => undefined,
  getConnectError: () => undefined,
  getActiveKey: () => null,
  subscribeKey: () => () => {},
  subscribeActiveKey: () => () => {},
  getAttention: () => EMPTY_ATTENTION_INDEX,
  subscribeAttention: () => () => {},
}

const NO_RUNS: LiveRunsSource = {
  connectionId: "conn-1",
  asyncTasks: [] as AsyncTaskRecord[],
  backgroundTasks: [],
  delegatedChildren: [],
}

function seed(): void {
  const session: ConversationRuntimeSession = {
    conversationId: CID,
    externalId: "ext-41",
    dbConversationId: CID,
    detail: detail(),
    detailLoading: false,
    detailError: null,
    acpLoadError: null,
    localTurns: [],
    backgroundTurns: [],
    pendingBackgroundSettlements: [],
    pendingCancelledTurnReports: null,
    optimisticTurns: [],
    liveMessage: null,
    syncState: "idle",
    activeTurnToken: null,
    lastTurnOwned: false,
    liveOwnsActiveTurn: false,
    delegationKickoffText: null,
    sessionStats: null,
    historyAssistantBaseline: null,
    batchBoundaryIndex: null,
    batchBoundaryPrefixHash: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingOutOfTurnContent: false,
    pendingCleanup: false,
  }
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[CID, session]]),
  })
}

function view(
  snapshot: TeamSnapshot,
  liveRuns: LiveRunsSource = NO_RUNS,
  bindings: readonly DelegationBinding[] = [],
  store = EMPTY_CONNECTION_STORE
) {
  return (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StaticConnectionStoreProvider store={store}>
        <StaticDelegationProvider
          value={{
            findByParentToolUseId: (id) =>
              bindings.find((binding) => binding.parentToolUseId === id),
            findByChildConversationId: (id) =>
              bindings.find((binding) => binding.childConversationId === id),
            findByTaskId: (id) =>
              bindings.find((binding) => binding.taskId === id),
            bindingsForParent: () => [...bindings],
          }}
        >
          <SessionViewerHostContext.Provider
            value={{ open: teamViewer.open, parentConversationId: CID }}
          >
            <MessageListView
              conversationId={CID}
              imageRoot={null}
              agentType="claude_code"
              availableCommands={[]}
              connStatus="connected"
              liveRuns={liveRuns}
              teamSnapshot={snapshot}
            />
          </SessionViewerHostContext.Provider>
        </StaticDelegationProvider>
      </StaticConnectionStoreProvider>
    </NextIntlClientProvider>
  )
}

function delegationBinding(
  overrides: Partial<DelegationBinding> = {}
): DelegationBinding {
  return {
    parentConnectionId: "conn-1",
    parentToolUseId: "attempt-1",
    childConnectionId: "child-team",
    childConversationId: 101,
    agentType: "codex",
    status: "running",
    task: "查证停更",
    taskId: "deleg-1",
    assistantId: null,
    assistantName: null,
    botUid: null,
    ...overrides,
  }
}

beforeEach(() => {
  resetConversationRuntimeStore()
  rendered.rows = []
  vi.mocked(teamViewer.open).mockClear()
  vi.mocked(openTeamViewerAttempt).mockClear()
  vi.mocked(openTeamViewerAttempt).mockReturnValue(true)
  seed()
})

afterEach(() => {
  cleanup()
  resetConversationRuntimeStore()
  vi.restoreAllMocks()
})

describe("MessageListView: 真实团队快照入口", () => {
  it("消息流、浮动列表和运行中入口都固定真实 runId + attemptId", async () => {
    render(view(teamSnapshot()))

    const teamItem = rendered.rows.find((item) => item.kind === "team-attempts")
    expect(teamItem).toBeDefined()
    expect(
      rendered.rows.filter((item) => item.kind === "team-attempts")
    ).toHaveLength(1)

    const timelineRow = screen.getAllByTestId("team-sub-agent-row")[0]!
    expect(timelineRow).toHaveAttribute("data-run-id", "run-9")
    expect(timelineRow).toHaveAttribute("data-attempt-id", "attempt-1")
    await userEvent.click(timelineRow)
    expect(openTeamViewerAttempt).toHaveBeenCalledWith(
      CID,
      expect.objectContaining({
        runId: "run-9",
        attempt: expect.objectContaining({ id: "attempt-1" }),
      })
    )

    const chip = screen.getByRole("button", { name: "1 running" })
    await userEvent.click(chip)
    const liveRow = await screen.findByTestId("team-live-run-row")
    expect(liveRow).toHaveAttribute("data-attempt-id", "attempt-1")
    await userEvent.click(liveRow)
    expect(openTeamViewerAttempt).toHaveBeenCalledTimes(2)

    await userEvent.click(
      screen.getByText(
        enMessages.Folder.chat.subAgentOverlay.collapsedSummary.replace(
          "{count}",
          "1"
        )
      )
    )
    const rows = screen.getAllByTestId("team-sub-agent-row")
    expect(rows).toHaveLength(2)
    await userEvent.click(rows[1]!)
    expect(openTeamViewerAttempt).toHaveBeenCalledTimes(3)
    expect(
      vi
        .mocked(openTeamViewerAttempt)
        .mock.calls.every(
          ([conversationId, item]) =>
            conversationId === CID &&
            item.runId === "run-9" &&
            item.attempt.id === "attempt-1"
        )
    ).toBe(true)
  })

  it("父连接子连接与团队快照同一执行时只显示团队一行", async () => {
    render(
      view(teamSnapshot(), { ...NO_RUNS, delegatedChildren: ["child-team"] }, [
        delegationBinding(),
      ])
    )

    const chip = screen.getByRole("button", { name: "1 running" })
    await userEvent.click(chip)
    expect(await screen.findAllByTestId("team-live-run-row")).toHaveLength(1)
    expect(screen.queryByText("查证停更")).toBeNull()
  })

  it("队友从启动到运行与普通委派各计一次，保留待处理提示并分别打开目标", async () => {
    const plain = delegationBinding({
      parentToolUseId: "call-plain",
      childConnectionId: "child-plain",
      childConversationId: 202,
      task: "普通委派查日志",
      taskId: "deleg-plain",
    })
    const live = {
      ...NO_RUNS,
      delegatedChildren: ["child-team", "child-plain"],
    }
    const bindings = [delegationBinding(), plain]
    const pending = {
      pendingPermission: { request_id: "r1" },
    } as ConnectionState
    const store: ConnectionStoreApi = {
      ...EMPTY_CONNECTION_STORE,
      getConnection: (id) => (id === "child-team" ? pending : undefined),
    }
    const starting = teamSnapshot()
    const attempt = starting.run!.attempts[0]!
    attempt.status = "starting"
    delete attempt.delegationId
    delete attempt.childConversationId
    const { rerender } = render(view(starting, live, bindings, store))
    const name = `2 running · ${enMessages.Folder.chat.liveRuns.awaiting}`
    await userEvent.click(screen.getByRole("button", { name }))
    await userEvent.click(await screen.findByTestId("team-live-run-row"))
    expect(openTeamViewerAttempt).toHaveBeenCalledWith(
      CID,
      expect.objectContaining({ runId: "run-9", attempt })
    )

    rerender(view(teamSnapshot(), live, bindings, store))
    const chip = screen.getByRole("button", { name })
    await userEvent.click(chip)
    const teamRow = await screen.findByTestId("team-live-run-row")
    expect(teamRow).toHaveAttribute("data-attempt-id", "attempt-1")
    expect(screen.getByText("普通委派查日志").closest("button")).not.toBeNull()

    await userEvent.click(teamRow)
    expect(openTeamViewerAttempt).toHaveBeenLastCalledWith(
      CID,
      expect.objectContaining({
        runId: "run-9",
        attempt: expect.objectContaining({
          id: "attempt-1",
          status: "running",
        }),
      })
    )

    await userEvent.click(chip)
    await userEvent.click(screen.getByText("普通委派查日志").closest("button")!)
    expect(teamViewer.open).toHaveBeenCalledWith({
      kind: "delegation",
      source: expect.objectContaining({
        parentToolUseId: "call-plain",
        taskIdHint: "deleg-plain",
      }),
    })
    expect(openTeamViewerAttempt).toHaveBeenCalledTimes(2)
  })

  it("同一执行出现普通委派卡片时不再多出一条团队入口", () => {
    const item = {
      runId: "run-9",
      attempt: {
        id: "attempt-1",
        taskId: "t1",
        memberId: "m1",
        candidate: 0,
        delegationId: "deleg-1",
        status: "running" as const,
      },
      member: { id: "m1", name: "复现员", candidates: [] },
      work: null,
      taskStatus: "running" as const,
    }
    expect(
      dedupeTeamAttempts([item], [{ parentToolUseId: "attempt-1" }])
    ).toEqual([])
    expect(
      dedupeTeamAttempts(
        [item],
        [{ parentToolUseId: "other", taskIdHint: "deleg-1" }]
      )
    ).toEqual([])
    expect(
      dedupeTeamAttempts(
        [item],
        [{ parentToolUseId: "other", taskIdHint: "other" }]
      )
    ).toEqual([item])
  })
})

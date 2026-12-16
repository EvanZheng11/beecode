import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { TeamViewerHost, openTeamViewer } from "./viewer"
import {
  closeTeamViewer,
  tryOpenTeamViewerFromDelegation,
} from "./viewer-store"
import enMessages from "@/i18n/messages/en.json"
import type { TeamSnapshot } from "@/lib/agent-team-types"

const state = vi.hoisted(() => ({
  snapshot: null as TeamSnapshot | null,
  act: vi.fn(async () => ({})),
}))

vi.mock("@/hooks/use-agent-team", () => ({
  useAgentTeam: () => ({
    snapshot: state.snapshot,
    act: state.act,
    busy: false,
    error: null,
  }),
}))

vi.mock("@/hooks/use-delegation-card-model", () => ({
  useDelegationCardModel: () => ({
    identity: {
      agentType: "codeg",
      assistantId: null,
      assistantName: null,
      botUid: null,
    },
    childConnectionId: "conn-1",
    childConversationId: 101,
  }),
}))

vi.mock("@/components/message/sub-agent-session-dialog", () => ({
  SubAgentSessionDialog: ({
    open,
    headerActions,
    aboveTranscript,
    composer,
    notificationTaskId,
    childConversationId,
    resizeResetKey,
  }: {
    open: boolean
    headerActions?: React.ReactNode
    aboveTranscript?: React.ReactNode
    composer?: React.ReactNode
    notificationTaskId?: string | null
    childConversationId?: number | null
    resizeResetKey?: string | number | null
  }) =>
    open ? (
      <div
        data-testid="team-member-viewer"
        data-notification-task={notificationTaskId ?? ""}
        data-child-conversation={childConversationId ?? ""}
        data-reset-key={String(resizeResetKey)}
      >
        {headerActions}
        {aboveTranscript}
        <div data-testid="real-transcript" />
        {composer}
      </div>
    ) : null,
}))

const mockToastError = vi.fn()
vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}))

const messages = enMessages

function snapshot(): TeamSnapshot {
  return {
    enabled: true,
    settings: {
      maxParallel: 3,
      fallback: "same",
      allowTemp: true,
      strictEffort: false,
      candidates: {},
    },
    run: {
      id: "run-1",
      revision: 1,
      status: "running",
      plan: {
        goal: "定位停更",
        members: [
          {
            id: "m1",
            name: "复现员",
            bot: "bot-1",
            candidates: [
              { agent: "codeg", model: "claude" },
              { agent: "codex", model: "gpt" },
            ],
          },
          { id: "m2", name: "事件员", candidates: [{ agent: "codeg" }] },
        ],
        tasks: [
          {
            id: "t1",
            memberId: "m1",
            title: "复现停更",
            prompt: "查两种关闭顺序",
            dependsOn: [],
            access: "read",
          },
          {
            id: "t2",
            memberId: "m1",
            title: "查事件生产",
            prompt: "核对发出记录",
            dependsOn: [],
            access: "read",
          },
        ],
      },
      settings: {
        maxParallel: 3,
        fallback: "same",
        allowTemp: true,
        strictEffort: false,
        candidates: {},
      },
      tasks: { t1: "review", t2: "running" },
      attempts: [
        {
          id: "a1",
          taskId: "t1",
          memberId: "m1",
          candidate: 0,
          delegationId: "d1",
          childConversationId: 101,
          status: "failed",
          actual: { agent: "codeg", model: "claude" },
        },
        {
          id: "a1b",
          taskId: "t1",
          memberId: "m1",
          candidate: 1,
          status: "completed",
          result: "补证完成",
        },
        {
          id: "a2",
          taskId: "t2",
          memberId: "m1",
          candidate: 1,
          delegationId: "d2",
          childConversationId: 102,
          status: "running",
          actual: { agent: "codex", model: "gpt" },
        },
      ],
      messages: [
        {
          id: "msg-1",
          from: "user",
          to: "all",
          body: "先查证，暂不改代码",
          at: 1,
          receipts: { m1: "delivered", m2: "queued" },
        },
        {
          id: "msg-2",
          from: "m2",
          to: "m1",
          body: "关闭 A 后照常收到",
          at: 2,
          receipts: { m1: "delivered" },
        },
      ],
      disputes: [{ id: "dispute-1", taskId: "t1", a: "m1", b: "m2" }],
      events: [{ seq: 1, at: 1, text: "派发 T1", taskId: "t1" }],
    },
  }
}

function renderHost() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TeamViewerHost conversationId={7} />
    </NextIntlClientProvider>
  )
}

function open(memberId?: string) {
  act(() => {
    openTeamViewer(7, memberId)
  })
}

beforeEach(() => {
  state.snapshot = snapshot()
  state.act.mockReset()
  state.act.mockResolvedValue(snapshot())
  mockToastError.mockClear()
  act(() => closeTeamViewer(7))
})

describe("TeamViewerHost", () => {
  it("AC1 打开整个团队并在同一目标间切换成员，沿用真实转录和拖宽重置", () => {
    renderHost()
    open()

    expect(screen.getByTestId("team-viewer")).toBeInTheDocument()
    expect(screen.getByTestId("team-message-msg-1")).toHaveTextContent(
      "先查证，暂不改代码"
    )
    expect(screen.getByTestId("team-receipt-msg-1-m1")).toHaveTextContent(
      "Delivered"
    )

    fireEvent.change(screen.getByTestId("team-target-switch"), {
      target: { value: "m1" },
    })
    const member = screen.getByTestId("team-member-viewer")
    expect(member).toBeInTheDocument()
    expect(member).toHaveAttribute("data-notification-task", "d2")
    expect(member).toHaveAttribute("data-child-conversation", "102")
    expect(member).toHaveAttribute("data-reset-key", "7:m1")
    expect(within(member).getByTestId("real-transcript")).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("team-target-switch"), {
      target: { value: "" },
    })
    expect(screen.getByTestId("team-viewer")).toBeInTheDocument()
  })

  it("AC1 真实执行 ID 解析到同一团队入口", () => {
    renderHost()
    let opened = false
    act(() => {
      opened = tryOpenTeamViewerFromDelegation(7, { delegationId: "d1" })
    })
    expect(opened).toBe(true)
    expect(screen.getByTestId("team-member-viewer")).toBeInTheDocument()
    expect(
      tryOpenTeamViewerFromDelegation(7, { delegationId: "ordinary-task" })
    ).toBe(false)
  })

  it("AT-05/AT-18 历史执行固定转录与通知，成员总览默认最近执行", () => {
    renderHost()
    act(() => {
      openTeamViewer(7, "m1", null, { runId: "run-1", attemptId: "a1" })
    })
    let member = screen.getByTestId("team-member-viewer")
    expect(member).toHaveAttribute("data-notification-task", "d1")
    expect(member).toHaveAttribute("data-child-conversation", "101")

    open("m1")
    member = screen.getByTestId("team-member-viewer")
    expect(member).toHaveAttribute("data-notification-task", "d2")
    expect(member).toHaveAttribute("data-child-conversation", "102")
  })

  it("团队总览只验收 review 中最后一次 completed 执行", () => {
    renderHost()
    open()
    fireEvent.click(screen.getByTestId("team-accept-t1"))
    expect(state.act).toHaveBeenCalledWith({
      op: "accept",
      taskId: "t1",
      attemptId: "a1b",
    })
  })

  it("新执行失败或仍在运行时旧证据不能验收", () => {
    for (const status of ["running", "failed"] as const) {
      state.snapshot = snapshot()
      const run = state.snapshot!.run!
      run.attempts.push({
        id: "a1c",
        taskId: "t1",
        memberId: "m1",
        candidate: 2,
        status,
      })
      renderHost()
      open()
      const accept = screen.getByTestId("team-accept-t1")
      expect(accept).toBeDisabled()
      fireEvent.click(accept)
      expect(state.act).not.toHaveBeenCalledWith(
        expect.objectContaining({ op: "accept", taskId: "t1" })
      )
      expect(screen.queryByText(/补证完成/)).toBeNull()
      cleanup()
    }
  })

  it("AC2 筛选、回执、撤回和广播发送都走真实 act", async () => {
    state.snapshot!.run!.attempts.push({
      id: "a1-failed",
      taskId: "t1",
      memberId: "m1",
      candidate: 2,
      status: "failed",
    })
    renderHost()
    open()
    fireEvent.click(screen.getByTestId("team-recall-msg-1"))
    expect(state.act).toHaveBeenCalledWith({ op: "recall", messageId: "msg-1" })
    fireEvent.click(screen.getByTestId("team-filter-private"))
    expect(screen.queryByTestId("team-message-msg-1")).not.toBeInTheDocument()
    expect(screen.getByTestId("team-message-msg-2")).toBeInTheDocument()

    expect(screen.queryByTestId("team-recall-msg-2")).not.toBeInTheDocument()

    fireEvent.change(screen.getByTestId("team-composer-input"), {
      target: { value: "@事件员 继续查关闭顺序" },
    })
    fireEvent.click(screen.getByTestId("team-composer-send"))
    await Promise.resolve()
    expect(state.act).toHaveBeenCalledWith({
      op: "send",
      to: "m2",
      body: "@事件员 继续查关闭顺序",
    })

    fireEvent.click(screen.getByTestId("team-hold-t1"))
    expect(state.act).toHaveBeenCalledWith({ op: "hold", taskId: "t1" })
    fireEvent.click(screen.getByTestId("team-release-t1"))
    expect(state.act).toHaveBeenCalledWith({ op: "release", taskId: "t1" })
    fireEvent.click(screen.getByTestId("team-retry-t1"))
    expect(state.act).toHaveBeenCalledWith({ op: "retry", taskId: "t1" })
  })

  it("明确广播且没有指定成员时发送给全队", () => {
    renderHost()
    open()
    fireEvent.change(screen.getByTestId("team-composer-input"), {
      target: { value: "请全队核对输入" },
    })
    fireEvent.click(screen.getByTestId("team-composer-send"))
    expect(state.act).toHaveBeenCalledWith({
      op: "send",
      to: "all",
      body: "请全队核对输入",
    })
  })

  it("AC2 未知 @ 不发送，草稿按收件人隔离", async () => {
    renderHost()
    open()
    fireEvent.change(screen.getByTestId("team-composer-input"), {
      target: { value: "@不存在 查一下" },
    })
    fireEvent.click(screen.getByTestId("team-composer-send"))
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Unknown or ambiguous @mention"
    )
    expect(state.act).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId("team-composer-input"), {
      target: { value: "团队草稿" },
    })
    fireEvent.change(screen.getByTestId("team-target-switch"), {
      target: { value: "m1" },
    })
    const memberInput = screen.getByTestId(
      "team-composer-input"
    ) as HTMLTextAreaElement
    expect(memberInput.value).toBe("")
    fireEvent.change(memberInput, { target: { value: "成员草稿" } })

    fireEvent.change(screen.getByTestId("team-target-switch"), {
      target: { value: "" },
    })
    expect(
      (screen.getByTestId("team-composer-input") as HTMLTextAreaElement).value
    ).toBe("团队草稿")
  })

  it("AC2 来源跳到成员并清除原筛选", () => {
    renderHost()
    open()
    fireEvent.click(screen.getByTestId("team-filter-broadcast"))
    fireEvent.click(screen.getByTestId("team-source-msg-1"))
    const member = screen.getByTestId("team-member-viewer")
    const row = within(member).getByText("先查证，暂不改代码").closest("div")
    expect(row).toHaveAttribute("data-team-message-id", "msg-1")
  })

  it("AC2 跨工具切换确认后按候选序号下发", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
    state.snapshot!.run!.attempts.push({
      id: "a1-switch",
      taskId: "t1",
      memberId: "m1",
      candidate: 0,
      status: "running",
    })
    renderHost()
    open()
    fireEvent.change(screen.getByTestId("team-model-t1"), {
      target: { value: "1" },
    })
    fireEvent.click(screen.getByTestId("team-switch-t1"))
    expect(state.act).toHaveBeenCalledWith({
      op: "switch",
      taskId: "t1",
      candidate: 1,
      confirmCross: true,
    })
    confirm.mockRestore()
  })
})

import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TeamPlan, TeamRun, TeamSnapshot } from "@/lib/agent-team-types"

const viewer = vi.hoisted(() => ({ openTeamViewer: vi.fn() }))

vi.mock("@/components/agent-team/viewer", () => ({
  openTeamViewer: viewer.openTeamViewer,
  TeamViewerHost: () => null,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { TeamCards } from "./plan-cards"

afterEach(cleanup)

const settings: TeamSnapshot["settings"] = {
  maxParallel: 3,
  fallback: "same",
  allowTemp: true,
  strictEffort: false,
  candidates: {},
}

const plan: TeamPlan = {
  goal: "定位子会话停更",
  members: [
    { id: "m1", name: "复现员", candidates: [{ agent: "claude-code" }] },
    { id: "m2", name: "事件调查员", candidates: [{ agent: "codex" }] },
    { id: "m3", name: "订阅调查员", candidates: [{ agent: "opencode" }] },
  ],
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
}

function makeRun(status: TeamRun["status"], proposed?: TeamPlan): TeamRun {
  return {
    id: "run-1",
    revision: 2,
    status,
    plan,
    settings,
    proposed,
    tasks: { t1: "review" },
    attempts: [
      {
        id: "a1",
        taskId: "t1",
        memberId: "m1",
        candidate: 0,
        status: "completed",
        result: "两种关闭顺序的事件号记录",
      },
    ],
    messages: [
      {
        id: "msg-a",
        from: "m1",
        to: "m2",
        body: "后端停止推送",
        disputeId: "d1",
        at: 1,
        receipts: { m2: "delivered" },
      },
      {
        id: "msg-b",
        from: "m2",
        to: "m1",
        body: "前端误清共享订阅",
        disputeId: "d1",
        at: 2,
        receipts: { m1: "delivered" },
      },
    ],
    disputes: [
      {
        id: "d1",
        taskId: "t1",
        a: "后端停止推送（证据：关闭顺序日志）",
        b: "前端误清共享订阅（证据：卸载调用栈）",
        verification: "复验证据",
      },
    ],
    events: [{ seq: 1, at: 3, text: "T1 提交证据", taskId: "t1" }],
  }
}

describe("TeamCards", () => {
  beforeEach(() => {
    viewer.openTeamViewer.mockClear()
    vi.spyOn(window, "confirm").mockReturnValue(true)
  })

  it("shows approve/reject/adjust for a pending proposal and submits real actions", () => {
    const onAction = vi.fn()
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run: makeRun("pending") }}
        onAction={onAction}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "approve" }))
    expect(onAction).toHaveBeenCalledWith({ op: "approve" })

    expect(screen.getByRole("button", { name: "reject" })).toBeTruthy()
    expect(screen.getByText("试两种关闭顺序")).toBeTruthy()
    expect(screen.getAllByText("access.read").length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole("button", { name: "adjust" }))
    const editor = screen.getByLabelText("planJson")
    fireEvent.change(editor, {
      target: { value: JSON.stringify({ ...plan, goal: "调整后的目标" }) },
    })
    fireEvent.click(screen.getByRole("button", { name: "saveAdjust" }))
    expect(onAction).toHaveBeenCalledWith({
      op: "amend",
      plan: expect.objectContaining({ goal: "调整后的目标" }),
    })
  })

  it("renders add-member, pause, accept, dispute, viewer and send actions during a run", () => {
    const onAction = vi.fn()
    const proposed: TeamPlan = {
      ...plan,
      members: [
        ...plan.members,
        { id: "m4", name: "回归测试员", candidates: [] },
      ],
    }
    render(
      <TeamCards
        conversationId={7}
        snapshot={{
          enabled: true,
          settings,
          run: makeRun("running", proposed),
        }}
        onAction={onAction}
      />
    )

    expect(screen.getByTestId("team-add-card")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "approveAdd" }))
    expect(onAction).toHaveBeenCalledWith({ op: "approve" })

    fireEvent.click(screen.getByRole("button", { name: "pause" }))
    expect(onAction).toHaveBeenCalledWith({ op: "pause" })

    fireEvent.click(screen.getByRole("button", { name: "accept" }))
    expect(onAction).toHaveBeenCalledWith({
      op: "accept",
      taskId: "t1",
      attemptId: "a1",
    })

    fireEvent.click(screen.getByRole("button", { name: "verify" }))
    expect(onAction).toHaveBeenCalledWith({
      op: "verify",
      disputeId: "d1",
      memberId: "m2",
    })

    fireEvent.click(screen.getByRole("button", { name: "adoptA" }))
    expect(onAction).toHaveBeenCalledWith({
      op: "decide",
      disputeId: "d1",
      decision: "adoptA: 后端停止推送（证据：关闭顺序日志）",
    })

    fireEvent.click(screen.getByRole("button", { name: "viewTeam" }))
    expect(viewer.openTeamViewer).toHaveBeenCalledWith(7)

    fireEvent.click(screen.getAllByRole("button", { name: "viewMember" })[0])
    expect(viewer.openTeamViewer).toHaveBeenCalledWith(7, "m1")

    fireEvent.change(screen.getByLabelText("body"), {
      target: { value: "先别改代码" },
    })
    fireEvent.click(screen.getByRole("button", { name: "send" }))
    expect(onAction).toHaveBeenCalledWith({
      op: "send",
      to: "all",
      body: "先别改代码",
    })
  })

  it("只允许确认具体的失联执行，确认不重试", () => {
    const onAction = vi.fn()
    const run = makeRun("running")
    run.tasks.t1 = "blocked"
    run.attempts.push({
      id: "lost",
      taskId: "t1",
      memberId: "m1",
      candidate: 0,
      status: "uncertain",
    })
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: false, settings, run }}
        onAction={onAction}
      />
    )
    expect(screen.getByRole("button", { name: "retry" })).toBeDisabled()
    fireEvent.click(screen.getByRole("button", { name: "confirmStopped" }))
    expect(onAction).toHaveBeenCalledTimes(1)
    expect(onAction).toHaveBeenCalledWith({
      op: "confirmStopped",
      taskId: "t1",
      attemptId: "lost",
    })
  })

  it("新执行仍在运行时禁用验收，不展示旧证据", () => {
    const onAction = vi.fn()
    const run = makeRun("running")
    run.attempts.push({
      id: "a2",
      taskId: "t1",
      memberId: "m1",
      candidate: 1,
      status: "running",
    })
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run }}
        onAction={onAction}
      />
    )
    expect(screen.getByRole("button", { name: "accept" })).toBeDisabled()
    expect(screen.queryByText(/两种关闭顺序的事件号记录/)).toBeNull()
    fireEvent.click(screen.getByRole("button", { name: "accept" }))
    expect(onAction).not.toHaveBeenCalled()
  })

  it("新执行失败时旧 completed 证据不能验收", () => {
    const onAction = vi.fn()
    const run = makeRun("running")
    run.attempts.push({
      id: "a2",
      taskId: "t1",
      memberId: "m1",
      candidate: 1,
      status: "failed",
    })
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run }}
        onAction={onAction}
      />
    )
    expect(screen.getByRole("button", { name: "accept" })).toBeDisabled()
    expect(screen.queryByText(/两种关闭顺序的事件号记录/)).toBeNull()
  })

  it("review 中只有最后一次 completed 执行可验收", () => {
    const onAction = vi.fn()
    const run = makeRun("running")
    run.attempts.push(
      {
        id: "a2",
        taskId: "t1",
        memberId: "m1",
        candidate: 1,
        status: "failed",
      },
      {
        id: "a3",
        taskId: "t1",
        memberId: "m1",
        candidate: 2,
        status: "completed",
        result: "最新证据",
      }
    )
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run }}
        onAction={onAction}
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "accept" }))
    expect(onAction).toHaveBeenCalledWith({
      op: "accept",
      taskId: "t1",
      attemptId: "a3",
    })
    expect(screen.getByText(/最新证据/)).toBeTruthy()
  })

  it("任务不是 review 时即使有 completed 执行也不允许验收", () => {
    const run = makeRun("running")
    run.tasks.t1 = "accepted"
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run }}
        onAction={() => {}}
      />
    )
    expect(screen.getByRole("button", { name: "accept" })).toBeDisabled()
  })

  it("没有已完成执行时不允许验收", () => {
    const run = makeRun("running")
    run.attempts[0]!.status = "running"
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run }}
        onAction={() => {}}
      />
    )
    expect(screen.getByRole("button", { name: "accept" })).toBeDisabled()
  })

  it("历史执行入口保留 runId 和 attemptId", () => {
    const run = makeRun("running")
    run.attempts.push({
      id: "a2",
      taskId: "t1",
      memberId: "m1",
      candidate: 1,
      status: "completed",
    })
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run }}
        onAction={() => {}}
      />
    )

    const taskButtons = within(screen.getByTestId("team-task-t1")).getAllByRole(
      "button",
      { name: "viewMember" }
    )
    fireEvent.click(taskButtons[0])
    expect(viewer.openTeamViewer).toHaveBeenCalledWith(7, "m1", null, {
      runId: "run-1",
      attemptId: "a1",
    })
    fireEvent.click(taskButtons[1])
    expect(viewer.openTeamViewer).toHaveBeenCalledWith(7, "m1", null, {
      runId: "run-1",
      attemptId: "a2",
    })
  })

  it("keeps an existing run controllable with team mode off and confirms cancellation", () => {
    const onAction = vi.fn()
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: false, settings, run: makeRun("paused") }}
        onAction={onAction}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "resume" }))
    expect(onAction).toHaveBeenCalledWith({ op: "resume" })

    fireEvent.click(screen.getByRole("button", { name: "cancelRun" }))
    expect(window.confirm).toHaveBeenCalled()
    expect(onAction).toHaveBeenCalledWith({ op: "cancel" })
  })

  it("shows task evidence from real attempts", () => {
    render(
      <TeamCards
        conversationId={7}
        snapshot={{ enabled: true, settings, run: makeRun("running") }}
        onAction={() => {}}
      />
    )
    expect(screen.getByText(/两种关闭顺序的事件号记录/)).toBeTruthy()
  })
})

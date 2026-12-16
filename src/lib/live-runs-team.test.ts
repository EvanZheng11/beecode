import { describe, expect, it } from "vitest"

import {
  collectLiveRuns,
  findTeamAttempt,
  type LiveRunDelegationBinding,
  type LiveRunsInput,
  type TeamAttemptRun,
} from "./live-runs"
import type { TeamRun } from "@/lib/agent-team-types"

const run: TeamRun = {
  id: "run-1",
  revision: 1,
  status: "running",
  plan: {
    goal: "g",
    members: [{ id: "m1", name: "复现员", candidates: [] }],
    tasks: [
      {
        id: "t1",
        memberId: "m1",
        title: "复现",
        prompt: "查",
        dependsOn: [],
        access: "read",
      },
    ],
  },
  settings: {
    maxParallel: 1,
    fallback: "off",
    allowTemp: false,
    strictEffort: false,
    candidates: {},
  },
  tasks: { t1: "running" },
  attempts: [
    {
      id: "a1",
      taskId: "t1",
      memberId: "m1",
      candidate: 0,
      delegationId: "d1",
      childConversationId: 101,
      status: "running",
    },
  ],
  messages: [],
  disputes: [],
  events: [],
}

describe("findTeamAttempt", () => {
  it("按委派 ID 或子会话 ID 命中真实成员与任务", () => {
    expect(findTeamAttempt(run, { delegationId: "d1" })?.member.id).toBe("m1")
    expect(findTeamAttempt(run, { childConversationId: 101 })?.work?.id).toBe(
      "t1"
    )
  })

  it("按执行编号命中后端写入 parentToolUseId 的执行", () => {
    expect(findTeamAttempt(run, { attemptId: "a1" })?.work?.id).toBe("t1")
    expect(
      findTeamAttempt(run, {
        attemptId: "a1",
        delegationId: "d1",
        childConversationId: 101,
      })?.attempt.id
    ).toBe("a1")
  })

  it("多个标识不一致时拒绝复用，而不是命中其中任意一个", () => {
    expect(findTeamAttempt(run, { attemptId: "a1", delegationId: "d2" })).toBe(
      null
    )
    expect(
      findTeamAttempt(run, { attemptId: "a1", childConversationId: 999 })
    ).toBe(null)
    expect(
      findTeamAttempt(run, { delegationId: "d1", childConversationId: 999 })
    ).toBe(null)
    expect(findTeamAttempt(run, { attemptId: "a2" })).toBe(null)
  })

  it("没有快照、没有标识或没命中时返回空，避免串到普通委派", () => {
    expect(findTeamAttempt(undefined, { delegationId: "d1" })).toBe(null)
    expect(findTeamAttempt(run, {})).toBe(null)
    expect(findTeamAttempt(run, { delegationId: "other" })).toBe(null)
  })
})

function activeTeam(attempt = run.attempts[0]!): TeamAttemptRun[] {
  return [
    {
      runId: run.id,
      attempt,
      member: run.plan.members[0]!,
      work: run.plan.tasks[0] ?? null,
      taskStatus: "running",
    },
  ]
}

function binding(
  overrides: Partial<LiveRunDelegationBinding> = {}
): LiveRunDelegationBinding {
  return {
    parentToolUseId: "a1",
    childConnectionId: "child-team",
    taskId: "d1",
    childConversationId: 101,
    agentType: "codex",
    status: "running",
    ...overrides,
  }
}

function liveInput(
  overrides: Partial<LiveRunsInput<LiveRunDelegationBinding>> = {}
): LiveRunsInput<LiveRunDelegationBinding> {
  return {
    asyncTasks: [],
    foregroundAgents: [],
    backgroundTasks: [],
    findLaunchCard: () => null,
    delegatedChildren: [],
    delegationBindings: [],
    ...overrides,
  }
}

describe("collectLiveRuns: 委派子连接与团队执行去重", () => {
  it.each([undefined, "d1"])(
    "启动快照仅凭执行编号容纳先到的绑定（委派编号 %s）",
    (delegationId) => {
      const attempt = {
        ...run.attempts[0]!,
        status: "starting" as const,
        delegationId,
        childConversationId: undefined,
      }
      const snapshot = { ...run, attempts: [attempt] }
      const hints = { delegationId: "d1", childConversationId: 101 }
      expect(findTeamAttempt(snapshot, hints)).toBeNull()
      expect(
        findTeamAttempt(snapshot, { ...hints, attemptId: "a1" })?.attempt
      ).toBe(attempt)
      const runs = collectLiveRuns(
        liveInput({
          delegatedChildren: ["child-team"],
          delegationBindings: [binding()],
          team: activeTeam(attempt),
        })
      )
      expect(runs.count).toBe(1)
      expect(runs.delegations).toEqual([])
    }
  )

  it("启动快照已知的委派编号冲突时，即使执行编号相同也不合并", () => {
    const runs = collectLiveRuns(
      liveInput({
        delegatedChildren: ["child-team"],
        delegationBindings: [binding({ taskId: "d-other" })],
        team: activeTeam({
          ...run.attempts[0]!,
          status: "starting",
          childConversationId: undefined,
        }),
      })
    )
    expect(runs.count).toBe(2)
  })

  it("同一执行加子连接只留团队行，计数为 1", () => {
    const runs = collectLiveRuns(
      liveInput({
        delegatedChildren: ["child-team"],
        delegationBindings: [binding()],
        team: activeTeam(),
      })
    )
    expect(runs.delegations).toEqual([])
    expect(runs.team?.map((item) => item.attempt.id)).toEqual(["a1"])
    expect(runs.count).toBe(1)
  })

  it("与无关普通委派并存时保留两行", () => {
    const plain = binding({
      parentToolUseId: "call-plain",
      childConnectionId: "child-plain",
      taskId: "d-plain",
      childConversationId: 202,
    })
    const runs = collectLiveRuns(
      liveInput({
        delegatedChildren: ["child-team", "child-plain"],
        delegationBindings: [binding(), plain],
        team: activeTeam(),
      })
    )
    expect(runs.delegations.map((item) => item.childConnectionId)).toEqual([
      "child-plain",
    ])
    expect(runs.team).toHaveLength(1)
    expect(runs.count).toBe(2)
  })

  it("标识错配或没有绑定时不复用团队行，也不按名字合并", () => {
    const mismatched = [
      binding({ parentToolUseId: "a-other" }),
      binding({ taskId: "d-other" }),
      binding({ childConversationId: 202 }),
    ]
    for (const item of mismatched) {
      const runs = collectLiveRuns(
        liveInput({
          delegatedChildren: ["child-team"],
          delegationBindings: [item],
          team: activeTeam(),
        })
      )
      expect(runs.delegations).toHaveLength(1)
      expect(runs.count).toBe(2)
    }
    for (const item of [
      binding({ taskId: null }),
      binding({ childConversationId: null }),
    ]) {
      const runs = collectLiveRuns(
        liveInput({
          delegatedChildren: ["child-team"],
          delegationBindings: [item],
          team: activeTeam(),
        })
      )
      expect(runs.delegations).toEqual([])
      expect(runs.count).toBe(1)
    }
    const unbound = collectLiveRuns(
      liveInput({
        delegatedChildren: ["child-team"],
        team: activeTeam(),
      })
    )
    expect(unbound.delegations).toHaveLength(1)
    expect(unbound.count).toBe(2)
  })
})

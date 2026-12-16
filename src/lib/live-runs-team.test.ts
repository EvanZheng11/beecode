import { describe, expect, it } from "vitest"

import { findTeamAttempt } from "./live-runs"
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

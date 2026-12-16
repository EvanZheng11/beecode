import { beforeEach, describe, expect, it } from "vitest"
import { act, renderHook } from "@testing-library/react"

import type { TeamRun } from "@/lib/agent-team-types"
import {
  clearTeamViewerRun,
  closeTeamViewer,
  openTeamViewer,
  openTeamViewerAttempt,
  openTeamViewerSource,
  setTeamViewerRun,
  tryOpenTeamViewerFromDelegation,
  useTeamViewerTarget,
} from "./viewer-store"

const run: TeamRun = {
  id: "run-1",
  revision: 1,
  status: "running",
  plan: {
    goal: "g",
    members: [{ id: "m1", name: "复现员", candidates: [] }],
    tasks: [],
  },
  settings: {
    maxParallel: 1,
    fallback: "off",
    allowTemp: false,
    strictEffort: false,
    candidates: {},
  },
  tasks: {},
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

function currentTarget(conversationId: number) {
  return renderHook(() => useTeamViewerTarget(conversationId)).result
}

beforeEach(() => {
  closeTeamViewer(7)
  clearTeamViewerRun(7)
})

describe("viewer-store", () => {
  it("缺省 memberId 打开整个团队，来源打开会带定位信息", () => {
    const target = currentTarget(7)
    act(() => openTeamViewer(7))
    expect(target.current?.memberId).toBe(null)
    expect(target.current?.runId).toBe(null)
    expect(target.current?.attemptId).toBe(null)
    act(() => openTeamViewerSource(7, "m1", "msg-1"))
    expect(target.current?.memberId).toBe("m1")
    expect(target.current?.focusMessageId).toBe("msg-1")
    expect(target.current?.runId).toBe(null)
    expect(target.current?.attemptId).toBe(null)
  })

  it("从真实执行行打开时固定 runId 与 attemptId，不伪造工具调用", () => {
    const target = currentTarget(7)
    act(() => {
      expect(
        openTeamViewerAttempt(7, {
          runId: run.id,
          attempt: run.attempts[0]!,
          member: run.plan.members[0]!,
          work: null,
          taskStatus: "running",
        })
      ).toBe(true)
    })
    expect(target.current?.memberId).toBe("m1")
    expect(target.current?.runId).toBe("run-1")
    expect(target.current?.attemptId).toBe("a1")
    expect(target.current?.fallback).toBeNull()
    act(() => closeTeamViewer(7))
  })

  it("只有命中真实执行记录时才路由到团队", () => {
    expect(tryOpenTeamViewerFromDelegation(7, { delegationId: "d1" })).toBe(
      false
    )
    const target = currentTarget(7)
    setTeamViewerRun(7, run)
    act(() => {
      expect(tryOpenTeamViewerFromDelegation(7, { delegationId: "d1" })).toBe(
        true
      )
    })
    expect(target.current?.memberId).toBe("m1")
    expect(target.current?.runId).toBe("run-1")
    expect(target.current?.attemptId).toBe("a1")
    expect(
      tryOpenTeamViewerFromDelegation(7, { childConversationId: 999 })
    ).toBe(false)
    clearTeamViewerRun(7)
    expect(tryOpenTeamViewerFromDelegation(7, { delegationId: "d1" })).toBe(
      false
    )
  })

  it("三种真实 ID 同时命中同一执行才打开团队抽屉，冲突时不复用", () => {
    setTeamViewerRun(7, run)
    let opened = false
    act(() => {
      opened = tryOpenTeamViewerFromDelegation(7, {
        attemptId: "a1",
        delegationId: "d1",
        childConversationId: 101,
      })
    })
    expect(opened).toBe(true)
    const target = currentTarget(7)
    expect(target.current?.attemptId).toBe("a1")
    expect(
      tryOpenTeamViewerFromDelegation(7, {
        attemptId: "a1",
        delegationId: "d2",
      })
    ).toBe(false)
    expect(
      tryOpenTeamViewerFromDelegation(7, {
        attemptId: "a1",
        childConversationId: 999,
      })
    ).toBe(false)
    expect(
      tryOpenTeamViewerFromDelegation(7, {
        delegationId: "d1",
        childConversationId: 999,
      })
    ).toBe(false)
  })
})

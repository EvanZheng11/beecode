import { describe, expect, it, vi } from "vitest"

import { teamRequest } from "./agent-team"
import type { TeamSnapshot } from "./agent-team-types"

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call }) }))

function snapshot(revision = 1): TeamSnapshot {
  const settings = {
    maxParallel: 3,
    fallback: "same" as const,
    allowTemp: true,
    strictEffort: false,
    candidates: {},
  }
  return {
    enabled: true,
    settings,
    run: {
      id: "run-1",
      revision,
      status: "running",
      plan: { goal: `目标 ${revision}`, members: [], tasks: [] },
      settings,
      tasks: {},
      attempts: [],
      messages: [],
      disputes: [],
      events: [],
    },
  }
}

describe("teamRequest", () => {
  it("按原样把请求交给 agent_team，不做字段改名", async () => {
    const next = snapshot()
    call.mockResolvedValueOnce(next)
    const request = {
      op: "pause" as const,
      conversationId: 42,
      runId: "run-1",
      revision: 1,
      operationId: "op-1",
    }

    await expect(teamRequest(request)).resolves.toBe(next)
    expect(call).toHaveBeenCalledWith("agent_team", { request })
  })
})

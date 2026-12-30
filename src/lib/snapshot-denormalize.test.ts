import { describe, expect, it } from "vitest"

import { denormalizeSnapshot } from "@/lib/snapshot-denormalize"
import type { LiveSessionSnapshot } from "@/lib/types"

function baseSnapshot(
  overrides: Partial<LiveSessionSnapshot> = {}
): LiveSessionSnapshot {
  return {
    connection_id: "conn-1",
    conversation_id: null,
    folder_id: null,
    status: "connected",
    external_id: null,
    modes: null,
    current_mode: null,
    config_options: null,
    prompt_capabilities: null,
    usage: null,
    fork_supported: false,
    available_commands: [],
    selectors_ready: false,
    event_seq: 0,
    ...overrides,
  }
}

describe("denormalizeSnapshot — question timeout", () => {
  it("重连保留耗尽终态，旧快照缺省兼容", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ question_timed_out: true }))
        .questionTimedOut
    ).toBe(true)
    expect(denormalizeSnapshot(baseSnapshot()).questionTimedOut).toBe(false)
  })
})

describe("denormalizeSnapshot — active_delegations", () => {
  it("carries active_delegations through to the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        active_delegations: [
          {
            parent_tool_use_id: "pt-1",
            child_connection_id: "c1",
            child_conversation_id: 9,
            agent_type: "codex",
          },
        ],
      })
    )
    expect(patch.activeDelegations).toHaveLength(1)
    expect(patch.activeDelegations[0].parent_tool_use_id).toBe("pt-1")
    expect(patch.activeDelegations[0].child_conversation_id).toBe(9)
  })

  it("defaults activeDelegations to [] when the field is absent (older server payload)", () => {
    const snap = baseSnapshot()
    // Older server payloads omit the field entirely.
    delete (snap as { active_delegations?: unknown }).active_delegations
    const patch = denormalizeSnapshot(snap)
    expect(patch.activeDelegations).toEqual([])
  })

  // Every running delegation, card or not: the parent's busy signal.
  it("carries delegated_children, defaulting to [] when absent", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ delegated_children: ["c1", "c2"] }))
        .delegatedChildren
    ).toEqual(["c1", "c2"])
    expect(denormalizeSnapshot(baseSnapshot()).delegatedChildren).toEqual([])
  })
})

describe("denormalizeSnapshot — usage report", () => {
  it("carries the report the session's own login draws on", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ usage_report_id: "claude:work" }))
        .usageReportId
    ).toBe("claude:work")
  })

  it("is null when the server omitted it (no binding, or an older server)", () => {
    expect(denormalizeSnapshot(baseSnapshot()).usageReportId).toBeNull()
  })
})

describe("denormalizeSnapshot — hasPrompted", () => {
  it("is false for a connection no prompt has linked yet", () => {
    // A new conversation's draft, or a reopened one before its first prompt:
    // the backend binds `conversation_id` at the first prompt, not at connect.
    expect(denormalizeSnapshot(baseSnapshot()).hasPrompted).toBe(false)
  })

  it("is true once a prompt has linked the connection to its row", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ conversation_id: 42 })).hasPrompted
    ).toBe(true)
  })

  it("is true mid-turn, linked or not", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ status: "prompting" })).hasPrompted
    ).toBe(true)
  })
})

describe("denormalizeSnapshot — 提问期限", () => {
  it("原样带上 pending_question.expires_at，供重连时恢复倒计时", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        pending_question: {
          question_id: "q-1",
          questions: [],
          survives_turn: true,
          created_at: "2026-01-01T00:00:00Z",
          expires_at: "2026-01-01T00:05:00Z",
        },
      })
    )
    expect(patch.pendingAskQuestion).toMatchObject({
      question_id: "q-1",
      survives_turn: true,
      expires_at: "2026-01-01T00:05:00Z",
    })
  })

  it("没有期限时保持 null，原生提问不会凭空获得倒计时", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        pending_question: {
          question_id: "q-native",
          questions: [],
          created_at: "2026-01-01T00:00:00Z",
        },
      })
    )
    expect(patch.pendingAskQuestion?.expires_at).toBeUndefined()
  })
})

describe("denormalizeSnapshot — config staleness", () => {
  it("carries config_stale / config_stale_kind into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ config_stale: true, config_stale_kind: "model_provider" })
    )
    expect(patch.configStale).toBe(true)
    expect(patch.configStaleKind).toBe("model_provider")
  })

  it("defaults to not-stale when the fields are absent (older server payload)", () => {
    const snap = baseSnapshot()
    delete (snap as { config_stale?: unknown }).config_stale
    delete (snap as { config_stale_kind?: unknown }).config_stale_kind
    const patch = denormalizeSnapshot(snap)
    expect(patch.configStale).toBe(false)
    expect(patch.configStaleKind).toBeNull()
  })
})

describe("denormalizeSnapshot — last_error", () => {
  it("carries last_error.message into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        last_error: {
          message: " ACP protocol error: Forbidden ",
          code: "forbidden",
        },
      })
    )
    expect(patch.lastError).toBe("ACP protocol error: Forbidden")
    // The code rides along so the provider can localize the message the same
    // way it localizes the live `error` event.
    expect(patch.lastErrorCode).toBe("forbidden")
    expect(patch.lastErrorLevel).toBe("error")
    expect(patch.status).toBe("connected")
  })

  it("routes the level off the code", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        last_error: {
          message: "Failed to load session, starting new: gone",
          code: "session_load_fallback",
        },
      })
    )
    expect(patch.lastErrorLevel).toBe("warning")
  })

  it("defaults lastError to null when the field is absent", () => {
    const snap = baseSnapshot()
    delete (snap as { last_error?: unknown }).last_error
    const patch = denormalizeSnapshot(snap)
    expect(patch.lastError).toBeNull()
    expect(patch.lastErrorCode).toBeNull()
    expect(patch.status).toBe("connected")
  })
})

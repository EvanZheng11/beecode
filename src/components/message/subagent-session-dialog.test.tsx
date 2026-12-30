import { act, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type { DbConversationDetail, MessageTurn } from "@/lib/types"
import {
  FOLLOW_IDLE_TIMEOUT_MS,
  LIVE_REFRESH_MS,
  SubagentSessionDialog,
} from "./subagent-session-dialog"
import { TurnAgentProvider } from "./turn-agent-context"

const mocks = vi.hoisted(() => ({
  getConversation: vi.fn(),
  getSessionTranscript: vi.fn(),
  getSessionTranscriptItems: vi.fn(),
}))

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api")
  return {
    ...actual,
    getConversation: (...args: unknown[]) => mocks.getConversation(...args),
  }
})

vi.mock("@/lib/api/history-transcript", () => ({
  getConversationTranscript: vi.fn(),
  getConversationTranscriptItems: vi.fn(),
  getSessionTranscript: mocks.getSessionTranscript,
  getSessionTranscriptItems: mocks.getSessionTranscriptItems,
}))

vi.mock("@/hooks/use-history-back-dismiss", () => ({
  useHistoryBackDismiss: () => {},
}))

vi.mock("@/lib/browser/use-page-handoff-name", () => ({
  usePageHandoffName: () => undefined,
}))

vi.mock("@/components/ui/side-panel-resize", () => ({
  SidePanelResizeHandle: () => null,
}))

vi.mock("@/components/ui/drawer", () => ({
  SIDE_PANEL_CONTENT_CLASS: "",
  Drawer: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="drawer">{children}</div> : null,
  DrawerContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  DrawerTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DrawerDescription: ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  ),
}))

vi.mock("@/components/message/content-parts-renderer", async () => {
  const { useTurnAgent } = await import("./turn-agent-context")
  return {
    ContentPartsRenderer: ({
      parts,
    }: {
      parts: Array<{ type: string; text?: string }>
    }) => {
      const { agentType, accountOf } = useTurnAgent()
      return (
        <div>
          <output>
            {agentType} on {accountOf?.("nested-call")}
          </output>
          {parts.map((part, idx) => (
            <span key={idx}>{part.text ?? part.type}</span>
          ))}
        </div>
      )
    },
  }
})

function makeTurn(id: string, text: string): MessageTurn {
  return {
    id,
    role: "assistant",
    blocks: [{ type: "text", text }],
    timestamp: "2026-12-08T00:00:00Z",
  }
}

function makeDetail(turns: MessageTurn[]): DbConversationDetail {
  return {
    summary: {
      id: 1,
      folder_id: 1,
      title: null,
      title_locked: false,
      agent_type: "codex",
      status: "in_progress",
      kind: "regular",
      model: null,
      git_branch: null,
      external_id: "child-1",
      created_at: "2026-12-08T00:00:00Z",
      updated_at: "2026-12-08T00:00:00Z",
      message_count: turns.length,
      child_count: 0,
      pinned_at: null,
    },
    turns,
    session_stats: null,
  }
}

function headerSpinner() {
  return document.querySelector("header svg.animate-spin")
}

function renderDialog(props: {
  open: boolean
  live?: boolean
  sessionId?: string
  backgroundToolCallId?: string
}) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SubagentSessionDialog
        open={props.open}
        onOpenChange={() => {}}
        sessionId={props.sessionId ?? "child-1"}
        agentType={props.backgroundToolCallId ? "antigravity" : "codex"}
        live={props.live}
        backgroundToolCallId={props.backgroundToolCallId}
      />
    </NextIntlClientProvider>
  )
}

describe("SubagentSessionDialog", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-08T00:00:00Z"))
    mocks.getConversation.mockReset()
    mocks.getSessionTranscript.mockReset()
    mocks.getSessionTranscriptItems.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("refreshes only the selected background command from the parent trajectory", async () => {
    const detail = (output: string, exitCode?: number) =>
      makeDetail([
        {
          ...makeTurn("t1", "Unrelated parent message"),
          blocks: [
            {
              type: "tool_result",
              tool_use_id: "selected",
              output_preview: output,
              is_error: false,
              exit_code: exitCode,
            },
            {
              type: "tool_result",
              tool_use_id: "other",
              output_preview: "Other command output",
              is_error: false,
            },
          ],
        },
        makeTurn("t2", "Unrelated parent message"),
      ])
    mocks.getConversation
      .mockResolvedValueOnce(detail("running"))
      .mockResolvedValue(detail("passed", 0))

    renderDialog({
      open: true,
      live: false,
      sessionId: "parent",
      backgroundToolCallId: "selected",
    })
    await act(async () => {})
    expect(mocks.getConversation).toHaveBeenCalledWith("antigravity", "parent")
    expect(screen.getByText("running")).toBeVisible()
    expect(screen.queryByText("Other command output")).toBeNull()
    expect(screen.queryByText("Unrelated parent message")).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(screen.getByText("passed")).toBeVisible()
    expect(screen.getByText("exit 0")).toBeVisible()
    expect(screen.queryByText("running")).toBeNull()
  })

  it("AC1: live=false 时跟随刷新，转录有变化则继续，连续无变化超 30 秒后停止并隐藏旋转图标", async () => {
    const snapshot = (text: string) => ({
      seq: 1,
      session: {},
      turns: [{ turn_id: "t1", attempt: 1 }],
      items: [
        {
          id: "a1",
          turn_id: "t1",
          status: "completed",
          type: "assistant_text",
          text,
        },
      ],
    })
    const initial = snapshot("step 1")
    const updated = snapshot("step 1 + more")

    mocks.getSessionTranscript
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(updated)
      .mockResolvedValue(updated)

    const { rerender } = renderDialog({ open: true, live: false })
    await act(async () => {
      await Promise.resolve()
    })

    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(1)
    expect(screen.getByText("step 1")).toBeInTheDocument()
    expect(headerSpinner()).not.toBeNull()

    // 2s：内容未变，继续跟随
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(2)
    expect(headerSpinner()).not.toBeNull()

    // 4s：内容变化，刷新视图并重置 30s 空闲计时
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(3)
    expect(screen.getByText("step 1 + more")).toBeInTheDocument()
    expect(headerSpinner()).not.toBeNull()

    // 之后 28s（未满 30s）仍在继续轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        FOLLOW_IDLE_TIMEOUT_MS - LIVE_REFRESH_MS
      )
    })
    const callsBeforeTimeout = mocks.getSessionTranscript.mock.calls.length
    expect(callsBeforeTimeout).toBeGreaterThan(3)
    expect(headerSpinner()).not.toBeNull()

    // 满 30s 无变化：本次触发检查后停止轮询并隐藏旋转图标
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    const callsAtTimeout = mocks.getSessionTranscript.mock.calls.length
    expect(callsAtTimeout).toBe(callsBeforeTimeout + 1)
    expect(headerSpinner()).toBeNull()

    // 再推进多个周期，不再发起请求
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 5)
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(callsAtTimeout)

    // live 从 false 变为 true 时重新开始轮询并显示旋转图标
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubagentSessionDialog
          open={true}
          onOpenChange={() => {}}
          sessionId="child-1"
          agentType="codex"
          live={true}
        />
      </NextIntlClientProvider>
    )
    expect(headerSpinner()).not.toBeNull()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(callsAtTimeout + 1)
  })

  it("AC2: live=true 时每 2 秒持续重读（超过 30 秒也不停），关闭后停止请求", async () => {
    const stable = {
      seq: 1,
      session: {},
      turns: [{ turn_id: "t1", attempt: 1 }],
      items: [
        {
          id: "a1",
          turn_id: "t1",
          status: "completed",
          type: "assistant_text",
          text: "running",
        },
      ],
    }
    mocks.getSessionTranscript.mockResolvedValue(stable)

    const { rerender } = renderDialog({ open: true, live: true })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(1)

    // 推进 34 秒，即使内容完全相同也持续每 2 秒重读（1 + 17 = 18 次）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        FOLLOW_IDLE_TIMEOUT_MS + LIVE_REFRESH_MS * 2
      )
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(18)
    expect(headerSpinner()).not.toBeNull()

    // 关闭抽屉后不再请求
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubagentSessionDialog
          open={false}
          onOpenChange={() => {}}
          sessionId="child-1"
          agentType="codex"
          live={true}
        />
      </NextIntlClientProvider>
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 5)
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(18)
  })

  it("AC3: 读取未返回时不叠加新请求，旧请求晚返回不覆盖新会话结果", async () => {
    const snapshot = (text: string) => ({
      seq: 1,
      session: {},
      turns: [{ turn_id: "t1", attempt: 1 }],
      items: [
        {
          id: "a1",
          turn_id: "t1",
          status: "completed",
          type: "assistant_text",
          text,
        },
      ],
    })
    let resolveFirst!: (val: ReturnType<typeof snapshot>) => void
    const firstPending = new Promise<ReturnType<typeof snapshot>>((resolve) => {
      resolveFirst = resolve
    })

    mocks.getSessionTranscript
      .mockReturnValueOnce(firstPending)
      .mockResolvedValueOnce(snapshot("newer session"))

    const { rerender } = renderDialog({
      open: true,
      live: true,
      sessionId: "child-1",
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(1)

    // 第一个请求未返回期间，定时器触发不应叠加新请求
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3)
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(1)

    // 切换到 child-2，发起第二个请求并先返回
    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubagentSessionDialog
          open={true}
          onOpenChange={() => {}}
          sessionId="child-2"
          agentType="codex"
          live={true}
        />
      </NextIntlClientProvider>
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(2)
    expect(screen.getByText("newer session")).toBeInTheDocument()

    // 第一个旧请求此时返回，不得覆盖 child-2 的视图
    await act(async () => {
      resolveFirst(snapshot("stale session"))
      await Promise.resolve()
    })
    expect(screen.getByText("newer session")).toBeInTheDocument()
    expect(screen.queryByText("stale session")).toBeNull()
  })

  it("显示后端返回的读取失败详情", async () => {
    mocks.getSessionTranscript.mockRejectedValue({
      code: "not_found",
      message: "Not found",
      detail: "conversation 019a1cf0 not found",
    })
    renderDialog({ open: true })
    await act(async () => {})
    expect(screen.getByText("conversation 019a1cf0 not found")).toBeVisible()
    expect(screen.queryByText("[object Object]")).toBeNull()
  })

  it("reads the session on its account, where the ones it started are too, as its agent's", async () => {
    mocks.getConversation.mockResolvedValue({ turns: [] })
    mocks.getSessionTranscript.mockResolvedValue({
      seq: 1,
      session: {},
      turns: [{ turn_id: "t1", attempt: 1, stop_reason: "end_turn" }],
      items: [
        {
          id: "a1",
          turn_id: "t1",
          status: "completed",
          type: "assistant_text",
          text: "Done",
        },
      ],
    })
    mocks.getSessionTranscriptItems.mockResolvedValue({ items: [] })
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {/* The conversation has gone on with another agent since. */}
        <TurnAgentProvider
          value={{ agentType: "claude_code", conversationId: 7 }}
        >
          <SubagentSessionDialog
            open
            onOpenChange={() => {}}
            sessionId="019a1cf0-5aaa-7bbb-8ccc-0123456789ab"
            agentType="codex"
            instance="codex@work"
          />
        </TurnAgentProvider>
      </NextIntlClientProvider>
    )
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByText("codex on codex@work")).toBeInTheDocument()
    expect(mocks.getSessionTranscript).toHaveBeenLastCalledWith(
      "codex",
      "019a1cf0-5aaa-7bbb-8ccc-0123456789ab",
      "codex@work"
    )
  })

  it("reads once more when the sub-agent finishes, even while a read is out", async () => {
    // Begun before the sub-agent's last words, and still out when it ends.
    mocks.getConversation.mockResolvedValue({ turns: [] })
    mocks.getSessionTranscript.mockReset()
    mocks.getSessionTranscript.mockReturnValueOnce(new Promise(() => {}))
    mocks.getSessionTranscript.mockResolvedValueOnce({
      seq: 1,
      session: {},
      turns: [{ turn_id: "t1", attempt: 1, stop_reason: "end_turn" }],
      items: [
        {
          id: "a1",
          turn_id: "t1",
          status: "completed",
          type: "assistant_text",
          text: "In conclusion",
        },
      ],
    })
    const dialog = (live: boolean) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubagentSessionDialog
          open
          onOpenChange={() => {}}
          sessionId="019a1cf0-5aaa-7bbb-8ccc-0123456789ab"
          agentType="codex"
          instance="codex@work"
          live={live}
        />
        <output>second read landed</output>
      </NextIntlClientProvider>
    )
    const { rerender } = render(dialog(true))
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(1)

    rerender(dialog(false))
    expect(screen.getByText("second read landed")).toBeInTheDocument()
    expect(mocks.getSessionTranscript).toHaveBeenCalledTimes(2)
  })

  it("reads the calls a snapshot cut, a part at a time and once each", async () => {
    vi.useFakeTimers()
    const call = (id: string, output?: string) => ({
      id,
      turn_id: "t1",
      status: "completed",
      type: "tool_call",
      name: "exec_command",
      canonical: "shell",
      output,
    })
    mocks.getConversation.mockResolvedValue({ turns: [] })
    mocks.getSessionTranscript.mockImplementation(async () => ({
      seq: 1,
      session: {},
      turns: [{ turn_id: "t1", attempt: 1 }],
      items: [call("c0"), call("c1"), call("c2", "in full")],
      trimmed: ["c0", "c1"],
    }))
    mocks.getSessionTranscriptItems.mockImplementation(
      async (_agent, _session, _instance, ids: string[]) => ({
        items: [call(ids[0], "read back")],
        rest: ids.slice(1),
      })
    )
    const asked = () =>
      mocks.getSessionTranscriptItems.mock.calls.map((args) => args[3])
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <SubagentSessionDialog
          open
          onOpenChange={() => {}}
          sessionId="child-1"
          agentType="codex"
          live
        />
      </NextIntlClientProvider>
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(asked()).toEqual([["c0", "c1"], ["c1"]])

    // The child is read again while it works, which cuts them again.
    const reads = mocks.getSessionTranscript.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(mocks.getSessionTranscript.mock.calls.length).toBeGreaterThan(reads)
    expect(asked()).toHaveLength(2)
  })
})

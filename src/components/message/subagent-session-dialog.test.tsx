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

const mockGetConversation = vi.fn()

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api")
  return {
    ...actual,
    getConversation: (...args: unknown[]) => mockGetConversation(...args),
  }
})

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

vi.mock("@/components/message/content-parts-renderer", () => ({
  ContentPartsRenderer: ({
    parts,
  }: {
    parts: Array<{ type: string; text?: string }>
  }) => (
    <div>
      {parts.map((part, idx) => (
        <span key={idx}>{part.text ?? part.type}</span>
      ))}
    </div>
  ),
}))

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
    mockGetConversation.mockReset()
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
    mockGetConversation
      .mockResolvedValueOnce(detail("running"))
      .mockResolvedValue(detail("passed", 0))

    renderDialog({
      open: true,
      live: false,
      sessionId: "parent",
      backgroundToolCallId: "selected",
    })
    await act(async () => {})
    expect(mockGetConversation).toHaveBeenCalledWith("antigravity", "parent")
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
    const initial = makeDetail([makeTurn("t1", "step 1")])
    const updated = makeDetail([makeTurn("t1", "step 1 + more")])

    mockGetConversation
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(updated)
      .mockResolvedValue(updated)

    const { rerender } = renderDialog({ open: true, live: false })
    await act(async () => {
      await Promise.resolve()
    })

    expect(mockGetConversation).toHaveBeenCalledTimes(1)
    expect(screen.getByText("step 1")).toBeInTheDocument()
    expect(headerSpinner()).not.toBeNull()

    // 2s：内容未变，继续跟随
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(2)
    expect(headerSpinner()).not.toBeNull()

    // 4s：内容变化，刷新视图并重置 30s 空闲计时
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(3)
    expect(screen.getByText("step 1 + more")).toBeInTheDocument()
    expect(headerSpinner()).not.toBeNull()

    // 之后 28s（未满 30s）仍在继续轮询
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        FOLLOW_IDLE_TIMEOUT_MS - LIVE_REFRESH_MS
      )
    })
    const callsBeforeTimeout = mockGetConversation.mock.calls.length
    expect(callsBeforeTimeout).toBeGreaterThan(3)
    expect(headerSpinner()).not.toBeNull()

    // 满 30s 无变化：本次触发检查后停止轮询并隐藏旋转图标
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    const callsAtTimeout = mockGetConversation.mock.calls.length
    expect(callsAtTimeout).toBe(callsBeforeTimeout + 1)
    expect(headerSpinner()).toBeNull()

    // 再推进多个周期，不再发起请求
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 5)
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(callsAtTimeout)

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
    expect(mockGetConversation).toHaveBeenCalledTimes(callsAtTimeout + 1)
  })

  it("AC2: live=true 时每 2 秒持续重读（超过 30 秒也不停），关闭后停止请求", async () => {
    const stable = makeDetail([makeTurn("t1", "running")])
    mockGetConversation.mockResolvedValue(stable)

    const { rerender } = renderDialog({ open: true, live: true })
    await act(async () => {
      await Promise.resolve()
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(1)

    // 推进 34 秒，即使内容完全相同也持续每 2 秒重读（1 + 17 = 18 次）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        FOLLOW_IDLE_TIMEOUT_MS + LIVE_REFRESH_MS * 2
      )
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(18)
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
    expect(mockGetConversation).toHaveBeenCalledTimes(18)
  })

  it("AC3: 读取未返回时不叠加新请求，旧请求晚返回不覆盖新会话结果", async () => {
    let resolveFirst!: (val: DbConversationDetail) => void
    const firstPending = new Promise<DbConversationDetail>((resolve) => {
      resolveFirst = resolve
    })
    const secondDetail = makeDetail([makeTurn("t2", "newer session")])

    mockGetConversation
      .mockReturnValueOnce(firstPending)
      .mockResolvedValueOnce(secondDetail)

    const { rerender } = renderDialog({
      open: true,
      live: true,
      sessionId: "child-1",
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(1)

    // 第一个请求未返回期间，定时器触发不应叠加新请求
    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 3)
    })
    expect(mockGetConversation).toHaveBeenCalledTimes(1)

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
    expect(mockGetConversation).toHaveBeenCalledTimes(2)
    expect(screen.getByText("newer session")).toBeInTheDocument()

    // 第一个旧请求此时返回，不得覆盖 child-2 的视图
    await act(async () => {
      resolveFirst(makeDetail([makeTurn("t1", "stale session")]))
      await Promise.resolve()
    })
    expect(screen.getByText("newer session")).toBeInTheDocument()
    expect(screen.queryByText("stale session")).toBeNull()
  })

  it("显示后端返回的读取失败详情", async () => {
    mockGetConversation.mockRejectedValue({
      code: "not_found",
      message: "Not found",
      detail: "conversation 019a1cf0 not found",
    })
    renderDialog({ open: true })
    await act(async () => {})
    expect(screen.getByText("conversation 019a1cf0 not found")).toBeVisible()
    expect(screen.queryByText("[object Object]")).toBeNull()
  })
})

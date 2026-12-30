import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { runInNewContext } from "node:vm"
import { act, cleanup, renderHook, waitFor } from "@testing-library/react"
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { toast } from "sonner"
import { transpileModule, ScriptTarget } from "typescript"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useMessageQueue } from "@/hooks/use-message-queue"
import { useSessionFeedback } from "@/hooks/use-session-feedback"
import { acpGetSessionSnapshot, submitSessionFeedback } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { draftFromDisplayCopy } from "@/lib/extensions/acp-compat"
import { notify } from "@/lib/notify"
import { buildSteerPayload } from "@/lib/prompt-draft"
import { flushRetryDelayMs } from "@/lib/queue-flush"
import { deliverQueuedSteer } from "@/lib/queued-steer"
import type {
  FeedbackItem,
  LiveSessionSnapshot,
  PromptDraft,
} from "@/lib/types"

vi.mock("@/contexts/acp-connections-context", () => ({ useAcpEvent: vi.fn() }))
const tCmp = (key: string) => key
vi.mock("next-intl", () => ({ useTranslations: () => tCmp }))
vi.mock("@/lib/api", () => ({
  acpGetSessionSnapshot: vi.fn(),
  submitSessionFeedback: vi.fn(),
}))
vi.mock("@/lib/notify", () => ({ notify: vi.fn() }))
vi.mock("sonner", () => ({ toast: { info: vi.fn() } }))

const source = readFileSync(
  resolve(
    process.cwd(),
    "src/components/conversations/conversation-detail-panel.tsx"
  ),
  "utf8"
)
const handlerStart = source.indexOf(
  "const handleAppendQueuedAsFeedback = useCallback("
)
// 切到 useCallback 的收尾行：函数体缩进更深，第一个 "\n  )\n" 即其结尾。
const handlerEnd = source.indexOf("\n  )\n", handlerStart) + 4
const flushStart = source.indexOf(
  "  useEffect(() => {",
  source.indexOf("// Flush queued messages whenever the agent")
)
// 上游已移除 `liveMessage` 镜像 effect；flush 的收尾以依赖数组结束为准。
const flushDeps = source.indexOf("\n  }, [\n    readyToSend,", flushStart)
const flushEnd = source.indexOf("\n  ])", flushDeps) + 5
expect(handlerStart).toBeGreaterThan(-1)
expect(handlerEnd).toBeGreaterThan(handlerStart)
expect(flushStart).toBeGreaterThan(-1)
expect(flushEnd).toBeGreaterThan(flushStart)

// 完整面板依赖会话生命周期和工作区布局。直接编译并执行生产回调与 flush
// effect，避免在 harness 中复制待测逻辑；队列、反馈 hook 和 payload 编码均用实物。
const usePanelQueueActions = runInNewContext(
  transpileModule(
    `(function ({ useCallback, useEffect, msgQueue, mqGetItem, mqRemove, mqRequeueFront,
      feedback, feedbackSteer, appendingQueuedIdRef, appendingQueuedId,
      editInFlight, editInFlightRef,
      setAppendingQueuedId, notify, toErrorMessage, buildSteerPayload, tabId, tCmp,
      deliverQueuedSteer, toast, draftFromDisplayCopy,
      readyToSend, readyToSendRef, queueBlocked, queueBlockedRef, runtimeSyncState, resendsPending, flushRetryDelayMs,
      lastFlushBounceAtRef, autoSendQueueRef, handleSendRef, selectedModeIdRef,
      nextAgentBlocked, agentSwitch, askForMode, isActive, stopped, queueHeadInEdit,
      setTimeout, clearTimeout }) {
      ${source.slice(handlerStart, handlerEnd)}
      ${source.slice(flushStart, flushEnd)}
      return handleAppendQueuedAsFeedback
    })`,
    { compilerOptions: { target: ScriptTarget.ES2022 } }
  ).outputText
) as (scope: Record<string, unknown>) => (id: string) => Promise<void>

const mockSnapshot = vi.mocked(acpGetSessionSnapshot)
const mockSubmit = vi.mocked(submitSessionFeedback)
const attachmentDraft: PromptDraft = {
  displayText: "完整反馈文本\n第二行 [截图]",
  blocks: [
    { type: "text", text: "完整反馈文本\n第二行" },
    { type: "image", data: "QUJD", mime_type: "image/png" },
    { type: "resource_link", uri: "file:///notes.md", name: "notes.md" },
  ],
}
const nextDraft: PromptDraft = {
  displayText: "下一条",
  blocks: [{ type: "text", text: "下一条" }],
}
function note(status: FeedbackItem["status"] = "delivered"): FeedbackItem {
  return {
    id: "feedback-1",
    text: attachmentDraft.displayText,
    status,
    created_at: "2026-10-14T00:00:00Z",
  }
}
function snapshot(native = true): LiveSessionSnapshot {
  return {
    feedback: [],
    feedback_tool_available: true,
    native_steering_available: native,
  } as unknown as LiveSessionSnapshot
}

let feedbackTestOwnerSeq = 0

function useQueuePanelHarness({
  connectionReady = false,
  waitingForAnswer = false,
  questionTimedOut = false,
  accountSwitchPending = false,
} = {}) {
  const [owner] = useState<`draft:${string}`>(() => {
    feedbackTestOwnerSeq += 1
    return `draft:feedback-test-${feedbackTestOwnerSeq}`
  })
  const queue = useMessageQueue(owner)
  const feedback = useSessionFeedback({
    connectionId: "c1",
    connStatus: "prompting",
    enabled: true,
  })
  const remove = useMemo(() => vi.fn(queue.remove), [queue.remove])
  const requeueFront = useMemo(
    () => vi.fn(queue.requeueFront),
    [queue.requeueFront]
  )
  const [appendingQueuedId, setAppendingQueuedId] = useState<string | null>(
    null
  )
  const appendingQueuedIdRef = useRef<string | null>(null)
  const editInFlightRef = useRef(false)
  const readyToSendRef = useRef(connectionReady)
  const queueBlocked =
    waitingForAnswer || questionTimedOut || accountSwitchPending
  const queueBlockedRef = useRef(queueBlocked)
  useLayoutEffect(() => {
    readyToSendRef.current = connectionReady
    queueBlockedRef.current = queueBlocked
  }, [connectionReady, queueBlocked])
  const lastFlushBounceAtRef = useRef(0)
  const autoSendQueueRef = useRef(queue.dequeue)
  const [flushSend] = useState(() => vi.fn())
  const handleSendRef = useRef(flushSend)
  const selectedModeIdRef = useRef("当前模式")
  const append = usePanelQueueActions({
    useCallback,
    useEffect,
    msgQueue: queue.queue,
    mqGetItem: queue.getItem,
    mqRemove: remove,
    mqRequeueFront: requeueFront,
    feedback,
    feedbackSteer: feedback.steer,
    appendingQueuedIdRef,
    appendingQueuedId,
    editInFlight: false,
    editInFlightRef,
    setAppendingQueuedId,
    notify,
    toErrorMessage,
    buildSteerPayload,
    deliverQueuedSteer,
    toast,
    draftFromDisplayCopy,
    tabId: "tab-1",
    tCmp,
    readyToSend: connectionReady,
    readyToSendRef,
    queueBlocked,
    queueBlockedRef,
    runtimeSyncState: "idle",
    // 未读便签重发闸门（上游 v0.54.0）：这些用例不涉及重发，始终为 0。
    resendsPending: 0,
    flushRetryDelayMs,
    lastFlushBounceAtRef,
    autoSendQueueRef,
    handleSendRef,
    selectedModeIdRef,
    nextAgentBlocked: false,
    agentSwitch: { held: false, waitsInSettings: false },
    askForMode: () => {},
    isActive: true,
    stopped: false,
    queueHeadInEdit: false,
    setTimeout,
    clearTimeout,
  })
  return {
    queue,
    feedback,
    remove,
    requeueFront,
    appendingQueuedId,
    appendingQueuedIdRef,
    append,
    flushSend,
  }
}

async function setup(connectionReady = false, waitingForAnswer = false) {
  const initialProps: {
    connectionReady: boolean
    waitingForAnswer?: boolean
    questionTimedOut?: boolean
    accountSwitchPending?: boolean
  } = { connectionReady, waitingForAnswer }
  const harness = renderHook(useQueuePanelHarness, {
    initialProps,
  })
  await waitFor(() =>
    expect(harness.result.current.feedback.steerAvailable).toBe(true)
  )
  act(() => {
    harness.result.current.queue.enqueue(nextDraft, "下一条模式")
    harness.result.current.queue.enqueue(attachmentDraft, "原模式", {
      adoptSendTimeMode: true,
    })
  })
  return { ...harness, id: harness.result.current.queue.queue[1].id }
}

beforeEach(() => {
  vi.resetAllMocks()
  mockSnapshot.mockResolvedValue(snapshot())
  mockSubmit.mockResolvedValue(note())
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("ConversationDetailPanel 追加队列反馈行为", () => {
  it("切号期间保留带附件的队列，重连后按原顺序发送队首", async () => {
    const { result, rerender } = await setup()
    vi.useFakeTimers()
    rerender({ connectionReady: true, accountSwitchPending: true })
    act(() => vi.runOnlyPendingTimers())
    expect(result.current.flushSend).not.toHaveBeenCalled()
    expect(result.current.queue.queue.map((row) => row.draft)).toEqual([
      nextDraft,
      attachmentDraft,
    ])
    rerender({ connectionReady: true, accountSwitchPending: false })
    act(() => vi.runOnlyPendingTimers())
    expect(result.current.flushSend).toHaveBeenCalledExactlyOnceWith(
      nextDraft,
      "下一条模式",
      { fromQueueFlush: true }
    )
    expect(result.current.queue.queue[0]?.draft).toEqual(attachmentDraft)
  })

  it("耗尽撤卡后不自动发送且保留旧队列", async () => {
    const { result, rerender } = await setup(false, true)
    vi.useFakeTimers()
    rerender({ connectionReady: true, questionTimedOut: true })
    act(() => vi.advanceTimersByTime(600_000))
    expect(result.current.flushSend).not.toHaveBeenCalled()
    expect(result.current.queue.queue).toHaveLength(2)
  })

  it("提问跨越前台回合后不自动派出队列，回答后才恢复", async () => {
    const { result, rerender } = await setup(false, true)
    vi.useFakeTimers()
    rerender({ connectionReady: true, waitingForAnswer: true })
    act(() => vi.advanceTimersByTime(300_000))
    expect(result.current.flushSend).not.toHaveBeenCalled()
    expect(result.current.queue.queue).toHaveLength(2)
    rerender({ connectionReady: true, waitingForAnswer: false })
    act(() => vi.runOnlyPendingTimers())
    expect(result.current.flushSend).toHaveBeenCalledTimes(1)
    expect(result.current.flushSend).toHaveBeenCalledWith(
      nextDraft,
      "下一条模式",
      { fromQueueFlush: true }
    )
  })

  it.each(["delivered", "pending"] as const)(
    "steer %s 成功保持移除、完整传递文本与 blocks，不再次回队",
    async (status) => {
      const { result, id } = await setup()
      const accepted = note(status)
      mockSubmit.mockResolvedValue(accepted)
      await act(async () => {
        await result.current.append(id)
      })
      expect(result.current.remove).toHaveBeenCalledTimes(1)
      expect(result.current.remove).toHaveBeenCalledWith(id)
      expect(mockSubmit).toHaveBeenCalledTimes(1)
      expect(mockSubmit).toHaveBeenCalledWith(
        "c1",
        attachmentDraft.displayText,
        attachmentDraft.blocks,
        expect.any(String),
        expect.any(AbortSignal)
      )
      expect(mockSubmit.mock.calls[0][2]).toBe(attachmentDraft.blocks)
      expect(result.current.queue.queue.map((item) => item.draft)).toEqual([
        nextDraft,
      ])
      expect(result.current.feedback.notes).toEqual([accepted])
      expect(result.current.requeueFront).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()
      expect(result.current.appendingQueuedId).toBeNull()
      expect(result.current.appendingQueuedIdRef.current).toBeNull()
      if (status === "pending")
        expect(result.current.feedback.channel).toBe("pull")
    }
  )

  it("内部降级仍返回 delivered 时不回队，并接受反馈 hook 的通道转换", async () => {
    const { result, id } = await setup()
    mockSnapshot.mockResolvedValue(snapshot(false))
    await act(async () => {
      await result.current.append(id)
    })
    expect(result.current.feedback.channel).toBe("pull")
    expect(result.current.feedback.notes).toEqual([note()])
    expect(result.current.queue.queue.map((item) => item.draft)).toEqual([
      nextDraft,
    ])
    expect(result.current.remove).toHaveBeenCalledTimes(1)
    expect(result.current.remove).toHaveBeenCalledWith(id)
    expect(result.current.requeueFront).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    "steer reject 恢复原 draft、mode 和 adoptSendTimeMode 到队首，提示失败（native=%s）",
    async (native) => {
      mockSnapshot.mockResolvedValue(snapshot(native))
      const { result, id } = await setup()
      mockSubmit.mockRejectedValue(new Error("反馈提交失败"))
      await act(async () => {
        await result.current.append(id)
      })
      expect(result.current.remove).toHaveBeenCalledTimes(1)
      expect(result.current.remove).toHaveBeenCalledWith(id)
      expect(result.current.requeueFront).toHaveBeenCalledTimes(1)
      expect(result.current.requeueFront).toHaveBeenCalledWith(
        attachmentDraft,
        "原模式",
        { adoptSendTimeMode: true }
      )
      const restored = result.current.queue.queue[0]
      expect(restored.draft).toBe(attachmentDraft)
      expect(restored.modeId).toBe("原模式")
      expect(restored.adoptSendTimeMode).toBe(true)
      expect(result.current.queue.queue[1].draft).toBe(nextDraft)
      expect(result.current.feedback.notes).toEqual([])
      expect(notify).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenCalledWith({
        level: "error",
        key: "steer-failed:tab-1",
        title: native ? "steerFailed" : "steerNoteFailed",
        description: "反馈提交失败",
      })
      expect(result.current.appendingQueuedId).toBeNull()
      expect(result.current.appendingQueuedIdRef.current).toBeNull()
    }
  )

  it("同 tick 重复、另一项竞争和重渲染后的追加只提交一次，完成后释放锁", async () => {
    const { result, id } = await setup()
    const otherId = result.current.queue.queue[0].id
    let release!: (item: FeedbackItem) => void
    mockSubmit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    const originalAppend = result.current.append
    let pending!: Promise<void>
    act(() => {
      pending = originalAppend(id)
      void originalAppend(id)
      void originalAppend(otherId)
    })
    expect(result.current.appendingQueuedId).toBe(id)
    expect(result.current.appendingQueuedIdRef.current).toBe(id)
    expect(result.current.queue.queue.map((item) => item.id)).toEqual([otherId])
    act(() => {
      void result.current.append(otherId)
    })
    expect(mockSubmit).toHaveBeenCalledTimes(1)
    expect(result.current.remove).toHaveBeenCalledTimes(1)
    expect(result.current.remove).toHaveBeenCalledWith(id)
    await act(async () => {
      release(note())
      await pending
    })
    await act(async () => {
      await result.current.append(otherId)
    })
    expect(mockSubmit).toHaveBeenCalledTimes(2)
    expect(result.current.queue.queue).toEqual([])
    expect(result.current.requeueFront).not.toHaveBeenCalled()
  })

  it("同 tick 的 flush 先取走队首时，旧追加回调不 steer、不回队", async () => {
    const { result, rerender } = await setup()
    vi.useFakeTimers()
    rerender({ connectionReady: true })
    const id = result.current.queue.queue[0].id
    const staleAppend = result.current.append
    await act(async () => {
      vi.runOnlyPendingTimers()
      // React 尚未提交，渲染队列仍含该 id，权威队列已被真实 flush 取走。
      expect(result.current.queue.queue[0].id).toBe(id)
      expect(result.current.queue.getItem(id)).toBeUndefined()
      await staleAppend(id)
    })
    expect(result.current.flushSend).toHaveBeenCalledTimes(1)
    expect(result.current.flushSend).toHaveBeenCalledWith(
      nextDraft,
      "下一条模式",
      { fromQueueFlush: true }
    )
    expect(mockSubmit).not.toHaveBeenCalled()
    expect(result.current.remove).not.toHaveBeenCalled()
    expect(result.current.requeueFront).not.toHaveBeenCalled()
    expect(result.current.queue.queue.map((item) => item.draft)).toEqual([
      attachmentDraft,
    ])
    expect(result.current.appendingQueuedId).toBeNull()
    expect(result.current.appendingQueuedIdRef.current).toBeNull()
  })

  it("原子移除返回空时立即放弃，不提交也不恢复旧队列项", async () => {
    const { result, id } = await setup()
    result.current.remove.mockImplementationOnce((queuedId) => {
      result.current.queue.remove(queuedId)
      return undefined
    })
    await act(async () => {
      await result.current.append(id)
    })
    expect(result.current.remove).toHaveBeenCalledWith(id)
    expect(mockSubmit).not.toHaveBeenCalled()
    expect(result.current.requeueFront).not.toHaveBeenCalled()
    expect(result.current.queue.queue.map((item) => item.draft)).toEqual([
      nextDraft,
    ])
    expect(result.current.appendingQueuedId).toBeNull()
    expect(result.current.appendingQueuedIdRef.current).toBeNull()
  })

  it("同 tick 编辑 draft 后追加采用权威新内容，失败恢复也保留新内容", async () => {
    const { result, id } = await setup()
    const staleAppend = result.current.append
    const editedDraft = {
      ...attachmentDraft,
      displayText: "编辑后的反馈 [截图]",
    }
    mockSubmit.mockRejectedValue(new Error("反馈提交失败"))
    await act(async () => {
      result.current.queue.updateItem(id, editedDraft)
      await staleAppend(id)
    })
    expect(mockSubmit).toHaveBeenCalledWith(
      "c1",
      editedDraft.displayText,
      editedDraft.blocks,
      expect.any(String),
      expect.any(AbortSignal)
    )
    expect(result.current.requeueFront).toHaveBeenCalledWith(
      editedDraft,
      "原模式",
      { adoptSendTimeMode: true }
    )
    expect(result.current.queue.queue[0].draft).toBe(editedDraft)
  })

  it.each(["", " \t\n "])(
    "不存在或空白 payload（%j）的队列项不修改队列、不调用后端",
    async (displayText) => {
      const { result } = await setup()
      const emptyDraft: PromptDraft = {
        displayText,
        blocks: [{ type: "image", data: "QUJD", mime_type: "image/png" }],
      }
      act(() => {
        result.current.queue.enqueue(emptyDraft, null)
      })
      const before = result.current.queue.queue
      await act(async () => {
        await result.current.append("missing")
        await result.current.append(before[2].id)
      })
      expect(result.current.queue.queue).toBe(before)
      expect(result.current.remove).not.toHaveBeenCalled()
      expect(result.current.requeueFront).not.toHaveBeenCalled()
      expect(mockSubmit).not.toHaveBeenCalled()
    }
  )

  it("追加先取得项时，同 tick 已排定的 flush 定时器也暂停", async () => {
    const { result, rerender, id } = await setup()
    vi.useFakeTimers()
    rerender({ connectionReady: true })
    let release!: (item: FeedbackItem) => void
    mockSubmit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    let pending!: Promise<void>
    act(() => {
      pending = result.current.append(id)
      vi.runOnlyPendingTimers()
    })
    expect(result.current.flushSend).not.toHaveBeenCalled()
    expect(result.current.queue.queue.map((item) => item.draft)).toEqual([
      nextDraft,
    ])
    await act(async () => {
      release(note())
      await pending
    })
    act(() => vi.runOnlyPendingTimers())
    expect(result.current.flushSend).toHaveBeenCalledTimes(1)
    expect(result.current.requeueFront).not.toHaveBeenCalled()
  })

  it("追加期间即使连接就绪也暂停 flush，完成后恢复剩余队列", async () => {
    const { result, rerender, id } = await setup()
    vi.useFakeTimers()
    let release!: (item: FeedbackItem) => void
    mockSubmit.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
        })
    )
    let pending!: Promise<void>
    act(() => {
      pending = result.current.append(id)
    })
    rerender({ connectionReady: true })
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(result.current.flushSend).not.toHaveBeenCalled()
    expect(result.current.queue.queue.map((item) => item.draft)).toEqual([
      nextDraft,
    ])
    await act(async () => {
      release(note())
      await pending
    })
    act(() => {
      vi.runOnlyPendingTimers()
    })
    expect(result.current.flushSend).toHaveBeenCalledTimes(1)
    expect(result.current.flushSend).toHaveBeenCalledWith(
      nextDraft,
      "下一条模式",
      { fromQueueFlush: true }
    )
    expect(result.current.queue.queue).toEqual([])
  })
})

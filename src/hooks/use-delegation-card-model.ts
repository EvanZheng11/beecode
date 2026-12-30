"use client"

/**
 * Resolves a unified "delegation card model" — agent type, task, status,
 * child ids — from a `delegate_to_agent` tool call, in priority order:
 *   live `DelegationContext` binding → persisted `meta["codeg.delegation"]`
 *   → parsed tool input/output. The same model drives the timeline's
 *   delegation and resumed-delegation rows and the top-right
 *   `SubAgentOverlay`, so they never disagree on what a sub-agent is doing.
 *
 * Pure parsing lives in `@/lib/delegation-card`; this hook adds the React-state
 * reads it can't do on its own: the live binding
 * (`useDelegatedSubSession`), whether the child connection is parked on a
 * decision (so the card can badge "waiting"), whether it has replied and only
 * a command it started still runs ("replied"), and until when a usage limit
 * holds the child.
 */

import { useMemo } from "react"

import { type AgentType, type RemoteDelegationStatus } from "@/lib/types"
import type { ToolCallState } from "@/lib/adapters/ai-elements-adapter"
import { useOptionalDelegation } from "@/contexts/delegation-context"
import { useDelegatedSubSession } from "@/hooks/use-delegated-sub-session"
import { usePausedUntil } from "@/hooks/use-paused-until"
import {
  selectOpenRequests,
  selectTimelineView,
} from "@/stores/conversation-runtime/selectors"
import type { ConversationRuntimeState } from "@/stores/conversation-runtime/shape"
import { useConversationRuntimeStore } from "@/stores/conversation-runtime/store"
import { transcriptBackgroundTasks } from "@/lib/live-runs"
import {
  isAffirmedResume,
  parseDelegateTaskId,
  parseDelegationMeta,
  parseInput,
  parseToolOutput,
  remoteCardStatus,
  resolveDelegationStatus,
  type DelegationCardStatus,
  type ParsedToolOutput,
} from "@/lib/delegation-card"
import { taskEnding, type StatusReport } from "@/lib/delegation-status"

/** The raw inputs a `delegate_to_agent` tool call carries — what the
 *  delegation row reads off its call, and the shape `SubAgentOverlay`
 *  extracts from the last assistant turn's tool-call parts. */
export interface DelegationCardSource {
  parentToolUseId: string
  input?: string | null
  output?: string | null
  errorText?: string | null
  state?: ToolCallState
  meta?: Record<string, unknown> | null
  /**
   * A broker task id to resolve the live binding by when `parentToolUseId`
   * matches none. Set by `DelegationResumeRow`: a resume re-binds the child
   * to the ORIGINAL `delegate_to_agent` call's tool_use_id, so the resume
   * call's own id is never a binding key — the task id in its arguments is.
   */
  taskIdHint?: string | null
  /**
   * The newest `get_delegation_status` report on this task that came after the
   * call (the timeline hands it over): how the task ended, when no live binding
   * or stored meta says.
   */
  laterReport?: StatusReport | null
}

/**
 * Who a delegation card shows as running the task: an assistant (with the
 * agent it ran on, when known) or a bare agent. Resolved once here and handed
 * whole to every surface that draws it (`DelegationIdentityAvatar` /
 * `DelegationIdentityName`), so none can fall back to the bare agent.
 */
export interface DelegationIdentity {
  /** The agent that runs (ran) the task. For an assistant, taken only from the
   *  backend's own evidence — never from the call's `agent_type` argument,
   *  which the backend ignores — so it stays null until that arrives. */
  agentType: AgentType | null
  assistantId: number | null
  /** The assistant's name when the delegation started: the fallback for a row
   *  the assistants store does not hold. */
  assistantName: string | null
  /** The owner's assistant it ran as (its uid), looked up on the roster;
   *  with it, `assistantId` is that assistant's row. Null for a plain agent
   *  delegation and for one from before them (then `assistantId` is the
   *  collaboration settings' assistant). */
  botUid: string | null
}

/**
 * 远程委派在卡片上的视图：任务在哪台机器、远程状态、远程会话与跳转信息。
 * 三条来源（实时事件绑定 → 快照 meta → 工具输出/报告）合并成这一份。
 */
export interface RemoteDelegationView {
  /** 保存的远程连接 id（用于跳转/判断连接是否已被删除）。连接删除后为
   *  `null`：历史卡仍显示机器名，但没有可操作的连接。 */
  connectionId: number | null
  connectionName: string
  runId: string
  /** 远程会话 id —— 本机不存在该会话，绝不用它查本机记录。 */
  conversationId: number | null
  link: string | null
  worktree: { path: string; branch: string } | null
  /** 后端远程状态；来源没给就 `null`（交给通用状态解析）。 */
  status: RemoteDelegationStatus | null
  /** 远程在等什么（`permission` / `question` / `plan_approval`）。 */
  blockedOn: string | null
  resultPreview: string | null
  errorCode: string | null
  durationMs: number | null
}

export interface DelegationCardModel {
  agentType: AgentType | null
  identity: DelegationIdentity
  task: string | null
  taskId: string | null
  status: DelegationCardStatus
  errorCode: string | undefined
  /** When the sub-agent, stopped by a usage limit, goes on by itself; its
   *  status is "running" then. */
  pausedUntil: string | null
  childConversationId: number | null
  childConnectionId: string | null
  closeConnectionId?: string | null
  closeStartedSeq?: number
  recordClosed?: (status: "ok" | "err", errorCode?: string) => void
  /** 远程委派视图；非远程委派为 `null`。 */
  remote: RemoteDelegationView | null
  /** False when there's no live binding and the input parsed to neither an
   *  agent type nor a task — nothing useful to draw. Callers render null. */
  hasModel: boolean
}

/** Whether a conversation's agent has ended its turn while a command it
 *  started still runs. */
function commandOutlivesReply(
  runtime: ConversationRuntimeState,
  conversationId: number
): boolean {
  const transcript = runtime.byConversationId.get(conversationId)?.transcript
  // A history's open item says nothing about now.
  if (!transcript || transcript.connectionId === null) return false
  const last = transcript.turns[transcript.turns.length - 1]
  if (last?.stop_reason !== "end_turn") return false
  return transcriptBackgroundTasks(
    selectTimelineView(runtime, conversationId)
  ).some((task) => task.task_type === "shell" || task.task_type === "monitor")
}

export function useDelegationCardModel(
  source: DelegationCardSource
): DelegationCardModel {
  const {
    parentToolUseId,
    input,
    output,
    errorText,
    state,
    meta,
    taskIdHint,
    laterReport,
  } = source

  const parsed = useMemo(() => parseInput(input), [input])
  const parsedMeta = useMemo(() => parseDelegationMeta(meta), [meta])
  const taskId = useMemo(
    () => parseDelegateTaskId(output, errorText),
    [output, errorText]
  )

  // `enabled: false` — the model never fetches the child's persisted detail; it
  // only needs the live `binding` (agent type, status, child ids). The child's
  // output is viewed via "查看会话" (SubAgentSessionDialog).
  const { binding: matchedBinding, recordLocalEnd } = useDelegatedSubSession(
    parentToolUseId,
    {
      enabled: false,
      fallbackTaskId: taskIdHint ?? taskId ?? parsedMeta?.taskId,
    }
  )

  // Parse the parent `delegate_to_agent` tool output once. Under async this is
  // a running *ack* (kind:"ack") while the child runs; a terminal kind:"outcome"
  // only for a fast-complete or a legacy synchronous result. Used purely to
  // derive the status badge and the child id for synthetic-id cards.
  const toolOutput = useMemo<ParsedToolOutput | null>(() => {
    if (errorText) {
      const parsedErr = parseToolOutput(errorText, true)
      if (parsedErr) return parsedErr
    }
    return parseToolOutput(output)
  }, [output, errorText])

  // A `taskIdHint` match must be CORROBORATED before it is trusted.
  //
  // `findByTaskId` scans the whole workspace's bindings — `DelegationProvider`
  // is mounted once in `app/workspace/layout.tsx`, above every conversation —
  // and a task id is just an argument the model wrote. Hand it another
  // conversation's id and the backend correctly refuses (`unknown_report`,
  // which names no agent and no child), but an unguarded lookup would still
  // find that conversation's binding and paint its agent, its task text and an
  // "open conversation" button into this one.
  //
  // So a task-id match is only an ENRICHMENT of a card this call's own
  // evidence already identifies. Two things can supply that evidence, and a
  // host that keeps the structured report gives the first:
  //   1. the report or the injected meta names the SAME child conversation
  //      (`broker.rs::resume_ack` carries `child_conversation_id`);
  //   2. failing that, the result AFFIRMS this resume in words. Hosts that
  //      drop `structuredContent` (OpenCode) leave only the message text, so
  //      requiring a child id would reject every binding forever and the live
  //      resumed card would never track its child. "Delegation resumed" still
  //      separates a real resume from `unknown_report`'s "Unknown task id",
  //      which is what a foreign id lands on.
  // A direct `parentToolUseId` hit needs none of this: that id is the binding
  // key itself, not a value the model chose.
  const binding = useMemo(() => {
    if (!matchedBinding) return undefined
    if (matchedBinding.parentToolUseId === parentToolUseId)
      return matchedBinding
    const named =
      toolOutput?.childConversationId ?? parsedMeta?.childConversationId
    if (named != null) {
      return named === matchedBinding.childConversationId
        ? matchedBinding
        : undefined
    }
    return isAffirmedResume(output, errorText) ? matchedBinding : undefined
  }, [
    matchedBinding,
    parentToolUseId,
    toolOutput,
    parsedMeta,
    output,
    errorText,
  ])

  // 远程委派视图：任一来源带 remote 就是远程任务。字段逐项取第一个有值的来源
  // （实时绑定 → 快照 meta → 工具输出/报告），状态以实时绑定最新。
  const remote = useMemo<RemoteDelegationView | null>(() => {
    const live = binding?.remote ?? null
    const fromMeta = parsedMeta?.remote ?? null
    const fromOutput = toolOutput?.remote ?? null
    const base = live ?? fromMeta ?? fromOutput
    if (!base) return null
    return {
      // 实时事件/报告可能把「连接已删除」写成 0（后端 `RemoteTaskInfo::info` 的
      // 兜底）：0 不是连接主键，一律归 null，卡片按「连接已删除」处理。
      connectionId:
        base.connectionId != null && base.connectionId >= 1
          ? base.connectionId
          : null,
      connectionName: base.connectionName,
      runId: base.runId,
      conversationId:
        base.conversationId ??
        fromMeta?.conversationId ??
        fromOutput?.conversationId ??
        null,
      link: base.link ?? fromMeta?.link ?? fromOutput?.link ?? null,
      worktree:
        base.worktree ?? fromMeta?.worktree ?? fromOutput?.worktree ?? null,
      status: live?.status ?? fromMeta?.status ?? fromOutput?.status ?? null,
      blockedOn: live?.blockedOn ?? null,
      // 实时事件的结果预览优先；刷新后只有 meta 的 `text_preview`。
      resultPreview: live?.resultPreview ?? parsedMeta?.resultPreview ?? null,
      errorCode:
        live?.errorCode ??
        parsedMeta?.errorCode ??
        toolOutput?.errorCode ??
        null,
      durationMs: live?.durationMs ?? null,
    }
  }, [
    binding?.remote,
    parsedMeta?.remote,
    parsedMeta?.errorCode,
    parsedMeta?.resultPreview,
    toolOutput?.remote,
    toolOutput?.errorCode,
  ])

  // Resolution order: live binding → persisted snapshot meta → the broker's
  // ack output (the synthetic-id path that emits no binding/meta).
  // 远程任务没有本机子连接/子会话：两个 id 一律为空，任何「按 child 查本机」的
  // 路径（加载子会话、订阅子连接、看子会话）都自然落空，不会误开本机会话。
  const childConversationId = remote
    ? null
    : (binding?.childConversationId ??
      parsedMeta?.childConversationId ??
      toolOutput?.childConversationId ??
      null)

  // 上游 0.61.0：只要子会话有任何未答复请求就算等待用户输入；本机连接仍按
  // `blockingPrompts` 取待答详情（权限卡展示用）。远程任务没有本机连接。
  const childConnectionIdLive = remote
    ? null
    : (binding?.childConnectionId ?? parsedMeta?.childConnectionId ?? null)
  const childAwaitingUser = useConversationRuntimeStore(
    (runtime) =>
      childConversationId != null &&
      selectOpenRequests(runtime, childConversationId).length > 0
  )

  // The assistant the task runs as: the live binding → the call's own
  // `assistant_id` → the broker report → the historical meta. Its name comes
  // from the same places, bar the call (which carries none).
  const assistantId =
    binding?.assistantId ??
    parsed.assistantId ??
    toolOutput?.assistantId ??
    parsedMeta?.assistantId ??
    null
  const assistantName =
    binding?.assistantName ??
    toolOutput?.assistantName ??
    parsedMeta?.assistantName ??
    null
  const botUid =
    binding?.botUid ??
    parsed.botUid ??
    toolOutput?.botUid ??
    parsedMeta?.botUid ??
    null

  // Live binding → the call's own `agent_type` argument → the broker report's
  // `agent_type` → the historical meta injected from the child's DB row. The
  // last two are what a `resume_delegation` card runs on: its arguments name a
  // task, never an agent. A call that names an assistant skips its own
  // `agent_type`: the backend ignores it (the assistant decides), so a host
  // that fills it in anyway must not paint the wrong agent.
  const agentType: AgentType | null =
    binding?.agentType ??
    (assistantId === null && botUid === null ? parsed.agentType : null) ??
    toolOutput?.agentType ??
    parsedMeta?.agentType ??
    null
  const identity = useMemo<DelegationIdentity>(
    () => ({ agentType, assistantId, assistantName, botUid }),
    [agentType, assistantId, assistantName, botUid]
  )
  const ended = useMemo(() => taskEnding(laterReport), [laterReport])
  // 远程状态优先：它区分了本机三态表达不了的「等远程处理 / 无法连接 / 取消未
  // 确认」。来源没给状态时回落到通用解析（此时 binding/meta 的三态仍有效）。
  const remoteStatus = remoteCardStatus(remote?.status)
  const resolved =
    remoteStatus ??
    resolveDelegationStatus({
      binding,
      parsedMeta,
      toolOutput,
      state,
      errorText,
      childAwaitingUser,
      ended,
    })
  // A restart leaves the record of a child that waits looking canceled, but
  // it goes on.
  const pausedUntil = usePausedUntil(
    resolved === "ok" || resolved === "waiting" ? null : childConversationId
  )
  const status = pausedUntil ? "running" : resolved
  const replied = useConversationRuntimeStore(
    (runtime) =>
      status === "running" &&
      !pausedUntil &&
      childConversationId != null &&
      commandOutlivesReply(runtime, childConversationId)
  )
  // What is read back from the saved conversation names the child but not the
  // connection it runs on; while it runs, its live binding does. Its status is
  // not taken from there: a binding whose end was missed stays running.
  const delegations = useOptionalDelegation()
  const runningChild =
    childConversationId !== null &&
    (status === "running" || status === "waiting")
      ? delegations?.findByChildConversationId(childConversationId)
      : undefined
  const childConnectionId =
    childConnectionIdLive ?? runningChild?.childConnectionId ?? null
  // The report is the only source for a call refused before any delegation
  // started (`assistant_not_found`, the companion's local refusals): no
  // binding, no meta.
  const reportedError =
    remote?.errorCode ??
    binding?.errorCode ??
    parsedMeta?.errorCode ??
    toolOutput?.errorCode ??
    ended?.errorCode ??
    undefined
  const errorCode = pausedUntil ? undefined : reportedError
  const resolvedTaskId =
    taskId ?? taskIdHint ?? binding?.taskId ?? parsedMeta?.taskId ?? null
  const closeConnectionId = binding?.childConnectionId ?? null

  return {
    agentType,
    identity,
    // Parsed raw_input first (full text on hosts that carry it), then the
    // live binding's preview, then the broker meta — the latter two are the
    // only sources on hosts whose announcements never carry arguments
    // (Cursor), covering live / refresh-mid-run / persisted respectively.
    task: parsed.task ?? binding?.task ?? parsedMeta?.task ?? null,
    taskId: resolvedTaskId,
    status: replied ? "replied" : status,
    errorCode,
    pausedUntil,
    childConversationId,
    childConnectionId:
      status === "ok" || status === "err" ? null : childConnectionId,
    closeConnectionId,
    closeStartedSeq: binding?.startedSeq,
    recordClosed: recordLocalEnd
      ? (finalStatus, finalErrorCode) =>
          recordLocalEnd(
            {
              parentToolUseId,
              taskId: resolvedTaskId,
              childConversationId,
              childConnectionId: closeConnectionId,
            },
            binding,
            { status: finalStatus, errorCode: finalErrorCode }
          )
      : undefined,
    remote,
    // Broker-stamped meta alone is proof enough of a delegation — the
    // persisted Cursor shape has empty raw_input and no live binding. So is a
    // report that named the child: a persisted `resume_delegation` result has
    // no binding and no meta until the DB injection runs, but its
    // `agent_type` / `child_conversation_id` already identify the sub-agent.
    hasModel: Boolean(
      remote ||
      binding ||
      parsed.agentType ||
      parsed.assistantId ||
      parsed.botUid ||
      parsed.task ||
      parsedMeta ||
      toolOutput?.agentType ||
      toolOutput?.childConversationId != null
    ),
  }
}

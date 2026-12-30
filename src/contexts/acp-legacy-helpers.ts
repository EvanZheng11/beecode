"use client"

// BeeCode 自有：上游 0.61.0 拆分 connections context 后，保留可视化提问、
// 权限工具调用解析、流式刷新窗口等辅助导出，供既有调用方与测试使用。

import { parseAskQuestionInput } from "@/lib/ask-question"
import type {
  ContentBlock,
  PendingQuestionState,
  PermissionOptionInfo,
  PlanEntryInfo,
  SessionConfigOptionInfo,
  SessionModeStateInfo,
  ToolCallImageWire,
  UserMessageBlock,
} from "@/lib/types"

/** ACP extensibility metadata attached to tool calls. */
export type ToolCallMeta = Record<string, unknown> | null

/**
 * An image attached to a tool call (e.g. codex-acp v0.14+ image generation).
 * Re-exports the wire-level `ToolCallImageWire` from `@/lib/types` so that
 * snapshot, live `tool_call(_update)` events, and `ToolCallInfo` share one
 * shape. `data` is base64 (potentially multi-MB), `mime_type` defaults to
 * `image/png` when the agent omits it, `uri` is the on-disk path when the
 * agent persisted the asset (e.g. codex's `~/.codex/generated_images/...`).
 */
export type ToolCallImage = ToolCallImageWire

export interface ToolCallInfo {
  tool_call_id: string
  title: string
  kind: string
  status: string
  content: string | null
  raw_input: string | null
  raw_output_chunks: string[]
  raw_output_total_bytes: number
  locations: unknown
  meta: ToolCallMeta
  /**
   * Replace-on-update: a fresh ToolCallUpdate carrying images replaces this
   * vec; an absent images field preserves the prior value. Empty array
   * means "no images on this tool call". Persisted via snapshot so a
   * frontend reconnecting mid-turn or after refresh sees the same image.
   */
  images: ToolCallImage[]
}

export interface PendingPermission {
  request_id: string
  tool_call: unknown
  options: PermissionOptionInfo[]
  /** Requests queued behind this card (only one shows at a time). */
  queued?: number
}

/** In-flight user prompt carried on a connection (from a `user_message` event
 *  or a snapshot's `pending_user_message`). Mirrored into the runtime as a
 *  synthesized user turn for cross-client VIEWERS so they see the sender's
 *  message (the sender renders its own optimistic turn and ignores it). */
export interface PendingUserMessage {
  messageId: string
  blocks: UserMessageBlock[]
}

export interface PendingQuestion {
  tool_call_id: string
  question: string
  /** 原 MCP 调用已结束；完整表单的回答通过新提示发送，不调用后端旧等待者。 */
  questions?: PendingQuestionState["questions"]
}

const STREAM_FLUSH_FRAME_MS = 16
const STREAM_FLUSH_MAX_MS = 192
const STREAM_FLUSH_CHARS_PER_FRAME = 8 * 1024
const STREAM_FLUSH_BLOCK_CHARS = 16

export type LiveContentBlock =
  /**
   * `parentToolUseId`: subagent attribution (claude-agent-acp ≥0.63,
   * `_meta.claudeCode.parentToolUseId`). Parented text/thinking belongs to
   * the live Agent capsule of that tool call — the runtime store routes it
   * out of the main thread. `undefined` = main-thread content.
   */
  | { type: "text"; text: string; parentToolUseId?: string }
  | { type: "thinking"; text: string; parentToolUseId?: string }
  | { type: "plan"; entries: PlanEntryInfo[] }
  | { type: "tool_call"; info: ToolCallInfo }
  /**
   * A message the user sent WHILE this turn was running, injected into it via
   * the native `_session/steering` channel. Not agent output: it marks the
   * point in the stream where the user interrupted, so
   * `buildStreamingTurnsFromLiveMessage` can close the assistant turn here,
   * render the message as its own user turn, and start the reply to it as a
   * new turn. Mirrors what a reload draws from the history — Claude Code's own
   * transcript for the built-in agent (`parsers/claude.rs`), the transcript
   * codeg writes for a custom one, where the steer is a marked prompt
   * (`parsers/acp_native.rs`) — so the live view and a reload agree. `id` is
   * the feedback note id.
   *
   * `createdAt` (ISO, the note's `created_at`) is taken before the backend
   * hands the text to the agent (`submit_feedback_native`), on the machine the
   * agent runs on — so it is directly comparable with, and earlier than, the
   * timestamp the history gives this message (the agent's own record, or
   * codeg's once the agent took it in). That ordering is what lets the runtime
   * store tell the history's copy of THIS message from the same words sent in
   * an earlier round (see `suppressPersistedSteeredPrompts`), and it is the
   * time the message shows.
   *
   * `blocks` is what the user actually sent, present only when the draft
   * carried more than plain text (image attachments). `text` alone cannot
   * stand in for it: it is the composer's DISPLAY form, which collapses
   * attachments into words, so a steered image would render as a sentence
   * about an image until a reload replaced it with the agent's own copy.
   * Absent for a text-only steer, where the renderer falls back to `text` and
   * the historical behaviour is unchanged.
   */
  | {
      type: "steering"
      id: string
      text: string
      createdAt: string
      blocks?: ContentBlock[] | null
    }
  /**
   * The turn FAILED: the adapter's typed terminal record, the prompt the agent
   * rejected, or codeg's verdict that nothing came back. Not agent output:
   * like a steer it closes the reply, and it renders as a `system` turn of its
   * own holding a `turn_error` block — what a reload draws from the agent's
   * own record of the failure (`parsers::turn_error_message`). At most one per
   * turn (see `TURN_FAILED`); `fromAgent` is whether `message` is the agent's
   * own words rather than codeg's verdict.
   */
  | { type: "turn_error"; message: string; fromAgent: boolean }

export interface LiveMessage {
  id: string
  role: "assistant" | "tool"
  content: LiveContentBlock[]
  startedAt: number
}

/** A stopped turn's record (see `ConnectionState.cancelledTurn`). */
export interface CancelledTurnReports {
  /** The turn's message, with every later report on one of its tool calls
   *  folded in. */
  message: LiveMessage
  /** The tool calls the turn left open when it ended: the cards these reports
   *  may settle, and the only ones. */
  openCalls: ReadonlySet<string>
}

// ── Per-connection state ──


export function liveRerenderChars(
  content: readonly LiveContentBlock[] | undefined
): number {
  if (!content || content.length === 0) return 0
  let chars = 0
  const lastIndex = content.length - 1
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (block.type === "text" || block.type === "thinking") {
      // Only the trailing run is charged per character — it is the one the
      // batch grows, and the only one whose memo the batch invalidates. (A
      // trailing thinking run is charged in full on the assumption it is
      // expanded while it streams; if it is not, this over-charges by one
      // block, which the ceiling bounds. Same for a trailing run that belongs
      // to a sub-agent: `parentToolUseId` is deliberately not read here, so a
      // delegated run is charged as main prose. It renders inside a capsule
      // that may be collapsed, so this errs toward the wider window — the
      // direction that costs latency, never correctness.)
      if (i === lastIndex) chars += block.text.length
      continue
    }
    chars += STREAM_FLUSH_BLOCK_CHARS
  }
  return chars
}

/**
 * How long streaming deltas coalesce before one `STREAM_BATCH` lands, given
 * what that batch will re-render (see `liveRerenderChars`).
 *
 * The cost is linear in that, and the window was a flat 16 ms — so the work a
 * turn cost grew with the SQUARE of its own output, while the rate it arrived
 * at stayed the same. Past a few tens of KB the renderer could no longer keep
 * up with the stream, which is #589: at ~300 tok/s the whole UI stops
 * responding, on hardware with plenty of headroom.
 *
 * Measured on a 300 tok/s stream, counting the characters re-rendered across
 * a turn: 30 s of output cost 32.5M before and 11.1M after; 120 s cost 518.8M
 * before and 59.9M after.
 *
 * Under 8 KB — nearly every reply — keeps the 16 ms window it has today. Past
 * that each further 8 KB buys one more frame, so the cost per second flattens
 * out instead of climbing with the answer.
 *
 * Nothing about WHAT gets delivered changes: the queue merges and dispatches
 * exactly as before, every chunk lands once and in order, and every event that
 * MUTATES the live message — a tool card, a permission prompt, the end of a
 * turn — flushes the queue first, so none of them waits on this window and
 * none of them can land out of wire order. (Events that touch nothing the
 * transcript renders, such as `permission_resolved` or `async_task`, do not
 * flush; that predates this window and is unchanged by it.)
 */
export function streamFlushDelayMs(liveRunChars: number): number {
  const frames = Math.max(
    1,
    Math.ceil(liveRunChars / STREAM_FLUSH_CHARS_PER_FRAME)
  )
  return Math.min(STREAM_FLUSH_MAX_MS, STREAM_FLUSH_FRAME_MS * frames)
}

// Per-agentType cache for selectors (modes / configOptions).
// Populated when real data arrives from the backend.
// Used as UI-layer fallback when the connection hasn't received real data yet.
const selectorsCache = new Map<
  string,
  {
    modes: SessionModeStateInfo | null
    configOptions: SessionConfigOptionInfo[] | null
  }
>()

export function getCachedSelectors(agentType: string) {
  return selectorsCache.get(agentType) ?? null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}


export function extractPermissionToolCallId(toolCall: unknown): string | null {
  const record = asRecord(toolCall)
  if (!record) return null
  const candidates = [
    record.call_id,
    record.callId,
    record.tool_call_id,
    record.toolCallId,
    record.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate
    }
  }
  return null
}

const MCP_QUESTION_TIMEOUT_RE = /MCP error\s+-32001\s*:\s*Request timed out/i

function isMcpQuestionTimeout(
  rawOutput: string | null,
  failed = false
): boolean {
  if (!rawOutput) return false
  const inspect = (value: unknown, isFailure: boolean): boolean => {
    if (typeof value === "string") {
      const wrapper = value.match(
        /^Wall time:[^\n]*\r?\nOutput:\r?\n([\s\S]*)$/
      )
      if (wrapper) return inspect(wrapper[1], isFailure)
      try {
        return inspect(JSON.parse(value), isFailure)
      } catch {
        // 成功答案可以引用错误原文；纯文本只认明确的错误前缀或失败状态。
        return (
          MCP_QUESTION_TIMEOUT_RE.test(value) &&
          (isFailure ||
            /^\s*(?:Error\b|McpError\b|MCP error\s+-32001\s*:)/i.test(value))
        )
      }
    }
    const record = asRecord(value)
    if (!record) return false
    // 先识别成功封装，不能把答案或选项中的错误原文当成工具失败。
    if (record.answers != null || typeof record.declined === "boolean") {
      return false
    }
    if (record.isError === false || record.is_error === false) return false
    const failedResult =
      isFailure || record.isError === true || record.is_error === true
    const error = record.error ?? record.Err ?? record.err
    if (error != null) return inspect(error, true)
    const nested =
      record.structuredContent ?? record.result ?? record.Ok ?? record.ok
    if (nested != null) return inspect(nested, failedResult)
    if (Array.isArray(record.content)) {
      return record.content.some((item) =>
        inspect(asRecord(item)?.text, failedResult)
      )
    }
    return failedResult
      ? MCP_QUESTION_TIMEOUT_RE.test(JSON.stringify(record))
      : inspect(record.message ?? record.content, false)
  }
  return inspect(rawOutput, failed)
}

export function extractQuestionText(
  rawInput: string | null,
  rawOutput: string | null = null
): string | null {
  if (!rawInput) return null
  if (
    isMcpQuestionTimeout(rawOutput) &&
    parseAskQuestionInput(rawInput).length
  ) {
    return null
  }
  try {
    const parsed = JSON.parse(rawInput)
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.question === "string"
    ) {
      return parsed.question
    }
  } catch {
    // 输入不是 JSON 时保留旧路径，不猜测问题内容。
  }
  return null
}

export function extractTimedOutQuestions(
  rawInput: string | null,
  rawOutput: string | null,
  failed = false
): PendingQuestionState["questions"] {
  if (!isMcpQuestionTimeout(rawOutput, failed)) return []
  return parseAskQuestionInput(rawInput).map((question, index) => ({
    // 恢复卡使用本地关联 ID，绝不冒充已取消的后端问题 ID。
    id: `recovered-${index}`,
    question: question.question,
    header: question.header,
    multi_select: question.multiSelect,
    options: question.options,
    is_secret: question.isSecret,
  }))
}

export function dropEchoedFailureText(
  content: LiveContentBlock[],
  echo: string,
  continued = false
): LiveContentBlock[] {
  const account = echo.trim()
  if (!account) return content
  let index = -1
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i]
    if (block.type === "text" && block.parentToolUseId === undefined) {
      index = i
      break
    }
  }
  if (index < 0) return content
  const block = content[index] as Extract<LiveContentBlock, { type: "text" }>
  const at = block.text.lastIndexOf(account)
  if (at < 0) return content
  const before = block.text.slice(0, at).trimEnd()
  const after = block.text.slice(at + account.length).trimStart()
  const joined = before && after ? `${before}\n\n${after}` : before || after
  const rest = joined && continued ? `${joined.trimEnd()}\n\n` : joined
  return rest
    ? content.map((b, i) => (i === index ? { ...block, text: rest } : b))
    : content.filter((_, i) => i !== index)
}

export type LiveMessageSink = (
  liveMessage: LiveMessage,
  isLive: boolean
) => void

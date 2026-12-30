/**
 * What a connection has running right now, beyond the turn itself — the list
 * behind the composer's "N running" chip (`LiveActivityBar`).
 *
 * Three kinds, each from the one source that can say it is still alive:
 *
 * - **Background tasks** — the AIR async-task table (`liveAsyncTasks`):
 *   Claude's background shells, workflows and monitors and the turns Claude
 *   starts on its own, codex's background terminals, Grok's workflows. The
 *   adapter reports their terminal edge, and can stop them. Plus the ones
 *   only the live transcript records (`transcriptBackgroundTasks`: its
 *   `background_task` items still open, which its driver closes), each
 *   listed once — a task the table has is the table's.
 * - **Sub-agents** — the agent's own. A FOREGROUND one is an Agent / collab
 *   call of the reply now streaming that has not settled: it blocks its turn,
 *   so it never outlives it. A BACKGROUND one returns at once and works on
 *   after its turn; only its producer's outstanding set
 *   (`BackgroundOutstandingTask`, kind `agent`) knows it is still out — its
 *   launch card can't (a transcript can't tell a live task from one whose CLI
 *   died). Background shells there are left out: the task table lists them,
 *   with a stop.
 * - **Delegations** — codeg's `delegate_to_agent` children. WHICH still run is
 *   the parent's `delegatedChildren` (the backend's word, recovered by a
 *   snapshot); the `DelegationProvider` binding only supplies who and what.
 *   A child with a finished binding is on its way out and is not listed; one
 *   with none (its call never got a card) is listed bare.
 *
 * Kept dependency-free of React for unit testing.
 */

import type {
  AdaptedContentPart,
  AdaptedToolCallPart,
} from "@/lib/adapters/ai-elements-adapter"
import { toolStepKind } from "@/lib/activity/describe-tool-call"
import { liveAsyncTasks } from "@/lib/async-tasks"
import { classifyCollabOp, parseCollabToolInput } from "@/lib/collab-tool"
import { isUnsettledToolCall } from "@/lib/tool-call-lifecycle"
import type { BackgroundTaskKind } from "@/lib/agent-contract"
import type {
  AgentType,
  AsyncTaskRecord,
  BackgroundOutstandingTask,
} from "@/lib/types"
import type { TimelineTurnView } from "@/stores/conversation-runtime/shape"

/** The parts of a `DelegationProvider` binding the list reads. */
export interface LiveRunDelegationBinding {
  parentToolUseId: string
  /** 本机子连接；远程委派没有本机子连接，为 `null`。 */
  childConnectionId: string | null
  agentType: AgentType | null
  status: "running" | "ok" | "err"
}

/** One of the agent's own sub-agents still running. */
export interface LiveSubAgentRun {
  /** Stable React key. */
  key: string
  /** Its launch card, when that is in the loaded thread. */
  part: AdaptedToolCallPart | null
  /** Outlives its turn (from the producer's outstanding set). */
  background: boolean
  /** The producer's description of it (background only), the fallback title
   *  when the launch card isn't loaded. */
  description: string | null
  /** When it started, Unix ms (background only). */
  startedAt: number | null
  /** Claude background sub-agent's agentId, set only on a Claude connection
   *  (see `LiveRunsInput.claudeConversationId`). */
  claudeAgentId?: string
}

/** One codeg delegation still running. */
export interface LiveDelegationRun<
  B extends LiveRunDelegationBinding = LiveRunDelegationBinding,
> {
  childConnectionId: string
  /** `null` when no card's binding names this child. */
  binding: B | null
}

export interface LiveRuns<
  B extends LiveRunDelegationBinding = LiveRunDelegationBinding,
> {
  tasks: AsyncTaskRecord[]
  backgroundCommands?: ReadonlyMap<
    string,
    { sessionId: string; toolCallId: string }
  >
  /** The Claude parent session id; present only on a Claude connection, where
   *  background sub-agents and workflows open the background viewer. */
  claudeConversationId?: string
  subagents: LiveSubAgentRun[]
  delegations: LiveDelegationRun<B>[]
  /** Rows in all three — what the chip says. */
  count: number
}

export interface LiveRunsInput<
  B extends LiveRunDelegationBinding = LiveRunDelegationBinding,
> {
  asyncTasks: readonly AsyncTaskRecord[]
  /** The background work the live transcript says still runs
   *  (`transcriptBackgroundTasks`); a task `asyncTasks` or `backgroundTasks`
   *  already has is left to them. */
  transcriptTasks?: readonly AsyncTaskRecord[]
  /** The streaming reply's unsettled sub-agent calls (`runningSubAgentCalls`);
   *  empty while no turn runs. */
  foregroundAgents: readonly AdaptedToolCallPart[]
  backgroundTasks: readonly BackgroundOutstandingTask[]
  nativeShellTasks?: boolean
  /** The Claude parent session id, or null/undefined off a Claude connection
   *  (or before it has one). */
  claudeConversationId?: string | null
  /** A background sub-agent's launch card, by its tool call id. */
  findLaunchCard: (toolCallId: string) => AdaptedToolCallPart | null
  delegatedChildren: readonly string[]
  /** This connection's delegation bindings, finished ones included. */
  delegationBindings: readonly B[]
}

/**
 * The producer's background tasks with their `tool_use_id` as the transcript
 * names the call. A connection reports the agent's own id for it, a launch
 * card goes by its item id; an open `background_task` item knows both.
 */
export function withTranscriptCalls(
  tasks: readonly BackgroundOutstandingTask[],
  transcriptTasks: readonly AsyncTaskRecord[]
): readonly BackgroundOutstandingTask[] {
  if (tasks.length === 0 || transcriptTasks.length === 0) return tasks
  const calls = new Map(
    transcriptTasks.map((task) => [task.task_id, task.tool_call_id])
  )
  return tasks.map((task) => {
    const call = calls.get(task.task_id)
    return call ? { ...task, tool_use_id: call } : task
  })
}

export function collectLiveRuns<B extends LiveRunDelegationBinding>(
  input: LiveRunsInput<B>
): LiveRuns<B> {
  const tasks = liveAsyncTasks(input.asyncTasks as AsyncTaskRecord[])
  const backgroundCommands = new Map<
    string,
    { sessionId: string; toolCallId: string }
  >()
  if (input.transcriptTasks && input.transcriptTasks.length > 0) {
    // Every record the connection has, settled ones too: a task it reports
    // done is done, whatever the transcript has not caught up with yet.
    const known = new Set<string>()
    const knownCalls = new Set<string>()
    for (const task of input.asyncTasks) {
      known.add(task.task_id)
      if (task.tool_call_id) knownCalls.add(task.tool_call_id)
    }
    for (const task of input.backgroundTasks) {
      known.add(task.task_id)
      if (task.tool_use_id) knownCalls.add(task.tool_use_id)
    }
    for (const task of input.transcriptTasks) {
      if (known.has(task.task_id)) continue
      if (task.tool_call_id && knownCalls.has(task.tool_call_id)) continue
      known.add(task.task_id)
      tasks.push(task)
    }
  }

  const subagents: LiveSubAgentRun[] = []
  const seenCalls = new Set<string>()
  for (const part of input.foregroundAgents) {
    if (seenCalls.has(part.toolCallId)) continue
    seenCalls.add(part.toolCallId)
    subagents.push({
      key: `call:${part.toolCallId}`,
      part,
      background: false,
      description: null,
      startedAt: null,
    })
  }
  for (const task of input.backgroundTasks) {
    if (task.kind === "shell") {
      // agy and GitHub Copilot own these commands themselves. Their ACP
      // servers have no AIR task row or AIR stop method. Other agents already
      // list their shells via AIR.
      if (
        input.nativeShellTasks &&
        !tasks.some((row) => row.task_id === task.task_id)
      ) {
        tasks.push({
          task_id: task.task_id,
          name: task.description || task.task_id,
          description: task.description || "",
          task_type: "shell",
          show_in_transcript: false,
          can_stop: false,
          state: "running",
          tool_call_id: task.tool_use_id,
        })
      }
      // Antigravity 的任务 ID 是「父会话 ID / 任务 ID」。
      if (input.nativeShellTasks) {
        const separator = task.task_id.indexOf("/")
        if (separator > 0) {
          backgroundCommands.set(task.task_id, {
            sessionId: task.task_id.slice(0, separator),
            toolCallId: task.tool_use_id || `agy-task:${task.task_id}`,
          })
        }
      }
      continue
    }
    const callId = task.tool_use_id ?? null
    // Already listed as the streaming reply's own call.
    if (callId && seenCalls.has(callId)) continue
    if (callId) seenCalls.add(callId)
    subagents.push({
      key: `bg:${task.task_id}`,
      part: callId ? input.findLaunchCard(callId) : null,
      background: true,
      description: task.description ?? null,
      startedAt: task.started_at_ms > 0 ? task.started_at_ms : null,
      ...(input.claudeConversationId ? { claudeAgentId: task.task_id } : {}),
    })
  }

  // A child can be bound more than once (a resume re-binds it); the running
  // binding is the one that speaks for it.
  const bindingByChild = new Map<string, B>()
  for (const binding of input.delegationBindings) {
    // 远程委派没有本机子连接，不在 `delegatedChildren` 里，也不参与本表。
    const child = binding.childConnectionId
    if (!child) continue
    const current = bindingByChild.get(child)
    if (!current || binding.status === "running") {
      bindingByChild.set(child, binding)
    }
  }
  const delegations: LiveDelegationRun<B>[] = []
  const seenChildren = new Set<string>()
  for (const child of input.delegatedChildren) {
    if (seenChildren.has(child)) continue
    seenChildren.add(child)
    const binding = bindingByChild.get(child) ?? null
    // Its completion is already in: it leaves with the backend's next word.
    if (binding && binding.status !== "running") continue
    delegations.push({ childConnectionId: child, binding })
  }

  return {
    tasks,
    ...(backgroundCommands.size ? { backgroundCommands } : {}),
    ...(input.claudeConversationId
      ? { claudeConversationId: input.claudeConversationId }
      : {}),
    subagents,
    delegations,
    count: tasks.length + subagents.length + delegations.length,
  }
}

/** The task type a transcript's background task kind reads as. */
const TASK_TYPE_OF_KIND: Readonly<Record<BackgroundTaskKind, string>> = {
  shell: "shell",
  monitor: "monitor",
  workflow: "workflow",
  agent: "agent",
  turn: "turn",
  other: "task",
}

const transcriptTasksByView = new WeakMap<TimelineTurnView, AsyncTaskRecord[]>()

/** A turn's open `background_task` items, as task rows. */
function viewBackgroundTasks(view: TimelineTurnView): AsyncTaskRecord[] {
  const cached = transcriptTasksByView.get(view)
  if (cached) return cached
  const tasks: AsyncTaskRecord[] = []
  for (const item of view.items) {
    if (item.type !== "background_task") continue
    if (item.status !== "pending" && item.status !== "in_progress") continue
    tasks.push({
      task_id: item.task_id,
      name: item.name || item.description || item.task_id,
      task_type: TASK_TYPE_OF_KIND[item.kind] ?? "task",
      description: item.description ?? "",
      show_in_transcript: false,
      can_stop: item.can_stop === true,
      state: "running",
      summary: item.summary ?? null,
      last_tool_name: item.last_tool ?? null,
      output_file_path: item.output_path ?? null,
      tool_call_id: item.tool_call ?? null,
      phase: item.phase ?? null,
      current_agent: item.current_agent ?? null,
    })
  }
  transcriptTasksByView.set(view, tasks)
  return tasks
}

/**
 * The background work a live transcript records as still running: its
 * `background_task` items not yet closed, which its driver closes as they
 * end — work no task table lists (a Codex background terminal, a monitor
 * started outside one) included. Only for a transcript that follows a live
 * connection: a history's open item says nothing about now. Each turn's rows
 * are kept while its view is the same object.
 */
export function transcriptBackgroundTasks(
  views: readonly TimelineTurnView[]
): AsyncTaskRecord[] {
  const out: AsyncTaskRecord[] = []
  for (const view of views) {
    const tasks = viewBackgroundTasks(view)
    if (tasks.length > 0) out.push(...tasks)
  }
  return out
}

/** Whether a tool call starts one of the agent's own sub-agents. */
function isSubAgentCall(part: AdaptedToolCallPart): boolean {
  const kind = toolStepKind(part)
  return kind === "agent" || kind === "collab-agent"
}

/**
 * The sub-agent calls in a reply's parts that have not settled — the reply's
 * foreground sub-agents still at work. Recurses into goal runs, as the
 * timeline draws them.
 */
export function runningSubAgentCalls(
  parts: readonly AdaptedContentPart[]
): AdaptedToolCallPart[] {
  const out: AdaptedToolCallPart[] = []
  collectRunningSubAgentCalls(parts, out)
  return out
}

function collectRunningSubAgentCalls(
  parts: readonly AdaptedContentPart[],
  out: AdaptedToolCallPart[]
): void {
  for (const part of parts) {
    if (part.type === "tool-call") {
      if (part.toolCallId && isUnsettledToolCall(part) && isSubAgentCall(part))
        out.push(part)
    } else if (part.type === "goal-run") {
      collectRunningSubAgentCalls(part.items, out)
    }
  }
}

// Per parts array: a historical group keeps its parts' identity across
// streaming batches, so a lookup re-scans only the reply that changed.
const subAgentCallsByParts = new WeakMap<
  readonly AdaptedContentPart[],
  ReadonlyMap<string, AdaptedToolCallPart>
>()

/** A reply's sub-agent calls by tool call id, settled or not. */
export function subAgentCallsById(
  parts: readonly AdaptedContentPart[]
): ReadonlyMap<string, AdaptedToolCallPart> {
  let index = subAgentCallsByParts.get(parts)
  if (!index) {
    const map = new Map<string, AdaptedToolCallPart>()
    indexSubAgentCalls(parts, map)
    index = map
    subAgentCallsByParts.set(parts, index)
  }
  return index
}

function indexSubAgentCalls(
  parts: readonly AdaptedContentPart[],
  out: Map<string, AdaptedToolCallPart>
): void {
  for (const part of parts) {
    if (part.type === "tool-call") {
      if (part.toolCallId && isSubAgentCall(part))
        out.set(part.toolCallId, part)
    } else if (part.type === "goal-run") {
      indexSubAgentCalls(part.items, out)
    }
  }
}

/**
 * 判断一次工具调用是否为智能体自带子智能体的“发起”调用。
 * Codex collab 操作中只有 `spawn` 是新发起的子智能体，`wait`/`close`/`resume`/
 * `list` 只是对已有子智能体的操作，不计入发起列表。
 */
function isNativeSubAgentLaunch(part: AdaptedToolCallPart): boolean {
  const kind = toolStepKind(part)
  if (kind === "agent") return true
  if (kind === "collab-agent") {
    const info = parseCollabToolInput(part.input)
    return classifyCollabOp(info?.op ?? null) === "spawn"
  }
  return false
}

/**
 * 收集一条回复中智能体自带子智能体的发起调用（Claude Code Agent/Task、
 * OpenCode/Pi subagent、Codex spawn_agent、Antigravity invoke_subagent、
 * Grok spawn_subagent 等）。递归进入 goal-run 并按 `toolCallId` 去重。
 */
export function collectNativeSubAgentCalls(
  parts: readonly AdaptedContentPart[]
): AdaptedToolCallPart[] {
  const out: AdaptedToolCallPart[] = []
  const seen = new Set<string>()
  collectNativeSubAgentCallsInto(parts, out, seen)
  return out
}

function collectNativeSubAgentCallsInto(
  parts: readonly AdaptedContentPart[],
  out: AdaptedToolCallPart[],
  seen: Set<string>
): void {
  for (const part of parts) {
    if (part.type === "tool-call") {
      if (!part.toolCallId || seen.has(part.toolCallId)) continue
      if (isNativeSubAgentLaunch(part)) {
        seen.add(part.toolCallId)
        out.push(part)
      }
    } else if (part.type === "goal-run") {
      collectNativeSubAgentCallsInto(part.items, out, seen)
    }
  }
}

/**
 * What a connection has running right now, beyond the turn itself — the list
 * behind the composer's "N running" chip (`LiveActivityBar`).
 *
 * Three kinds, each from the one source that can say it is still alive:
 *
 * - **Background tasks** — the AIR async-task table (`liveAsyncTasks`):
 *   Claude's background shells, workflows and monitors and the turns Claude
 *   starts on its own, codex's background terminals, Grok's workflows. The
 *   adapter reports their terminal edge, and can stop them.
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
  TeamAttempt,
  TeamMember,
  TeamRun,
  TeamWork,
} from "@/lib/agent-team-types"
import type {
  AdaptedContentPart,
  AdaptedToolCallPart,
} from "@/lib/adapters/ai-elements-adapter"
import { toolStepKind } from "@/lib/activity/describe-tool-call"
import { liveAsyncTasks } from "@/lib/async-tasks"
import { classifyCollabOp, parseCollabToolInput } from "@/lib/collab-tool"
import { isUnsettledToolCall } from "@/lib/tool-call-lifecycle"
import type {
  AgentType,
  AsyncTaskRecord,
  BackgroundOutstandingTask,
} from "@/lib/types"

/** The parts of a `DelegationProvider` binding the list reads. */
export interface LiveRunDelegationBinding {
  /** 团队派工在此写入 attemptId，普通委派是工具调用 id。 */
  parentToolUseId: string
  /** 本机子连接；远程委派没有本机子连接，为 `null`。 */
  childConnectionId: string | null
  /** Broker 派工编号，与团队执行记录的 delegationId 对账。 */
  taskId?: string | null
  /** 本机子会话编号，与团队执行记录的 childConversationId 对账。 */
  childConversationId?: number | null
  agentType: AgentType | null
  status: "running" | "ok" | "err"
}

/** 一条真实团队执行投影出的入口行；不带伪造的工具调用。 */
export interface TeamAttemptRun {
  runId: string
  attempt: TeamAttempt
  member: TeamMember
  work: TeamWork | null
  taskStatus: TeamRun["tasks"][string] | null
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
  /** 与团队行去重前的活动子连接，用于订阅待处理请求。 */
  allDelegations?: readonly LiveDelegationRun<B>[]
  /** 真实团队执行；旧接口未提供时视为空。 */
  team?: readonly TeamAttemptRun[]
  /** Rows in all kinds — what the chip says. */
  count: number
}

export interface LiveRunsInput<
  B extends LiveRunDelegationBinding = LiveRunDelegationBinding,
> {
  asyncTasks: readonly AsyncTaskRecord[]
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
  /** 由会话的 useAgentTeam 快照投影出的执行，而不是从工具调用猜出来的。 */
  team?: readonly TeamAttemptRun[]
}

/**
 * 团队派工没有普通工具卡片时，后端仍会为每个子连接发出
 * `DelegationChildRunning`，所以父连接的子连接和团队快照会同时出现。
 */
function matchedActiveTeamRun(
  attempts: readonly TeamAttemptRun[],
  binding: LiveRunDelegationBinding | null
): TeamAttemptRun | null {
  if (!binding) return null
  const hints: TeamAttemptHints = {
    attemptId: binding.parentToolUseId || null,
    delegationId: binding.taskId ?? null,
    childConversationId: binding.childConversationId ?? null,
  }
  return (
    attempts.find((item) => matchesTeamAttemptHints(item.attempt, hints)) ??
    null
  )
}

export function collectLiveRuns<B extends LiveRunDelegationBinding>(
  input: LiveRunsInput<B>
): LiveRuns<B> {
  const tasks = liveAsyncTasks(input.asyncTasks as AsyncTaskRecord[])
  const backgroundCommands = new Map<
    string,
    { sessionId: string; toolCallId: string }
  >()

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
      // agy owns these commands itself. Its ACP server has no AIR task row
      // or AIR stop method. Other agents already list their shells via AIR.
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

  const team = (input.team ?? []).filter((item) => isTeamAttemptActive(item))
  const seenTeam = new Set<string>()
  const uniqueTeam = team.filter((item) => {
    const key = `${item.runId}:${item.attempt.id}`
    if (!item.attempt.id || seenTeam.has(key)) return false
    seenTeam.add(key)
    return true
  })

  // 同一执行只呈现团队行：委派行带的是绑定的真实标识，不用成员名字猜测。
  const visibleDelegations = delegations.filter(
    (run) => !matchedActiveTeamRun(uniqueTeam, run.binding)
  )

  return {
    tasks,
    ...(backgroundCommands.size ? { backgroundCommands } : {}),
    ...(input.claudeConversationId
      ? { claudeConversationId: input.claudeConversationId }
      : {}),
    subagents,
    delegations: visibleDelegations,
    ...(uniqueTeam.length
      ? { team: uniqueTeam, allDelegations: delegations }
      : {}),
    count:
      tasks.length +
      subagents.length +
      visibleDelegations.length +
      uniqueTeam.length,
  }
}

const EMPTY_TEAM_ATTEMPTS: readonly TeamAttemptRun[] = []

/** 从真实团队快照投影入口行：一个执行一条，成员不存在则不产生入口。 */
export function collectTeamAttempts(
  run: TeamRun | undefined
): readonly TeamAttemptRun[] {
  if (!run) return EMPTY_TEAM_ATTEMPTS
  const members = new Map(
    (run.plan?.members ?? []).map((member) => [member.id, member])
  )
  const works = new Map((run.plan?.tasks ?? []).map((work) => [work.id, work]))
  const seen = new Set<string>()
  const out: TeamAttemptRun[] = []
  for (const attempt of run.attempts ?? []) {
    if (!attempt.id || seen.has(attempt.id)) continue
    const member = members.get(attempt.memberId)
    if (!member) continue
    seen.add(attempt.id)
    out.push({
      runId: run.id,
      attempt,
      member,
      work: works.get(attempt.taskId) ?? null,
      taskStatus: run.tasks?.[attempt.taskId] ?? null,
    })
  }
  return out
}

/** 仍占用执行资源的尝试才进“运行中”；已完成的待验收任务不占执行名额。 */
export function isTeamAttemptActive(item: TeamAttemptRun): boolean {
  return (
    item.attempt.status === "starting" ||
    item.attempt.status === "running" ||
    // 失联执行尚未确认停机，按仍占用资源处理。
    item.attempt.status === "uncertain"
  )
}

export type TeamAttemptViewStatus =
  | "starting"
  | "running"
  | "waiting"
  | "ok"
  | "err"

export function teamAttemptStatus(item: TeamAttemptRun): TeamAttemptViewStatus {
  if (item.taskStatus === "held" || item.taskStatus === "blocked") {
    return "waiting"
  }
  switch (item.attempt.status) {
    case "starting":
      return "starting"
    case "running":
    case "uncertain":
      return "running"
    case "completed":
      return "ok"
    case "failed":
    case "canceled":
      return "err"
    default:
      return "waiting"
  }
}

/** 只有任务处于 review 且最后一次执行成功，旧证据才算当前可验收证据。 */
export function teamAcceptAttempt(
  run: TeamRun,
  taskId: string,
  taskStatus: TeamRun["tasks"][string] | undefined
): TeamAttempt | null {
  if (taskStatus !== "review") return null
  const attempts = (run.attempts ?? []).filter(
    (attempt) => attempt.taskId === taskId
  )
  const latest = attempts[attempts.length - 1]
  return latest?.status === "completed" ? latest : null
}

/** 一次团队执行对应的成员和任务，供各入口解析到同一个成员抽屉。 */
export interface TeamAttemptMatch {
  attempt: TeamAttempt
  member: TeamMember
  work: TeamWork | null
}

/**
 * 委派入口能拿到的三种真实标识。后端把 `attemptId` 写进子会话的
 * `parentToolUseId`，`delegationId` 是 broker 的任务编号，两者不能互换。
 * 同时给出多个标识时，必须命中同一条执行，避免串用其他执行或委派。
 */
export interface TeamAttemptHints {
  attemptId?: string | null
  delegationId?: string | null
  childConversationId?: number | null
}

/** 绑定可能先于快照到达。只有执行编号命中时，才允许快照暂缺其他编号。 */
function matchesTeamAttemptHints(
  attempt: TeamAttempt,
  hints: TeamAttemptHints
): boolean {
  const { attemptId, delegationId, childConversationId } = hints
  if (attemptId) {
    if (attempt.id !== attemptId) return false
  } else if (!delegationId && childConversationId == null) {
    return false
  }
  return (
    (!delegationId ||
      attempt.delegationId === delegationId ||
      (!!attemptId && attempt.delegationId == null)) &&
    (childConversationId == null ||
      attempt.childConversationId === childConversationId ||
      (!!attemptId && attempt.childConversationId == null))
  )
}

/**
 * 按真实执行记录把委派卡片解析为团队成员。名字不是路由键：只有执行中保存的
 * 真实 ID 命中时才认作团队入口，否则保留原来的普通查看器。
 */
export function findTeamAttempt(
  run: TeamRun | undefined,
  hints: TeamAttemptHints
): TeamAttemptMatch | null {
  if (!run) return null
  const attempt = run.attempts.find((item) =>
    matchesTeamAttemptHints(item, hints)
  )
  if (!attempt) return null
  const member = run.plan?.members.find((item) => item.id === attempt.memberId)
  if (!member) return null
  const work =
    run.plan?.tasks.find((item) => item.id === attempt.taskId) ?? null
  return { attempt, member, work }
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

"use client"

/**
 * Inline-start overlay listing the sub-agents delegated in the LAST agent reply.
 *
 * Mirrors `AgentPlanOverlay` (the "计划任务" panel): collapses to a bullet chip,
 * expands to a card, remembers collapse state per `overlayKey`, and renders
 * nothing when there's nothing to show. Positioning (absolute inline-start/top) is
 * owned by the shared overlay-stack container in `MessageListView`, which
 * places this panel BELOW the plan panel when both are present.
 *
 * The overlay is for transcripts with no side panel (a canvas card, the
 * read-only sub-agent and task drawers); the conversation page lists the same
 * rows in the Session Details side panel instead.
 *
 * Each row (`SubAgentRow`, shared with that panel) resolves its agent type /
 * task / status / child ids from the same `useDelegationCardModel` the
 * timeline's delegation row uses, so the overlay and the transcript never
 * disagree. Clicking a row opens the child's full conversation via
 * `SubAgentSessionDialog` ("查看会话").
 */

import { memo, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { BotIcon, ChevronDownIcon } from "lucide-react"

import { CollapsedOverlayChip } from "@/components/chat/collapsed-overlay-chip"
import {
  openTeamViewerAttempt,
  tryOpenTeamViewerFromDelegation,
} from "@/components/agent-team/viewer-store"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DelegationIdentityAvatar,
  DelegationIdentityName,
} from "@/components/message/delegation-identity"
import { StatusBadge } from "@/components/message/delegation-status-badge"
import { SubAgentSessionDialog } from "@/components/message/sub-agent-session-dialog"
import { useSessionViewerHost } from "@/components/message/session-viewer-host"
import { useAgentCallModel } from "@/components/message/use-agent-call-model"
import {
  useDelegationCardModel,
  type DelegationCardSource,
} from "@/hooks/use-delegation-card-model"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { toolStepKind } from "@/lib/activity/describe-tool-call"
import { previewLine } from "@/lib/activity/format"
import {
  classifyCollabStatus,
  isCodexThreadId,
  isErrorCollabStatusKind,
  parseCollabToolInput,
  shortAgentId,
} from "@/lib/collab-tool"
import { teamAttemptStatus, type TeamAttemptRun } from "@/lib/live-runs"

const EMPTY_NATIVE_SUB_AGENTS: readonly AdaptedToolCallPart[] = []
const EMPTY_TEAM_ATTEMPTS: readonly TeamAttemptRun[] = []

interface SubAgentOverlayProps {
  /** The `delegate_to_agent` tool calls in the last assistant reply. */
  delegations: DelegationCardSource[]
  /** 由真实团队快照投影出的执行入口，已按执行编号去重。 */
  teamAttempts?: readonly TeamAttemptRun[]
  /** 最后一条助手回复中智能体自带子智能体的发起调用。 */
  nativeSubAgents?: readonly AdaptedToolCallPart[]
  /** Stable key for the current "last assistant reply": collapse/expand state
   *  is remembered per key (and the parent also remounts via `key` on change,
   *  resetting state across conversations/messages). */
  overlayKey?: string | null
  /** Collapsed by default, matching the plan overlay. */
  defaultExpanded?: boolean
}

export const SubAgentOverlay = memo(function SubAgentOverlay({
  delegations,
  teamAttempts = EMPTY_TEAM_ATTEMPTS,
  nativeSubAgents = EMPTY_NATIVE_SUB_AGENTS,
  overlayKey,
  defaultExpanded = false,
}: SubAgentOverlayProps) {
  const t = useTranslations("Folder.chat.subAgentOverlay")
  const stateKey = overlayKey ?? "__subagents__default__"
  const [collapsedByKey, setCollapsedByKey] = useState<Record<string, boolean>>(
    {}
  )

  const dedupedNative = useMemo(() => {
    if (nativeSubAgents.length === 0) return EMPTY_NATIVE_SUB_AGENTS
    const delegatedIds = new Set(delegations.map((d) => d.parentToolUseId))
    const seen = new Set<string>()
    const out: AdaptedToolCallPart[] = []
    for (const part of nativeSubAgents) {
      if (!part.toolCallId) continue
      if (delegatedIds.has(part.toolCallId) || seen.has(part.toolCallId)) {
        continue
      }
      seen.add(part.toolCallId)
      out.push(part)
    }
    return out
  }, [delegations, nativeSubAgents])

  const dedupedTeam = useMemo(() => {
    if (teamAttempts.length === 0) return EMPTY_TEAM_ATTEMPTS
    const seen = new Set<string>()
    const out: TeamAttemptRun[] = []
    for (const item of teamAttempts) {
      const key = `${item.runId}:${item.attempt.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out.length > 0 ? out : EMPTY_TEAM_ATTEMPTS
  }, [teamAttempts])

  const count = delegations.length + dedupedTeam.length + dedupedNative.length
  if (count === 0) {
    return null
  }

  const userCollapsed = collapsedByKey[stateKey]
  const isExpanded =
    userCollapsed !== undefined ? !userCollapsed : defaultExpanded

  if (!isExpanded) {
    return (
      <CollapsedOverlayChip
        icon={<BotIcon className="size-3" />}
        summary={t("collapsedSummary", { count })}
        onClick={() =>
          setCollapsedByKey((prev) => ({ ...prev, [stateKey]: false }))
        }
      />
    )
  }

  return (
    <div className="pointer-events-none flex max-w-[min(22rem,calc(100%-2rem))]">
      <div className="pointer-events-auto w-72 max-w-full rounded-xl border bg-card/60 hover:bg-card/95 shadow-lg backdrop-blur transition-colors supports-[backdrop-filter]:bg-card/50 supports-[backdrop-filter]:hover:bg-card/85">
        <div className="flex items-center justify-between border-b px-3 py-2">
          <div className="flex items-center gap-2 min-w-0">
            <BotIcon className="h-4 w-4 text-muted-foreground" />
            <span className="text-sm font-medium truncate">{t("title")}</span>
            <Badge variant="secondary" className="h-5">
              {count}
            </Badge>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("collapseAria")}
            onClick={() =>
              setCollapsedByKey((prev) => ({ ...prev, [stateKey]: true }))
            }
          >
            <ChevronDownIcon className="h-4 w-4" />
          </Button>
        </div>

        <div className="max-h-96 overflow-y-auto p-2 space-y-1.5">
          {delegations.map((source) => (
            <SubAgentRow key={source.parentToolUseId} source={source} />
          ))}
          {dedupedTeam.map((item) => (
            <TeamAttemptRow
              key={`${item.runId}:${item.attempt.id}`}
              item={item}
            />
          ))}
          {dedupedNative.map((part) => (
            <NativeSubAgentRow key={part.toolCallId} part={part} />
          ))}
        </div>
      </div>
    </div>
  )
})

/** 真实团队执行行：名称、任务与状态都来自快照，点击固定原 run/attempt。 */
export function TeamAttemptRow({ item }: { item: TeamAttemptRun }) {
  const t = useTranslations("Folder.chat.delegation")
  const viewerHost = useSessionViewerHost()
  const conversationId = viewerHost?.parentConversationId ?? null
  const description = item.work?.title ?? null
  const rowBody = (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex items-center gap-1.5">
        <BotIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-xs font-semibold text-foreground">
          {item.member.name}
        </span>
        <span
          className="shrink-0 font-mono text-2xs text-muted-foreground"
          title={item.attempt.id}
        >
          #{item.attempt.id.slice(0, 8)}
        </span>
        <StatusBadge status={teamAttemptStatus(item)} />
      </div>
      {description ? (
        <div className="truncate text-2xs text-muted-foreground">
          {description}
        </div>
      ) : null}
    </div>
  )
  const open =
    conversationId != null && viewerHost
      ? () => {
          openTeamViewerAttempt(conversationId, item)
        }
      : null
  const shared = {
    "data-testid": "team-sub-agent-row",
    "data-run-id": item.runId,
    "data-attempt-id": item.attempt.id,
  }
  return open ? (
    <button
      {...shared}
      type="button"
      aria-label={`${item.member.name} · ${t("openDetail")}`}
      title={t("openDetail")}
      onClick={open}
      className="flex w-full items-center gap-2 rounded-lg border bg-transparent px-2 py-1.5 text-left transition-colors hover:bg-muted/60"
    >
      {rowBody}
    </button>
  ) : (
    <div
      {...shared}
      className="flex w-full items-center gap-2 rounded-lg border bg-transparent px-2 py-1.5"
    >
      {rowBody}
    </div>
  )
}

/** 消息流中的团队活动块：同一批执行行，不伪造工具调用卡片。 */
export function TeamAttemptTimelineRows({
  attempts,
}: {
  attempts: readonly TeamAttemptRun[]
}) {
  const t = useTranslations("Folder.chat.subAgentOverlay")
  return (
    <div className="mx-1 space-y-1.5 rounded-xl border bg-card/60 p-2">
      <div className="flex items-center gap-2 px-1 pb-0.5">
        <BotIcon className="h-4 w-4 text-muted-foreground" />
        <span className="min-w-0 truncate text-sm font-medium">
          {t("title")}
        </span>
        <Badge variant="secondary" className="h-5">
          {attempts.length}
        </Badge>
      </div>
      {attempts.map((item) => (
        <TeamAttemptRow key={`${item.runId}:${item.attempt.id}`} item={item} />
      ))}
    </div>
  )
}

/** One sub-agent: who runs it, its task id and status, and its task. Opens the
 *  child's conversation when it has one. */
export const SubAgentRow = memo(function SubAgentRow({
  source,
}: {
  source: DelegationCardSource
}) {
  const t = useTranslations("Folder.chat.delegation")
  // Same host as the inline card — so the two entry points share one viewer,
  // and neither depends on its own row surviving. The Session Details side
  // panel brings a host of its own. `null` = rendered outside any host; keep
  // the local drawer then.
  const viewerHost = useSessionViewerHost()
  const conversationId = viewerHost?.parentConversationId ?? null
  const [dialogOpen, setDialogOpen] = useState(false)
  const {
    identity,
    task,
    taskId,
    status,
    errorCode,
    childConversationId,
    childConnectionId,
  } = useDelegationCardModel(source)

  // Unlike the delegation row (which falls back to a plain tool row when
  // nothing resolves), the overlay always renders one row
  // per real delegation so the collapsed count never disagrees with the list,
  // and meta/output-only states (e.g. after a refresh) still surface. Rows
  // degrade gracefully: unknown agent → neutral dot + "Sub-agent" label,
  // missing child id → non-clickable.
  const clickable = childConversationId != null

  const rowBody = (
    <div className="min-w-0 flex-1 space-y-1">
      {/* Name line: small icon inline with the name, then task id + status. */}
      <div className="flex items-center gap-1.5">
        <DelegationIdentityAvatar identity={identity} size="overlay" />
        <DelegationIdentityName
          identity={identity}
          className="min-w-0 truncate text-xs font-semibold text-foreground"
        />
        {taskId && (
          <span
            className="shrink-0 font-mono text-2xs text-muted-foreground"
            title={taskId}
          >
            #{taskId.slice(0, 8)}
          </span>
        )}
        <StatusBadge status={status} errorCode={errorCode} />
      </div>
      {task && (
        <div className="truncate text-2xs text-muted-foreground">{task}</div>
      )}
    </div>
  )

  return (
    <>
      {clickable ? (
        <button
          type="button"
          data-testid="sub-agent-row"
          onClick={() =>
            viewerHost
              ? (() => {
                  if (
                    conversationId != null &&
                    tryOpenTeamViewerFromDelegation(conversationId, {
                      // 团队派工的 parentToolUseId 是执行编号，不是委派编号。
                      attemptId: source.parentToolUseId,
                      delegationId: taskId,
                      childConversationId,
                    })
                  ) {
                    return
                  }
                  viewerHost.open({ kind: "delegation", source })
                })()
              : setDialogOpen(true)
          }
          className="flex w-full items-center gap-2 rounded-lg border bg-transparent px-2 py-1.5 text-left transition-colors hover:bg-muted/60"
          // No aria-label: let the row content (agent name + task) name the
          // button so screen readers can tell rows apart. `title` stays for the
          // pointer tooltip.
          title={t("openDetail")}
        >
          {rowBody}
        </button>
      ) : (
        <div
          data-testid="sub-agent-row"
          className="flex w-full items-center gap-2 rounded-lg border bg-transparent px-2 py-1.5"
        >
          {rowBody}
        </div>
      )}
      {viewerHost == null && childConversationId != null && (
        <SubAgentSessionDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          childConversationId={childConversationId}
          childConnectionId={childConnectionId}
          identity={identity}
          kickoffTask={task}
        />
      )}
    </>
  )
})

interface NativeSubAgentRowShellProps {
  name: string
  badge?: string | null
  badgeTitle?: string | null
  description?: string | null
  status: "running" | "ok" | "err"
  onClick?: (() => void) | null
}

function NativeSubAgentRowShell({
  name,
  badge,
  badgeTitle,
  description,
  status,
  onClick,
}: NativeSubAgentRowShellProps) {
  const t = useTranslations("Folder.chat.delegation")
  const rowBody = (
    <div className="min-w-0 flex-1 space-y-1">
      <div className="flex items-center gap-1.5">
        <BotIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate text-xs font-semibold text-foreground">
          {name}
        </span>
        {badge && (
          <span
            className="shrink-0 font-mono text-2xs text-muted-foreground"
            title={badgeTitle ?? undefined}
          >
            {badge}
          </span>
        )}
        <StatusBadge status={status} />
      </div>
      {description && (
        <div className="truncate text-2xs text-muted-foreground">
          {description}
        </div>
      )}
    </div>
  )

  if (onClick) {
    return (
      <button
        type="button"
        data-testid="native-sub-agent-row"
        onClick={onClick}
        className="flex w-full items-center gap-2 rounded-lg border bg-transparent px-2 py-1.5 text-left transition-colors hover:bg-muted/60"
        title={t("openDetail")}
      >
        {rowBody}
      </button>
    )
  }

  return (
    <div
      data-testid="native-sub-agent-row"
      className="flex w-full items-center gap-2 rounded-lg border bg-transparent px-2 py-1.5"
    >
      {rowBody}
    </div>
  )
}

function AgentNativeSubAgentRow({ part }: { part: AdaptedToolCallPart }) {
  const m = useAgentCallModel(part)
  const conversationId = m.viewerHost?.parentConversationId ?? null
  const live = m.isRunning || m.isLiveBackgroundLaunch || m.outcomeBackground
  const failed = m.isError || m.backgroundFailed || m.outcomeError != null
  const status = live ? "running" : failed ? "err" : "ok"

  const name = m.subagentType ?? m.title
  const summary = m.description && m.description !== name ? m.description : null
  const badge = m.agentId ? `#${shortAgentId(m.agentId)}` : null

  const handleClick = m.openChildSession
    ? m.openChildSession
    : m.viewerHost
      ? () => {
          if (
            conversationId != null &&
            tryOpenTeamViewerFromDelegation(conversationId, {
              delegationId: part.toolCallId,
            })
          ) {
            return
          }
          m.viewerHost!.open({
            kind: "agentCall",
            toolCallId: part.toolCallId,
            part,
          })
        }
      : null

  return (
    <NativeSubAgentRowShell
      name={name}
      badge={badge}
      badgeTitle={m.agentId}
      description={summary}
      status={status}
      onClick={handleClick}
    />
  )
}

function CollabNativeSubAgentRow({ part }: { part: AdaptedToolCallPart }) {
  const tCollab = useTranslations("Folder.chat.collabAgent")
  const viewerHost = useSessionViewerHost()
  const conversationId = viewerHost?.parentConversationId ?? null
  const info = useMemo(() => parseCollabToolInput(part.input), [part.input])
  const agents = useMemo(() => info?.agents ?? [], [info])

  const childId =
    agents.length === 1 && isCodexThreadId(agents[0]!.threadId)
      ? agents[0]!.threadId
      : null
  const isRunning =
    part.state === "input-streaming" || part.state === "input-available"
  const errorText = part.errorText?.trim() || null
  const isError =
    part.state === "output-error" ||
    !!errorText ||
    agents.some((a) =>
      isErrorCollabStatusKind(classifyCollabStatus(a.status))
    ) ||
    isErrorCollabStatusKind(classifyCollabStatus(info?.status ?? null))
  const status = isRunning ? "running" : isError ? "err" : "ok"

  const badge = childId ? `#${shortAgentId(childId)}` : null
  const promptLine = info?.prompt?.trim().replace(/\s+/g, " ") || null
  const firstMessage = agents.find((a) => a.message?.trim())?.message
  const summary = promptLine ?? previewLine(firstMessage, 240)

  const handleClick =
    childId && viewerHost
      ? () => {
          if (
            conversationId != null &&
            tryOpenTeamViewerFromDelegation(conversationId, {
              delegationId: part.toolCallId,
            })
          ) {
            return
          }
          viewerHost.open({
            kind: "agentSession",
            sessionId: childId,
            agentType: "codex",
            subagentType: null,
            description: null,
            live: isRunning,
          })
        }
      : viewerHost
        ? () => {
            if (
              conversationId != null &&
              tryOpenTeamViewerFromDelegation(conversationId, {
                delegationId: part.toolCallId,
              })
            ) {
              return
            }
            viewerHost.open({
              kind: "agentCall",
              toolCallId: part.toolCallId,
              part,
            })
          }
        : null

  return (
    <NativeSubAgentRowShell
      name={tCollab("opSpawn")}
      badge={badge}
      badgeTitle={childId}
      description={summary}
      status={status}
      onClick={handleClick}
    />
  )
}

/** 浮层中的智能体自带子智能体行：展示名称、简述与状态，点击打开会话或过程抽屉。 */
export const NativeSubAgentRow = memo(function NativeSubAgentRow({
  part,
}: {
  part: AdaptedToolCallPart
}) {
  if (toolStepKind(part) === "collab-agent") {
    return <CollabNativeSubAgentRow part={part} />
  }
  return <AgentNativeSubAgentRow part={part} />
})

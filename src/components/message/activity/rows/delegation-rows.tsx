"use client"

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ActivityIcon,
  ArrowUpRightIcon,
  BanIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react"

import {
  DelegationIdentityGlyph,
  DelegationIdentityName,
} from "@/components/message/delegation-identity"
import {
  DelegationStatusWord,
  delegationStepStatus,
} from "@/components/message/delegation-status-badge"
import { DelegationStatusRow } from "@/components/message/delegation-status-row"
import { CloseDelegationButton } from "@/components/message/close-delegation-button"
import { useSessionViewerHost } from "@/components/message/session-viewer-host-context"
import { SubAgentSessionDialog } from "@/components/message/sub-agent-session-dialog"
import {
  useDelegationCardModel,
  type DelegationCardModel,
  type DelegationCardSource,
} from "@/hooks/use-delegation-card-model"
import { useTruncation } from "@/hooks/use-truncation"
import {
  useRemoteConnectionAvailability,
  type RemoteAvailability,
} from "@/hooks/use-remote-connection-availability"
import { previewLine } from "@/lib/activity/format"
import type { ActivityStep, StepStatus } from "@/lib/activity/types"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { parseCodegMcpToolCall } from "@/lib/codeg-mcp-tool"
import {
  delegateCallTaskId,
  isRefusedResume,
  REMOTE_CANCEL_UNCONFIRMED_CODE,
} from "@/lib/delegation-card"
import {
  buildDelegationTaskRows,
  deriveBadge,
  parseStatusReport,
  parseTaskId,
  type DelegationTaskRow,
} from "@/lib/delegation-status"
import { cn } from "@/lib/utils"
import { toErrorMessage } from "@/lib/app-error"
import { isLocalDesktop } from "@/lib/platform"
import {
  openRemoteWorkspace,
  resyncRemoteDelegation,
} from "@/lib/remote-workspace"
import type { RemoteDelegationView } from "@/hooks/use-delegation-card-model"
import { ShimmerText } from "@/components/ui/shimmer-text"
import { useActivityRender } from "../activity-context"
import { ActivityMembers, ActivityRow, useGroupPlace } from "../activity-row"
import { DetailBox } from "../detail-box"
import { useDisclosure } from "../disclosure-store"
import { ProgressLine } from "../progress-line"
import { RailDot, RailIcon } from "../rail-icon"
import { useStatusText } from "../step-visuals"
import { useChildProgress, useChildWords } from "../use-child-progress"
import {
  formatClock,
  LIVE_CLOCK_AFTER_MS,
  useLiveElapsed,
} from "../use-live-elapsed"
import type { ToolStep } from "./explore-rows"
import { GenericRow } from "./generic-row"

export { resetRemoteConnectionIdsCache } from "@/hooks/use-remote-connection-availability"

/** Longest result line shown under a finished delegation. */
const RESULT_PREVIEW_CHARS = 240

/** The newest report on a task among the checks handed to its step. */
function useLatestTaskRow(
  polls: AdaptedToolCallPart[] | undefined,
  taskId: string | null
): DelegationTaskRow | undefined {
  return useMemo(() => {
    const rows = polls ? buildDelegationTaskRows(polls) : []
    return rows.find((row) => row.taskId === taskId) ?? rows[rows.length - 1]
  }, [polls, taskId])
}

/**
 * One delegation, start to finish: `Codex  #14be49e7  Update the stale
 * snapshot…  done · 1m 34s` — the task it was handed on the title line — and,
 * once it reports back, the first line of its result beside "Open
 * conversation ↗" (usable while it still runs, beside what it is doing now;
 * a skeleton holds that line only while it starts). The panel holds the whole
 * task, when the title line cuts it short. The agent's
 * `get_delegation_status` checks are rows of their own
 * (`DelegationPollsRow`); the newest says how it ended.
 */
export const DelegationRow = memo(function DelegationRow({
  step,
}: {
  step: ToolStep
}) {
  const { part } = step
  // The newest report on its task: what its step bar and result read once it
  // is no longer working — and, with nothing live or stored to go by, how it
  // ended. The polls were handed over by this call's own task id.
  const latest = useLatestTaskRow(step.laterPolls, delegateCallTaskId(part))
  const source = useMemo(
    () => ({
      parentToolUseId: part.toolCallId,
      input: part.input,
      output: part.output ?? null,
      errorText: part.errorText ?? null,
      state: part.state,
      meta: part.meta ?? null,
      laterReport: latest?.report ?? null,
    }),
    [part, latest]
  )
  const model = useDelegationCardModel(source)
  if (!model.hasModel) return <GenericRow step={step} />
  return (
    <DelegationStepRow
      step={step}
      source={source}
      model={model}
      latest={latest}
    />
  )
})

/**
 * `resume_delegation`: the interrupted sub-agent running again, drawn as the
 * delegation row itself — a ⟳ on its ring says it came back, and the panel
 * adds why it was resumed. Its own call id is never a binding key (the broker
 * re-binds the child to the original `delegate_to_agent` call), so the
 * sub-agent is found by the task id in its arguments.
 *
 * A refused resume (`not_resumable`, an unknown task) revived nothing: it
 * draws `fallback`, the workbench row that states the reason.
 */
export const DelegationResumeRow = memo(function DelegationResumeRow({
  step,
  fallback,
}: {
  step: ToolStep
  fallback: ReactNode
}) {
  const { part } = step
  const call = useMemo(
    () =>
      parseCodegMcpToolCall({
        tool: "resume_delegation",
        input: part.input,
        output: part.output,
        errorText: part.errorText,
        state: part.state,
      }),
    [part.input, part.output, part.errorText, part.state]
  )
  const latest = useLatestTaskRow(step.laterPolls, call.detail)
  // `input` stays out: a resume's `{task_id, reason}` carries none of what
  // the model parses from a delegate call's arguments.
  const source = useMemo(
    () => ({
      parentToolUseId: part.toolCallId,
      taskIdHint: call.detail,
      output: part.output ?? null,
      errorText: part.errorText ?? null,
      state: part.state,
      meta: part.meta ?? null,
      laterReport: latest?.report ?? null,
    }),
    [part, call.detail, latest]
  )
  const model = useDelegationCardModel(source)
  // A refusal still names the task's agent and child (with its real status),
  // which would pass for a sub-agent that came back — and bury the reason.
  if (!model.hasModel || isRefusedResume(part.output, part.errorText)) {
    return <>{fallback}</>
  }
  return (
    <DelegationStepRow
      step={step}
      source={source}
      model={model}
      latest={latest}
      resumed
      reason={call.reason?.trim() || null}
    />
  )
})

/** 「打开远程会话」按钮的统一外观。 */
const REMOTE_ACTION_CLASS =
  "inline-flex shrink-0 items-center gap-0.5 rounded-sm text-sm text-foreground/80 underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60"

/**
 * 远程委派卡片专属的操作与提示行：远程在等权限要「去远程处理」、连不上给
 * 「重新同步」、取消可能没被远程确认要说清楚，以及其他来源都能用的「查看会话」
 * （打开/聚焦该连接的远程窗口并定位会话，连接已删除时禁用）。
 */
function RemoteDelegationActions({
  remote,
  availability,
  resyncing,
  onJump,
  onResync,
}: {
  remote: RemoteDelegationView
  availability: RemoteAvailability
  resyncing: boolean
  onJump: () => void
  onResync: () => void
}) {
  const tDelegation = useTranslations("Folder.chat.delegation")
  const deleted = availability === "deleted" || remote.connectionId === null
  const unreachable = remote.status === "unreachable"
  const blocked = remote.status === "blocked"
  // `canceled` 只是一个状态词：远端确认过（`error_code: "canceled"`）和没确认
  // （`remote_cancel_unconfirmed`）都落在这个状态上，只有错误码能区分。
  const cancelUnconfirmed =
    remote.status === "canceled" &&
    remote.errorCode === REMOTE_CANCEL_UNCONFIRMED_CODE
  // 跳转与重新同步都落在本机后端（打开本地窗口 / 本机协程重连），浏览器与远程
  // 窗口里没有这些能力；提示类文案仍然照常显示。
  const desktop = isLocalDesktop()
  // 连接已删除（或从未有过 id）时没有可打开的目标：按钮仍在（说明「远端连接
  // 已删除」），但禁用且不会调起跳转。
  const canJump = desktop && remote.conversationId != null
  const canResync = desktop && unreachable && remote.connectionId !== null
  if (!unreachable && !blocked && !cancelUnconfirmed && !canJump) return null
  return (
    <div
      data-testid="delegation-remote-actions"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pb-0.5 text-sm"
    >
      {blocked ? (
        <span
          data-testid="delegation-remote-handle-there"
          className="shrink-0 text-tone-warning"
        >
          {tDelegation("remoteHandleThere")}
        </span>
      ) : null}
      {unreachable ? (
        <>
          <span
            data-testid="delegation-remote-unreachable"
            className="shrink-0 text-tone-warning"
          >
            {tDelegation("remoteUnreachable")}
          </span>
          {canResync ? (
            <button
              type="button"
              data-testid="delegation-remote-resync"
              className={REMOTE_ACTION_CLASS}
              disabled={resyncing}
              onClick={onResync}
            >
              <RefreshCwIcon aria-hidden="true" className="size-3.5" />
              {tDelegation("remoteResync")}
            </button>
          ) : null}
        </>
      ) : null}
      {cancelUnconfirmed ? (
        <span
          data-testid="delegation-remote-cancel-unconfirmed"
          className="shrink-0 text-muted-foreground"
        >
          {tDelegation("remoteCancelUnconfirmed")}
        </span>
      ) : null}
      {canJump ? (
        <button
          type="button"
          data-testid="delegation-remote-jump"
          className={REMOTE_ACTION_CLASS}
          disabled={deleted}
          title={deleted ? tDelegation("remoteConnectionDeleted") : undefined}
          onClick={onJump}
        >
          {deleted
            ? tDelegation("remoteConnectionDeleted")
            : tDelegation("remoteGoToSession")}
          <ArrowUpRightIcon
            aria-hidden="true"
            className="size-3.5 rtl:-scale-x-100"
          />
        </button>
      ) : null}
    </div>
  )
}

function DelegationStepRow({
  step,
  source,
  model,
  latest,
  resumed = false,
  reason = null,
}: {
  step: ToolStep
  source: DelegationCardSource
  model: DelegationCardModel
  latest: DelegationTaskRow | undefined
  /** A `resume_delegation`: the sub-agent came back. */
  resumed?: boolean
  /** Why it was resumed, as the agent passed it on. */
  reason?: string | null
}) {
  const t = useTranslations("Folder.chat.activity")
  const tDelegation = useTranslations("Folder.chat.delegation")
  const tRemote = tDelegation
  const statusText = useStatusText()
  const viewerHost = useSessionViewerHost()
  const [dialogOpen, setDialogOpen] = useState(false)
  const status = delegationStepStatus(model.status)
  const working = status === "running" || status === "awaiting"
  // While it works, its own connection is the freshest source; the reports
  // its checks returned cover the rest (and, once it is done, say how it
  // ended).
  const liveProgress = useChildProgress(
    working ? model.childConnectionId : null
  )
  const progress = liveProgress ?? latest?.report.progress ?? null
  // Until it calls a tool there are no steps to show: what it says is, or
  // that it is thinking.
  const words = useChildWords(
    working && !progress ? model.childConnectionId : null
  )
  const [open, setOpen] = useDisclosure(step.key, { defaultOpen: false })
  // The task on the title line, as one line; the panel repeats it only when
  // that line cuts it short (and holds it while open, whatever the width).
  const taskLine = model.task?.replace(/\s+/g, " ").trim() || null
  const { ref: taskRef, truncated: taskCut } =
    useTruncation<HTMLSpanElement>(taskLine)
  const elapsed = useLiveElapsed(step.key, status === "running")
  // 远程委派：没有本机子连接/子会话，跳转走远程窗口；连接是否还在决定按钮禁用。
  const remote = model.remote
  const remoteAvailability = useRemoteConnectionAvailability(
    remote?.connectionId ?? null
  )
  const [resyncing, setResyncing] = useState(false)

  const handleRemoteJump = useCallback(() => {
    if (!remote || remote.connectionId === null) return
    openRemoteWorkspace(remote.connectionId, {
      conversationId: remote.conversationId,
    }).catch((err) => {
      toast.error(tRemote("remoteOpenFailed"), {
        description: toErrorMessage(err),
      })
    })
  }, [remote, tRemote])

  const handleRemoteResync = useCallback(() => {
    if (!remote || remote.connectionId === null || !model.taskId) return
    setResyncing(true)
    resyncRemoteDelegation(model.taskId, remote.connectionId)
      .catch((err) => {
        toast.error(tRemote("remoteResyncFailed"), {
          description: toErrorMessage(err),
        })
      })
      .finally(() => setResyncing(false))
  }, [remote, model.taskId, tRemote])

  // 远程结果优先用事件带回的预览；没有就退到本机已有的报告文本。
  const result =
    remote && remote.resultPreview
      ? previewLine(remote.resultPreview, RESULT_PREVIEW_CHARS)
      : model.status === "ok" || model.status === "err"
        ? previewLine(latest?.report.text, RESULT_PREVIEW_CHARS)
        : null
  // While it works, what it is doing now stands where the result will be.
  const doing = progress?.lastStep ?? (words === "" ? t("row.thinking") : words)
  const current = working && status !== "awaiting" ? doing : null
  const summary = result ?? current ?? null
  const openSession = remote
    ? null
    : model.childConversationId != null
      ? () =>
          viewerHost
            ? viewerHost.open({ kind: "delegation", source })
            : setDialogOpen(true)
      : null
  const resumedWord = tDelegation("resumed")

  return (
    <>
      <ActivityRow
        stepKey={step.key}
        approval={step.tool.approval}
        status={status}
        marker={
          <>
            <RailIcon
              glyph={<DelegationIdentityGlyph identity={model.identity} />}
              status={status}
              label={
                resumed
                  ? `${t("kind.delegation")}, ${resumedWord}, ${statusText(status)}`
                  : `${t("kind.delegation")}, ${statusText(status)}`
              }
            />
            {resumed ? (
              <span
                aria-hidden="true"
                title={resumedWord}
                data-testid="delegation-resumed-mark"
                className="absolute -bottom-1 -end-1.5 flex size-3 items-center justify-center rounded-full border border-activity-ring-done bg-background"
              >
                <RotateCcwIcon className="size-2 text-muted-foreground" />
              </span>
            ) : null}
          </>
        }
        expandable={(taskLine !== null && (taskCut || open)) || !!reason}
        expanded={open}
        onExpandedChange={setOpen}
        trailing={
          <DelegationStatusWord
            status={model.status}
            errorCode={model.errorCode}
            pausedUntil={model.pausedUntil}
            durationMs={latest?.report.durationMs ?? null}
            clock={
              elapsed !== null && elapsed >= LIVE_CLOCK_AFTER_MS
                ? formatClock(elapsed)
                : null
            }
          />
        }
        addon={
          <>
            <ProgressLine
              progress={progress}
              working={status === "running"}
              summary={summary}
              summaryLive={!result}
              onOpenSession={openSession}
            />
            {remote ? (
              <RemoteDelegationActions
                remote={remote}
                availability={remoteAvailability}
                resyncing={resyncing}
                onJump={handleRemoteJump}
                onResync={handleRemoteResync}
              />
            ) : (
              <CloseDelegationButton model={model} />
            )}
          </>
        }
        detail={() => (
          <DetailBox tone="neutral">
            {model.task ? (
              <p
                dir="auto"
                className="whitespace-pre-wrap break-words px-4 py-3 text-sm text-foreground/90"
              >
                {model.task}
              </p>
            ) : null}
            {remote ? (
              <div
                data-testid="delegation-remote-meta"
                className={cn(
                  "space-y-0.5 px-4 py-3 text-xs text-activity-secondary",
                  model.task && "border-t"
                )}
              >
                <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                  <span dir="auto">{remote.connectionName}</span>
                  {remote.runId ? (
                    <span dir="ltr" className="font-mono">
                      run {remote.runId.slice(0, 8)}
                    </span>
                  ) : null}
                  {remote.worktree?.branch ? (
                    <span dir="ltr" className="font-mono">
                      {remote.worktree.branch}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}
            {reason ? (
              // The interruption context the agent passed into the child's
              // continuation prompt, exactly as sent — an argument being
              // audited, so plain text and not Markdown.
              <div
                className={cn("px-4 py-3", model.task && "border-t")}
                data-testid="delegation-resume-reason"
              >
                <div className="mb-1 text-xs text-activity-secondary">
                  {tDelegation("resumeReasonLabel")}
                </div>
                <p
                  dir="auto"
                  className="whitespace-pre-wrap break-words text-sm text-foreground/90"
                >
                  {reason}
                </p>
              </div>
            ) : null}
          </DetailBox>
        )}
      >
        {/* The task gets whatever room the rest leaves (it is all in the
            panel), the step count gives way next, and nothing runs past the
            line's end. */}
        <span className="flex min-w-0 items-baseline gap-2 overflow-hidden">
          <DelegationIdentityName
            identity={model.identity}
            className="max-w-[60%] shrink-0 truncate font-semibold text-foreground"
          />
          {remote ? (
            <span
              data-testid="delegation-remote-label"
              className="shrink-0 truncate text-xs text-activity-secondary"
              title={`${remote.connectionName} · ${remote.runId}`}
            >
              {tRemote("remoteLabel", { name: remote.connectionName })}
            </span>
          ) : null}
          {model.taskId ? (
            <span
              className="shrink-0 font-mono text-[0.8125rem] text-activity-secondary"
              title={model.taskId}
              dir="ltr"
            >
              #{model.taskId.slice(0, 8)}
            </span>
          ) : null}
          {progress && progress.steps > 0 ? (
            // Pulled in by the space after its dot, so the dot sits centred
            // between the id and the count.
            <span className="-ms-1 min-w-0 truncate text-activity-secondary">
              {`· ${t("header.steps", { count: progress.steps })}`}
            </span>
          ) : null}
          {taskLine ? (
            <span
              ref={taskRef}
              dir="auto"
              className="min-w-0 flex-1 truncate text-activity-secondary"
            >
              {taskLine}
            </span>
          ) : null}
        </span>
      </ActivityRow>
      {viewerHost == null && model.childConversationId != null ? (
        <SubAgentSessionDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          childConversationId={model.childConversationId}
          childConnectionId={model.childConnectionId}
          identity={model.identity}
        />
      ) : null}
    </>
  )
}

type BadgeStatus = DelegationTaskRow["badge"]["status"]

/** A delegation's checks, as the status rows that carry their results and any
 *  pending decision. `onStatusChange` hears what each row shows and
 *  `onOpenChange` whether its panel is open, keyed by row. */
function PollRows({
  rows,
  onStatusChange,
  onOpenChange,
}: {
  rows: DelegationTaskRow[]
  onStatusChange: (key: string, status: BadgeStatus | null) => void
  onOpenChange: (key: string, open: boolean) => void
}) {
  return (
    <div className="space-y-0.5">
      {rows.map((row) => (
        <PollRow
          key={row.key}
          row={row}
          onStatusChange={onStatusChange}
          onOpenChange={onOpenChange}
        />
      ))}
    </div>
  )
}

function PollRow({
  row,
  onStatusChange,
  onOpenChange,
  variant,
}: {
  row: DelegationTaskRow
  onStatusChange: (key: string, status: BadgeStatus | null) => void
  onOpenChange: (key: string, open: boolean) => void
  variant?: "main" | "child"
}) {
  const report = useCallback(
    (status: BadgeStatus) => onStatusChange(row.key, status),
    [onStatusChange, row.key]
  )
  const reportOpen = useCallback(
    (open: boolean) => onOpenChange(row.key, open),
    [onOpenChange, row.key]
  )
  // Gone (its group folded), the row says nothing more: what it said last
  // goes with it, so the group reads its polls — newer ones too — again.
  useEffect(
    () => () => {
      onStatusChange(row.key, null)
      onOpenChange(row.key, false)
    },
    [onStatusChange, onOpenChange, row.key]
  )
  return (
    <DelegationStatusRow
      kind="status"
      taskId={row.taskId}
      report={row.report}
      badge={row.badge}
      results={row.results}
      runningConfirmed={row.runningConfirmed}
      latestPollId={row.latestPollId}
      onStatusChange={report}
      onOpenChange={reportOpen}
      variant={variant}
    />
  )
}

function pollsStatus(statuses: BadgeStatus[]): StepStatus {
  if (statuses.includes("waiting")) return "awaiting"
  if (statuses.includes("running")) return "running"
  if (statuses.includes("err")) return "failed"
  return "succeeded"
}

type PollsStep = Extract<ActivityStep, { type: "delegation-polls" }>

/**
 * The agent's checks on its delegations: a thin `Waiting for task #… result
 * done · 1m 34s` row per task, which keeps the decision a waiting sub-agent
 * needs answered. Checks on more than one task fold into a group
 * (`DelegationPollsGroup`), as a run of commands does.
 */
export const DelegationPollsRow = memo(function DelegationPollsRow({
  step,
  followed = false,
}: {
  step: PollsStep
  /** Something follows the checks in the reply: a row, or the answer. */
  followed?: boolean
}) {
  const t = useTranslations("Folder.chat.activity")
  const statusText = useStatusText()
  const rows = useMemo(() => buildDelegationTaskRows(step.polls), [step.polls])
  // What each row shows, which the live sub-agent can override (parked on
  // the user under a still-spinning re-poll, or answered since): the rail
  // follows the rows, not the polls alone.
  const [shown, setShown] = useState<ReadonlyMap<string, BadgeStatus>>(
    () => new Map()
  )
  // `null`: the row is no longer drawn, and its polls speak for it again.
  const onStatusChange = useCallback(
    (key: string, status: BadgeStatus | null) => {
      setShown((prev) => {
        if (status === null) {
          if (!prev.has(key)) return prev
          const next = new Map(prev)
          next.delete(key)
          return next
        }
        return prev.get(key) === status ? prev : new Map(prev).set(key, status)
      })
    },
    []
  )
  // Which rows have their panel open: as the last row, the rail runs beside an
  // open one.
  const [openKeys, setOpenKeys] = useState<ReadonlySet<string>>(() => new Set())
  const onOpenChange = useCallback((key: string, open: boolean) => {
    setOpenKeys((prev) => {
      if (prev.has(key) === open) return prev
      const next = new Set(prev)
      if (open) next.add(key)
      else next.delete(key)
      return next
    })
  }, [])
  if (rows.length === 0) return null
  const status = pollsStatus(
    rows.map((row) => shown.get(row.key) ?? row.badge.status)
  )
  if (rows.length > 1) {
    return (
      <DelegationPollsGroup
        stepKey={step.key}
        rows={rows}
        shown={shown}
        status={status}
        followed={followed}
        onStatusChange={onStatusChange}
        onOpenChange={onOpenChange}
      />
    )
  }
  return (
    <PollsLi
      stepKey={step.key}
      status={status}
      // Only rows still drawn count: one that went away open never said it
      // closed.
      open={rows.some((row) => openKeys.has(row.key))}
    >
      <RailIcon
        icon={ActivityIcon}
        status={status}
        label={`${t("kind.delegation")}, ${statusText(status)}`}
      />
      <PollRows
        rows={rows}
        onStatusChange={onStatusChange}
        onOpenChange={onOpenChange}
      />
    </PollsLi>
  )
})

/**
 * "Waited for results of 5 tasks · done": the checks on several delegations,
 * one member row per task. Like a group of commands, it lists them as they
 * run while the reply is written and slides shut once the reply has moved
 * past it; reopened later it starts folded.
 */
function DelegationPollsGroup({
  stepKey,
  rows,
  shown,
  status,
  followed,
  onStatusChange,
  onOpenChange,
}: {
  stepKey: string
  rows: DelegationTaskRow[]
  shown: ReadonlyMap<string, BadgeStatus>
  status: StepStatus
  followed: boolean
  onStatusChange: (key: string, status: BadgeStatus | null) => void
  onOpenChange: (key: string, open: boolean) => void
}) {
  const t = useTranslations("Folder.chat.activity")
  const statusText = useStatusText()
  const { isStreaming } = useActivityRender()
  const live = status === "running"
  const awaiting = status === "awaiting"
  const ended = followed && !live && !awaiting
  const { going } = useGroupPlace(followed)
  const [open, setOpen] = useDisclosure(`group:${stepKey}`, {
    defaultOpen: isStreaming && !ended,
  })
  // What a row shows: as it last said, or as its polls say.
  const statusOf = (row: DelegationTaskRow): BadgeStatus =>
    shown.get(row.key) ?? row.badge.status
  const failures = rows.filter((row) => statusOf(row) === "err").length
  const allDone = rows.every((row) => statusOf(row) === "ok")
  const renderMember = (row: DelegationTaskRow) => (
    <PollMember
      stepKey={stepKey}
      row={row}
      status={statusOf(row)}
      onStatusChange={onStatusChange}
      onOpenChange={onOpenChange}
    />
  )

  return (
    <ActivityRow
      stepKey={stepKey}
      status={status}
      marker={
        <RailIcon
          icon={ActivityIcon}
          status={status}
          label={`${t("kind.delegation")}, ${statusText(status)}`}
        />
      }
      expandable
      expanded={open}
      onExpandedChange={setOpen}
      slideShut={isStreaming && ended}
      trailing={
        failures > 0 ? (
          <span className="text-tone-danger">
            {t("metric.someFailed", { count: failures })}
          </span>
        ) : awaiting ? (
          <span className="text-tone-warning">{t("metric.needsYou")}</span>
        ) : allDone ? (
          t("metric.done")
        ) : null
      }
      detail={() => (
        <ActivityMembers
          foot={{
            working: going,
            after: "dot",
            motionScope: stepKey,
            what: t("header.tasks", { count: rows.length }),
            onFold: () => setOpen(false),
          }}
          members={rows}
          renderMember={renderMember}
        />
      )}
    >
      <ShimmerText
        active={live}
        className={cn("font-medium", !live && "text-activity-secondary")}
      >
        {live || awaiting
          ? t("row.waitingTasks", { count: rows.length })
          : t("row.waitedTasks", { count: rows.length })}
      </ShimmerText>
    </ActivityRow>
  )
}

/** One task's checks inside a group: its status row on a dot of the group's
 *  dashed rail. */
function PollMember({
  stepKey,
  row,
  status,
  onStatusChange,
  onOpenChange,
}: {
  stepKey: string
  row: DelegationTaskRow
  status: BadgeStatus
  onStatusChange: (key: string, status: BadgeStatus | null) => void
  onOpenChange: (key: string, open: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const reportOpen = useCallback(
    (key: string, next: boolean) => {
      setOpen(next)
      onOpenChange(key, next)
    },
    [onOpenChange]
  )
  const stepStatus = badgeStepStatus(status)
  return (
    <li
      className="activity-child"
      data-marker="dot"
      data-status={stepStatus}
      data-step-key={`${stepKey}:${row.key}`}
      // As the last row it runs the dashed rail beside its open panel.
      data-body={open ? "" : undefined}
    >
      <span className="activity-marker absolute start-[0.3125rem] top-[0.6875rem] flex size-1.5 items-center justify-center">
        <RailDot
          className={cn(
            stepStatus === "failed" && "bg-tone-danger",
            stepStatus === "awaiting" && "bg-tone-warning",
            stepStatus === "running" && "animate-pulse bg-foreground/60"
          )}
        />
      </span>
      <div className="min-w-0">
        <PollRow
          row={row}
          onStatusChange={onStatusChange}
          onOpenChange={reportOpen}
          variant="child"
        />
      </div>
    </li>
  )
}

function badgeStepStatus(status: BadgeStatus): StepStatus {
  switch (status) {
    case "waiting":
      return "awaiting"
    case "running":
    case "starting":
      return "running"
    case "err":
      return "failed"
    default:
      return "succeeded"
  }
}

/** `cancel_delegation`: one thin status row, like a check. */
export const DelegationCancelRow = memo(function DelegationCancelRow({
  part,
  stepKey,
}: {
  part: AdaptedToolCallPart
  stepKey: string
}) {
  const t = useTranslations("Folder.chat.activity")
  const statusText = useStatusText()
  const report = useMemo(
    () => parseStatusReport(part.output ?? null, part.errorText ?? null),
    [part.output, part.errorText]
  )
  const taskId = parseTaskId(part.input) ?? report.taskId
  const badge = deriveBadge("cancel", report, part.state, !!part.errorText)
  const [open, setOpen] = useState(false)
  const status: StepStatus =
    badge.status === "err"
      ? "failed"
      : badge.status === "running" || badge.status === "starting"
        ? "running"
        : "succeeded"
  return (
    <PollsLi stepKey={stepKey} status={status} open={open}>
      <RailIcon
        icon={BanIcon}
        status={status}
        label={`${t("kind.delegation")}, ${statusText(status)}`}
      />
      <DelegationStatusRow
        kind="cancel"
        taskId={taskId}
        report={report}
        badge={badge}
        onOpenChange={setOpen}
      />
    </PollsLi>
  )
})

function PollsLi({
  stepKey,
  status,
  open,
  children,
}: {
  stepKey: string
  status: StepStatus
  /** A row's panel is open: as the last row, the rail runs beside it. */
  open: boolean
  children: [React.ReactNode, React.ReactNode]
}) {
  const [marker, body] = children
  return (
    <li
      className="activity-item"
      data-marker="ring"
      data-status={status}
      data-step-key={stepKey}
      data-body={open ? "" : undefined}
    >
      <span className="activity-marker absolute start-0 top-1 flex size-5 items-center justify-center">
        {marker}
      </span>
      <div className="min-w-0">{body}</div>
    </li>
  )
}

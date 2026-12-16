"use client"

/**
 * Agent Team 的成员 / 整个团队抽屉。
 *
 * `TeamViewerHost` 由会话详情面板挂载一次；所有入口只通过 `openTeamViewer`
 * 改它的目标，因此同一会话里始终只有一个团队抽屉。成员视图直接复用
 * `SubAgentSessionDialog` 的真实转录、通知和拖宽能力；没有独立子会话的执行
 * 才把原来的工具调用查看器交给它自己的宿主渲染。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { toErrorMessage } from "@/lib/app-error"
import { teamAcceptAttempt } from "@/lib/live-runs"
import type {
  TeamAction,
  TeamAttempt,
  TeamMember,
  TeamMessage,
  TeamRun,
  TeamSnapshot,
  TeamWork,
} from "@/lib/agent-team-types"
import type { AgentType } from "@/lib/types"
import {
  DelegationIdentityAvatar,
  DelegationIdentityName,
} from "@/components/message/delegation-identity"
import { useDelegationCardModel } from "@/hooks/use-delegation-card-model"
import { useAgentTeam } from "@/hooks/use-agent-team"
import { resolveRecipient } from "./recipient"
import { SubAgentSessionDialog } from "@/components/message/sub-agent-session-dialog"
import { useSessionViewerHost } from "@/components/message/session-viewer-host-context"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { SidePanelResizeHandle } from "@/components/ui/side-panel-resize"
import { cn } from "@/lib/utils"

import {
  closeTeamViewer,
  openTeamViewer,
  openTeamViewerSource,
  setTeamViewerRun,
  useTeamViewerTarget,
  clearTeamViewerRun,
  type TeamViewerTarget,
} from "./viewer-store"

export { closeTeamViewer, openTeamViewer } from "./viewer-store"

type TeamActionFn = (action: TeamAction) => Promise<unknown>
type TimelineFilter = "all" | "tools" | "messages" | "you"
type MessageFilter = "all" | "broadcast" | "private" | "dispute"

const EMPTY_DELEGATION_SOURCE = { parentToolUseId: "" }

export function TeamViewerHost({ conversationId }: { conversationId: number }) {
  const { snapshot, act, busy, error } = useAgentTeam(conversationId)
  if (!snapshot?.run) return null
  return (
    <TeamRunViewer
      key={`${conversationId}:${snapshot.run.id}`}
      conversationId={conversationId}
      snapshot={snapshot}
      run={snapshot.run}
      act={act}
      busy={busy}
      error={error}
    />
  )
}

function TeamRunViewer({
  conversationId,
  snapshot,
  run,
  act,
  busy,
  error,
}: Pick<TeamDrawerProps, "snapshot" | "run" | "act" | "busy" | "error"> & {
  conversationId: number
}) {
  const target = useTeamViewerTarget(conversationId)
  // 草稿按收件人放在宿主里：抽屉切换成员不会把上一个人的未发内容带过去，
  // 切回来也不会丢（未发文本只存在于本窗口）。
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [replyTos, setReplyTos] = useState<Record<string, string | null>>({})

  useEffect(() => {
    setTeamViewerRun(conversationId, run)
    return () => clearTeamViewerRun(conversationId)
  }, [conversationId, run])

  if (!target) return null

  return (
    <TeamDrawer
      key={target.nonce}
      target={target}
      snapshot={snapshot}
      run={run}
      act={act}
      busy={busy}
      error={error}
      drafts={drafts}
      replyTos={replyTos}
      onDraftChange={(recipient, value) =>
        setDrafts((prev) => ({ ...prev, [recipient]: value }))
      }
      onReplyToChange={(recipient, value) =>
        setReplyTos((prev) => ({ ...prev, [recipient]: value }))
      }
    />
  )
}

interface TeamDrawerProps {
  target: TeamViewerTarget
  snapshot: TeamSnapshot
  run: TeamRun
  act: TeamActionFn
  busy: boolean
  error: string | null
  drafts: Record<string, string>
  replyTos: Record<string, string | null>
  onDraftChange: (recipient: string, value: string) => void
  onReplyToChange: (recipient: string, value: string | null) => void
}

function selectTeamMemberAttempt(
  run: TeamRun,
  memberId: string,
  target: TeamViewerTarget
): TeamAttempt | null {
  const attempts = run.attempts ?? []
  if (target.runId && target.attemptId) {
    if (target.runId !== run.id) return null
    return (
      attempts.find(
        (item) => item.id === target.attemptId && item.memberId === memberId
      ) ?? null
    )
  }
  return (
    [...attempts].reverse().find((item) => item.memberId === memberId) ?? null
  )
}

function TeamDrawer(props: TeamDrawerProps) {
  const { target, run } = props
  const memberId = target.memberId
  if (!memberId) return <TeamOverviewDrawer {...props} />

  const member = run.plan?.members.find((item) => item.id === memberId)
  const attempt = selectTeamMemberAttempt(run, memberId, target)
  const work = attempt
    ? (run.plan?.tasks.find((item) => item.id === attempt.taskId) ?? null)
    : null
  if (!member) return <TeamOverviewDrawer {...props} />

  if (attempt?.childConversationId == null && target.fallback) {
    return (
      <TeamFallbackViewer
        conversationId={target.conversationId}
        request={target.fallback}
      />
    )
  }

  return (
    <TeamMemberDrawer
      {...props}
      member={member}
      attempt={attempt}
      work={work}
      childConversationId={attempt?.childConversationId ?? null}
    />
  )
}

function TeamFallbackViewer({
  conversationId,
  request,
}: {
  conversationId: number
  request: NonNullable<TeamViewerTarget["fallback"]>
}) {
  const viewer = useSessionViewerHost()
  useEffect(() => {
    if (viewer) viewer.open(request)
  }, [viewer, request])
  return (
    <span
      data-team-fallback-conversation={conversationId}
      className="hidden"
      aria-hidden="true"
    />
  )
}

function TeamTargetSwitch({
  conversationId,
  run,
  value,
}: {
  conversationId: number
  run: TeamRun
  value: string
}) {
  const t = useTranslations("TeamViewer")
  return (
    <select
      data-testid="team-target-switch"
      aria-label={t("selectTarget")}
      title={t("selectTarget")}
      value={value}
      onChange={(event) =>
        openTeamViewer(conversationId, event.target.value || null)
      }
      className="h-8 min-w-0 max-w-40 rounded-lg border border-input bg-card px-2 text-xs text-foreground outline-none focus-visible:ring-4 focus-visible:ring-ring/20"
    >
      <option value="">{t("team")}</option>
      {(run.plan?.members ?? []).map((member) => (
        <option key={member.id} value={member.id}>
          {member.name}
        </option>
      ))}
    </select>
  )
}

function TeamMemberDrawer({
  target,
  run,
  act,
  busy,
  error,
  drafts,
  replyTos,
  onDraftChange,
  onReplyToChange,
  member,
  attempt,
  work,
  childConversationId,
}: TeamDrawerProps & {
  member: TeamMember
  attempt: TeamAttempt | null
  work: TeamWork | null
  childConversationId: number | null
}) {
  const t = useTranslations("TeamViewer")
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("all")
  const delegationSource = useMemo(
    () =>
      attempt?.delegationId
        ? { parentToolUseId: attempt.id, taskIdHint: attempt.delegationId }
        : EMPTY_DELEGATION_SOURCE,
    [attempt]
  )
  const delegated = useDelegationCardModel(delegationSource)
  const identity = useMemo(
    () => ({
      agentType: (attempt?.actual?.agent ??
        delegated.identity.agentType ??
        member.candidates[0]?.agent ??
        "codeg") as AgentType,
      assistantId: delegated.identity.assistantId,
      assistantName: member.name,
      botUid: member.bot ?? delegated.identity.botUid,
    }),
    [attempt?.actual?.agent, delegated.identity, member]
  )
  const draftKey = member.id
  // 没有独立子会话时不伪造双向通信：显示只读观察项与来源，保留原工具路径。
  if (childConversationId == null) {
    return (
      <Drawer
        open
        onOpenChange={(open) => !open && closeTeamViewer(target.conversationId)}
      >
        <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
          <DrawerTitle className="sr-only">{member.name}</DrawerTitle>
          <DrawerDescription className="sr-only">
            {t("readOnly")}
          </DrawerDescription>
          <div className="flex h-full flex-col gap-2 px-4 py-3">
            <TeamTargetSwitch
              conversationId={target.conversationId}
              run={run}
              value={member.id}
            />
            <DelegationIdentityAvatar identity={identity} size="header" />
            <div className="flex items-center gap-2">
              <DelegationIdentityName
                identity={{ ...identity, assistantName: member.name }}
                className="text-sm font-semibold"
              />
              <span className="text-xs text-muted-foreground">
                {t("readOnly")}
              </span>
            </div>
            {work?.prompt ? (
              <p className="text-sm text-muted-foreground">{work.prompt}</p>
            ) : null}
            {attempt?.delegationId ? (
              <code className="text-xs text-muted-foreground">
                {attempt.delegationId}
              </code>
            ) : null}
          </div>
        </DrawerContent>
      </Drawer>
    )
  }

  return (
    <SubAgentSessionDialog
      open
      onOpenChange={(open) => !open && closeTeamViewer(target.conversationId)}
      childConversationId={childConversationId}
      childConnectionId={delegated.childConnectionId}
      identity={identity}
      kickoffTask={work?.prompt ?? null}
      notificationTaskId={attempt?.delegationId ?? null}
      resizeResetKey={`${target.conversationId}:${member.id}`}
      headerActions={
        <TeamTargetSwitch
          conversationId={target.conversationId}
          run={run}
          value={member.id}
        />
      }
      aboveTranscript={
        <div
          data-testid="team-member-timeline"
          className="max-h-[35dvh] space-y-2 overflow-y-auto px-4 py-2"
        >
          <TimeLineFilter value={timelineFilter} onChange={setTimelineFilter} />
          {timelineFilter === "tools" ? (
            <TeamEventList run={run} taskId={attempt?.taskId ?? null} />
          ) : (
            <TeamMessageList
              conversationId={target.conversationId}
              run={run}
              memberId={member.id}
              filter="all"
              onlyUser={timelineFilter === "you"}
              act={act}
              busy={busy}
              focusMessageId={target.focusMessageId ?? null}
              compact
            />
          )}
        </div>
      }
      composer={
        <TeamComposer
          run={run}
          recipient={member.id}
          draft={drafts[draftKey] ?? ""}
          replyTo={replyTos[draftKey] ?? null}
          busy={busy}
          error={error}
          onDraftChange={(value) => onDraftChange(draftKey, value)}
          onReplyToChange={(value) => onReplyToChange(draftKey, value)}
          act={act}
        />
      }
    />
  )
}

function TeamOverviewDrawer(props: TeamDrawerProps) {
  const { target, run, act, busy, error, drafts, replyTos } = props
  const t = useTranslations("TeamViewer")
  const panelRef = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState<MessageFilter>("all")

  return (
    <Drawer
      open
      onOpenChange={(open) => !open && closeTeamViewer(target.conversationId)}
    >
      <DrawerContent
        ref={panelRef}
        closeButtonClassName="top-2.5 right-3"
        className={SIDE_PANEL_CONTENT_CLASS}
      >
        <SidePanelResizeHandle
          panelRef={panelRef}
          open
          resetKey={`${target.conversationId}:team`}
        />
        <DrawerTitle className="sr-only">{t("team")}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {t("teamDescription")}
        </DrawerDescription>
        <div data-testid="team-viewer" className="flex h-full min-h-0 flex-col">
          <div className="flex items-center gap-2 border-b px-4 py-2.5 pe-12">
            <span className="min-w-0 truncate text-sm font-semibold">
              {t("team")}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {(run.plan?.members ?? []).length} {t("members")} ·{" "}
              {(run.messages ?? []).length} {t("messages")}
            </span>
            <TeamTargetSwitch
              conversationId={target.conversationId}
              run={run}
              value=""
            />
          </div>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
            <TeamTaskList run={run} act={act} busy={busy} />
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ["all", "filterAll"],
                    ["broadcast", "filterBroadcast"],
                    ["private", "filterPrivate"],
                    ["dispute", "filterDispute"],
                  ] as const
                ).map(([value, key]) => (
                  <Button
                    key={value}
                    type="button"
                    size="xs"
                    variant={filter === value ? "secondary" : "ghost"}
                    aria-pressed={filter === value}
                    data-testid={`team-filter-${value}`}
                    onClick={() => setFilter(value)}
                  >
                    {t(key)}
                  </Button>
                ))}
              </div>
              <TeamMessageList
                conversationId={target.conversationId}
                run={run}
                memberId={null}
                filter={filter}
                act={act}
                busy={busy}
                focusMessageId={target.focusMessageId ?? null}
              />
            </div>
            <TeamDisputeList run={run} act={act} busy={busy} />
            <TeamEventList run={run} taskId={null} />
          </div>
          <TeamComposer
            run={run}
            recipient="all"
            draft={drafts.all ?? ""}
            replyTo={replyTos.all ?? null}
            busy={busy}
            error={error}
            onDraftChange={(value) => props.onDraftChange("all", value)}
            onReplyToChange={(value) => props.onReplyToChange("all", value)}
            act={act}
          />
        </div>
      </DrawerContent>
    </Drawer>
  )
}

function TimeLineFilter({
  value,
  onChange,
}: {
  value: TimelineFilter
  onChange: (value: TimelineFilter) => void
}) {
  const t = useTranslations("TeamViewer")
  return (
    <div className="flex flex-wrap gap-1">
      {(
        [
          ["all", "filterAll"],
          ["tools", "filterTools"],
          ["messages", "filterMessages"],
          ["you", "filterYou"],
        ] as const
      ).map(([key, label]) => (
        <Button
          key={key}
          type="button"
          size="xs"
          variant={value === key ? "secondary" : "ghost"}
          aria-pressed={value === key}
          data-testid={`team-timeline-${key}`}
          onClick={() => onChange(key)}
        >
          {t(label)}
        </Button>
      ))}
    </div>
  )
}

function TeamMessageList({
  conversationId,
  run,
  memberId,
  filter,
  onlyUser = false,
  act,
  busy,
  focusMessageId,
  compact = false,
}: {
  conversationId: number
  run: TeamRun
  memberId: string | null
  filter: MessageFilter
  onlyUser?: boolean
  act: TeamActionFn
  busy: boolean
  focusMessageId: string | null
  compact?: boolean
}) {
  const t = useTranslations("TeamViewer")
  const messages = (run.messages ?? []).filter((message) => {
    if (onlyUser && message.from !== "user") return false
    if (memberId && !isMemberMessage(message, memberId)) return false
    if (filter === "broadcast") return message.to === "all"
    if (filter === "private") return message.to !== "all"
    if (filter === "dispute") return !!message.disputeId
    return true
  })
  if (!messages.length) {
    return (
      <p className={cn("text-xs text-muted-foreground", compact && "py-1")}>
        {t("noMessages")}
      </p>
    )
  }
  return (
    <div className="space-y-1.5">
      {messages.map((message) => (
        <TeamMessageRow
          key={message.id}
          conversationId={conversationId}
          run={run}
          message={message}
          act={act}
          busy={busy}
          highlighted={message.id === focusMessageId}
        />
      ))}
    </div>
  )
}

function isMemberMessage(message: TeamMessage, memberId: string): boolean {
  return (
    message.from === memberId ||
    message.to === memberId ||
    message.to === "all" ||
    Object.prototype.hasOwnProperty.call(message.receipts, memberId)
  )
}

function displayName(run: TeamRun, id: string): string {
  if (id === "all") return "all"
  if (id === "lead") return "lead"
  if (id === "user") return "user"
  return run.plan?.members.find((member) => member.id === id)?.name ?? id
}

function TeamMessageRow({
  conversationId,
  run,
  message,
  act,
  busy,
  highlighted,
}: {
  conversationId: number
  run: TeamRun
  message: TeamMessage
  act: TeamActionFn
  busy: boolean
  highlighted: boolean
}) {
  const t = useTranslations("TeamViewer")
  const ref = useRef<HTMLDivElement>(null)
  const dispatch = useTeamAction(act)
  useEffect(() => {
    if (highlighted) ref.current?.scrollIntoView({ block: "nearest" })
  }, [highlighted])
  const sourceMember =
    run.plan?.members.find(
      (member) =>
        member.id === message.from ||
        member.id === message.to ||
        Object.prototype.hasOwnProperty.call(message.receipts, member.id)
    ) ?? null
  return (
    <div
      ref={ref}
      data-team-message-id={message.id}
      data-testid={`team-message-${message.id}`}
      className={cn(
        "rounded-lg border bg-card px-2.5 py-2 text-xs",
        highlighted && "ring-2 ring-ring/40"
      )}
    >
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2 text-2xs text-muted-foreground">
        <span className="font-medium text-foreground">
          {displayName(run, message.from)}
        </span>
        <span>→ {displayName(run, message.to)}</span>
        <span className="tabular-nums">
          {new Date(message.at).toLocaleString()}
        </span>
        {message.replyTo ? <span>#{message.replyTo}</span> : null}
        {message.disputeId ? <span>{t("filterDispute")}</span> : null}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm text-foreground">
        {message.body}
      </p>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-2xs text-muted-foreground">
        {Object.entries(message.receipts ?? {}).map(([id, receipt]) => (
          <span
            key={id}
            data-testid={`team-receipt-${message.id}-${id}`}
            title={`${displayName(run, id)}: ${receipt}`}
          >
            {displayName(run, id)}: {t(receiptLabel(receipt))}
          </span>
        ))}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          disabled={busy || !sourceMember}
          data-testid={`team-source-${message.id}`}
          onClick={() =>
            sourceMember &&
            openTeamViewerSource(conversationId, sourceMember.id, message.id)
          }
        >
          {t("source")}
        </Button>
        {message.from === "user" &&
          Object.values(message.receipts).includes("queued") && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              data-testid={`team-recall-${message.id}`}
              onClick={() =>
                void dispatch({ op: "recall", messageId: message.id })
              }
            >
              {t("recall")}
            </Button>
          )}
      </div>
    </div>
  )
}

function receiptLabel(
  receipt: string
):
  | "receiptQueued"
  | "receiptDelivered"
  | "receiptRecalled"
  | "receiptReplied"
  | "receiptFailed" {
  return `receipt${receipt.charAt(0).toUpperCase()}${receipt.slice(1)}` as
    | "receiptQueued"
    | "receiptDelivered"
    | "receiptRecalled"
    | "receiptReplied"
    | "receiptFailed"
}

function TeamEventList({
  run,
  taskId,
}: {
  run: TeamRun
  taskId: string | null
}) {
  const t = useTranslations("TeamViewer")
  const events = (run.events ?? []).filter(
    (event) => !taskId || event.taskId === taskId
  )
  if (!events.length) return null
  return (
    <section data-testid="team-events" className="space-y-1">
      <h4 className="text-2xs font-medium text-muted-foreground">
        {t("filterTools")}
      </h4>
      {events.slice(-20).map((event) => (
        <p
          key={`${event.seq}-${event.at}`}
          className="truncate text-2xs text-muted-foreground"
          title={event.text}
        >
          #{event.seq} {event.text}
        </p>
      ))}
    </section>
  )
}

function TeamTaskList({
  run,
  act,
  busy,
}: {
  run: TeamRun
  act: TeamActionFn
  busy: boolean
}) {
  const t = useTranslations("TeamViewer")
  const dispatch = useTeamAction(act)
  const tasks = run.plan?.tasks ?? []
  if (!tasks.length) return null
  return (
    <section data-testid="team-tasks" className="space-y-1.5">
      <h4 className="text-2xs font-medium text-muted-foreground">
        {t("tasks")}
      </h4>
      {tasks.map((task) => {
        const attempts = (run.attempts ?? []).filter(
          (item) => item.taskId === task.id
        )
        const attempt = attempts[attempts.length - 1] ?? null
        const status = run.tasks?.[task.id] ?? "waiting"
        const acceptAttempt = teamAcceptAttempt(run, task.id, status)
        // 证据只取最后一次执行；新执行失败或仍在运行时不展示旧结果。
        const evidence = attempt?.status === "completed" ? attempt.result : null
        const member = run.plan?.members.find(
          (item) => item.id === (attempt?.memberId ?? task.memberId)
        )
        return (
          <div
            key={task.id}
            className="rounded-lg border bg-card px-2.5 py-2"
            data-testid={`team-task-${task.id}`}
          >
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-2xs text-muted-foreground">
                {task.id}
              </span>
              <span className="min-w-0 truncate text-sm font-medium">
                {task.title}
              </span>
              <span className="text-2xs text-muted-foreground">
                {t(taskStatusKey(status))}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy || !acceptAttempt}
                data-testid={`team-accept-${task.id}`}
                onClick={() =>
                  acceptAttempt &&
                  void dispatch({
                    op: "accept",
                    taskId: task.id,
                    attemptId: acceptAttempt.id,
                  })
                }
              >
                {t("accept")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                data-testid={`team-hold-${task.id}`}
                onClick={() => void dispatch({ op: "hold", taskId: task.id })}
              >
                {t("hold")}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                data-testid={`team-release-${task.id}`}
                onClick={() =>
                  void dispatch({ op: "release", taskId: task.id })
                }
              >
                {t("release")}
              </Button>
              {attempt && /fail|err|uncertain/i.test(attempt.status) ? (
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  data-testid={`team-retry-${task.id}`}
                  onClick={() =>
                    void dispatch({ op: "retry", taskId: task.id })
                  }
                >
                  {t("retry")}
                </Button>
              ) : null}
              {attempt && member && member.candidates.length > 1 ? (
                <ModelSwitch
                  attempt={attempt}
                  member={member}
                  busy={busy}
                  onSwitch={(candidate, confirmCross) =>
                    void dispatch({
                      op: "switch",
                      taskId: task.id,
                      candidate,
                      ...(confirmCross ? { confirmCross: true } : {}),
                    })
                  }
                />
              ) : null}
            </div>
            {evidence ? (
              <p className="mt-1 truncate text-2xs text-muted-foreground">
                {evidence}
              </p>
            ) : null}
          </div>
        )
      })}
    </section>
  )
}

function taskStatusKey(
  status: TeamRun["tasks"][string]
):
  | "statusWaiting"
  | "statusRunning"
  | "statusReview"
  | "statusAccepted"
  | "statusBlocked"
  | "statusHeld" {
  return `status${status.charAt(0).toUpperCase()}${status.slice(1)}` as
    | "statusWaiting"
    | "statusRunning"
    | "statusReview"
    | "statusAccepted"
    | "statusBlocked"
    | "statusHeld"
}

function ModelSwitch({
  attempt,
  member,
  busy,
  onSwitch,
}: {
  attempt: TeamAttempt
  member: TeamMember
  busy: boolean
  onSwitch: (candidate: number, confirmCross: boolean) => void
}) {
  const t = useTranslations("TeamViewer")
  const current =
    attempt.actual?.agent ?? member.candidates[attempt.candidate]?.agent ?? ""
  const [candidate, setCandidate] = useState(attempt.candidate)
  return (
    <span className="inline-flex items-center gap-1">
      <select
        aria-label={t("switchModel")}
        data-testid={`team-model-${attempt.taskId}`}
        value={candidate}
        onChange={(event) => setCandidate(Number(event.target.value))}
        className="h-6 max-w-28 rounded-md border border-input bg-card px-1 text-2xs"
      >
        {member.candidates.map((item, index) => (
          <option key={`${item.agent}-${item.model}-${index}`} value={index}>
            {item.model || item.agent}
          </option>
        ))}
      </select>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={busy}
        data-testid={`team-switch-${attempt.taskId}`}
        onClick={() => {
          const next = member.candidates[candidate]
          const cross = !!next && !!current && next.agent !== current
          if (!cross || window.confirm(t("crossToolConfirm"))) {
            onSwitch(candidate, cross)
          }
        }}
      >
        {t("switchModel")}
      </Button>
    </span>
  )
}

function TeamDisputeList({
  run,
  act,
  busy,
}: {
  run: TeamRun
  act: TeamActionFn
  busy: boolean
}) {
  const t = useTranslations("TeamViewer")
  const dispatch = useTeamAction(act)
  if (!run.disputes?.length) return null
  const verifier =
    run.plan?.members.find((member) => member.id === run.disputes?.[0]?.a) ??
    run.plan?.members[0]
  return (
    <section data-testid="team-disputes" className="space-y-1.5">
      <h4 className="text-2xs font-medium text-muted-foreground">
        {t("filterDispute")}
      </h4>
      {run.disputes.map((dispute) => (
        <div
          key={dispute.id}
          className="rounded-lg border bg-card px-2.5 py-2 text-xs"
        >
          <span className="font-mono text-2xs text-muted-foreground">
            {dispute.id}
          </span>
          <span className="ms-2">{dispute.taskId}</span>
          <div className="mt-1 flex flex-wrap gap-1">
            {verifier ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void dispatch({
                    op: "verify",
                    disputeId: dispute.id,
                    memberId: verifier.id,
                  })
                }
              >
                {t("verify")}
              </Button>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void dispatch({
                  op: "decide",
                  disputeId: dispute.id,
                  decision: dispute.a,
                })
              }
            >
              A
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void dispatch({
                  op: "decide",
                  disputeId: dispute.id,
                  decision: dispute.b,
                })
              }
            >
              B
            </Button>
          </div>
        </div>
      ))}
    </section>
  )
}

function TeamComposer({
  run,
  recipient,
  draft,
  replyTo,
  busy,
  error,
  onDraftChange,
  onReplyToChange,
  act,
}: {
  run: TeamRun
  recipient: string
  draft: string
  replyTo: string | null
  busy: boolean
  error: string | null
  onDraftChange: (value: string) => void
  onReplyToChange: (value: string | null) => void
  act: TeamActionFn
}) {
  const t = useTranslations("TeamViewer")
  const [validation, setValidation] = useState<string | null>(null)
  const members = run.plan?.members ?? []

  const submit = async () => {
    const body = draft.trim()
    if (!body) return
    const destination = resolveRecipient(members, recipient, body)
    if (destination.error) {
      setValidation(t(destination.error))
      return
    }
    setValidation(null)
    try {
      await act({
        op: "send",
        to: destination.to,
        body,
        ...(replyTo ? { replyTo } : {}),
      })
      onDraftChange("")
      onReplyToChange(null)
    } catch (err) {
      toast.error(t("error"), { description: toErrorMessage(err) })
    }
  }

  const shownError = validation ?? error
  return (
    <form
      className="border-t px-4 py-2.5"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      {replyTo ? (
        <div className="mb-1 flex items-center justify-between text-2xs text-muted-foreground">
          <span>
            {t("reply")} #{replyTo}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => onReplyToChange(null)}
          >
            ×
          </Button>
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <textarea
          data-testid="team-composer-input"
          aria-label={t("recipient")}
          aria-invalid={!!shownError}
          value={draft}
          rows={2}
          placeholder={t("placeholder")}
          onChange={(event) => onDraftChange(event.target.value)}
          className="min-h-9 max-h-28 min-w-0 flex-1 resize-y rounded-lg border border-input bg-card px-2.5 py-1.5 text-sm outline-none focus-visible:ring-4 focus-visible:ring-ring/15"
        />
        <Button
          type="submit"
          size="sm"
          disabled={busy || !draft.trim()}
          data-testid="team-composer-send"
        >
          {busy ? t("sending") : t("send")}
        </Button>
      </div>
      <div className="mt-1 flex min-h-4 items-center justify-between gap-2 text-2xs">
        <span className="truncate text-muted-foreground">
          {t("recipient")}:{" "}
          {recipient === "all" ? t("broadcast") : displayName(run, recipient)}
        </span>
        {shownError ? (
          <span className="text-destructive" role="alert">
            {shownError}
          </span>
        ) : null}
      </div>
    </form>
  )
}

function useTeamAction(act: TeamActionFn) {
  const t = useTranslations("TeamViewer")
  return useCallback(
    async (action: TeamAction) => {
      try {
        await act(action)
      } catch (err) {
        toast.error(t("error"), { description: toErrorMessage(err) })
      }
    },
    [act, t]
  )
}

"use client"

import { useState, type FormEvent } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { openTeamViewer } from "@/components/agent-team/viewer"
import { resolveRecipient } from "./recipient"
import type {
  TeamAction,
  TeamPlan,
  TeamRun,
  TeamSnapshot,
} from "@/lib/agent-team-types"

type OnAction = (action: TeamAction) => void | Promise<unknown>

interface TeamCardsProps {
  conversationId: number
  snapshot?: TeamSnapshot
  busy?: boolean
  error?: string | null
  onAction: OnAction
}

function StatusChip({
  status,
}: {
  status: TeamRun["status"] | TeamRun["tasks"][string] | "proposed"
}) {
  const t = useTranslations("TeamPlan")
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-2xs font-medium text-muted-foreground">
      <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
      {t(`status.${status}`)}
    </span>
  )
}

function PlanEditor({
  plan,
  isAdd,
  busy,
  onAction,
}: {
  plan: TeamPlan
  isAdd: boolean
  busy: boolean
  onAction: OnAction
}) {
  const t = useTranslations("TeamPlan")
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const submitAmend = () => {
    try {
      const parsed = JSON.parse(
        text ?? JSON.stringify(plan, null, 2)
      ) as TeamPlan
      if (!Array.isArray(parsed.members) || !Array.isArray(parsed.tasks)) {
        throw new Error("invalid plan")
      }
      setError(null)
      setEditing(false)
      void onAction({ op: "amend", plan: parsed })
    } catch {
      setError(t("invalidPlan"))
    }
  }

  return (
    <section
      data-testid={isAdd ? "team-add-card" : "team-plan-card"}
      className="rounded-2xl border border-border bg-card p-3 shadow-glass"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-heading-sm font-semibold tracking-tight">
            {isAdd ? t("addMembers") : t("proposal")}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{plan.goal}</p>
        </div>
        <StatusChip status={isAdd ? "proposed" : "pending"} />
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
        <div>
          <dt className="text-muted-foreground">{t("members")}</dt>
          <dd className="font-medium tabular-nums">{plan.members.length}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("tasks")}</dt>
          <dd className="font-medium tabular-nums">{plan.tasks.length}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("accessLabel")}</dt>
          <dd className="font-medium">
            {plan.tasks.some((work) => work.access === "write")
              ? t("access.write")
              : t("access.read")}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("dependencyLabel")}</dt>
          <dd className="font-medium tabular-nums">
            {plan.tasks.filter((work) => work.dependsOn.length > 0).length}
          </dd>
        </div>
      </dl>

      <ul className="mt-3 space-y-1.5">
        {plan.members.map((member) => (
          <li
            key={member.id}
            className="flex min-w-0 items-center justify-between gap-2 rounded-lg bg-muted/50 px-2 py-1.5 text-xs"
          >
            <span className="min-w-0 truncate">{member.name}</span>
            <span className="shrink-0 text-muted-foreground">
              {member.candidates[0]?.agent ?? t("unassigned")}
            </span>
          </li>
        ))}
        {plan.members.length === 0 && (
          <li className="text-xs text-muted-foreground">{t("noMembers")}</li>
        )}
      </ul>

      <ul className="mt-2 space-y-1.5">
        {plan.tasks.map((work) => (
          <li key={work.id} className="rounded-lg border border-border p-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium">
                {work.id} · {work.title}
              </span>
              <span className="text-2xs text-muted-foreground">
                {t(`access.${work.access}`)}
              </span>
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">
              <span className="font-medium text-foreground/80">
                {t("promptLabel")}:{" "}
              </span>
              {work.prompt}
            </p>
            {work.dependsOn.length > 0 && (
              <p className="mt-0.5 text-2xs text-muted-foreground">
                {t("dependencyLabel")}: {work.dependsOn.join(", ")}
              </p>
            )}
          </li>
        ))}
        {plan.tasks.length === 0 && (
          <li className="text-xs text-muted-foreground">{t("noTasks")}</li>
        )}
      </ul>

      {editing && (
        <div className="mt-3">
          <label
            className="text-xs font-medium text-foreground/80"
            htmlFor="team-plan-json"
          >
            {t("planJson")}
          </label>
          <textarea
            id="team-plan-json"
            value={text ?? JSON.stringify(plan, null, 2)}
            onChange={(event) => setText(event.target.value)}
            rows={8}
            spellCheck={false}
            className="mt-1.5 w-full rounded-lg border border-input bg-card px-2 py-1.5 font-mono text-xs"
          />
          {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
        </div>
      )}

      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setEditing((value) => !value)
            setText(null)
            setError(null)
          }}
        >
          {editing ? t("cancelAdjust") : t("adjust")}
        </Button>
        {editing ? (
          <Button type="button" size="sm" disabled={busy} onClick={submitAmend}>
            {t("saveAdjust")}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void onAction({ op: "reject" })}
            >
              {isAdd ? t("rejectAdd") : t("reject")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() => void onAction({ op: "approve" })}
            >
              {isAdd ? t("approveAdd") : t("approve")}
            </Button>
          </>
        )}
      </div>
    </section>
  )
}

function DisputeCard({
  run,
  dispute,
  busy,
  onAction,
}: {
  run: TeamRun
  dispute: TeamRun["disputes"][number]
  busy: boolean
  onAction: OnAction
}) {
  const t = useTranslations("TeamPlan")
  // A verifier must be independent of the disputed task's original owner
  // and any prior attempt on that task.
  const owners = new Set([
    run.plan.tasks.find((work) => work.id === dispute.taskId)?.memberId,
    ...run.attempts
      .filter((attempt) => attempt.taskId === dispute.taskId)
      .map((attempt) => attempt.memberId),
  ])
  const verifiers = run.plan.members.filter((member) => !owners.has(member.id))
  const [requestedMemberId, setMemberId] = useState("")
  const memberId = verifiers.some((member) => member.id === requestedMemberId)
    ? requestedMemberId
    : (verifiers[0]?.id ?? "")

  return (
    <li className="rounded-xl border border-border p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-xs">{dispute.taskId}</span>
        {dispute.decision && (
          <span className="text-xs text-muted-foreground">
            {t("adopted", { decision: dispute.decision })}
          </span>
        )}
      </div>
      <dl className="mt-2 grid gap-1.5 text-xs sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">{t("claimA")}</dt>
          <dd className="whitespace-pre-wrap break-words">
            {dispute.a || t("noEvidence")}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t("claimB")}</dt>
          <dd className="whitespace-pre-wrap break-words">
            {dispute.b || t("noEvidence")}
          </dd>
        </div>
      </dl>
      {dispute.verification && (
        <p className="mt-2 text-xs text-muted-foreground">
          {t("verification", { value: dispute.verification })}
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <label
          className="text-xs text-muted-foreground"
          htmlFor={`verify-${dispute.id}`}
        >
          {t("verifier")}
        </label>
        <select
          id={`verify-${dispute.id}`}
          value={memberId}
          onChange={(event) => setMemberId(event.target.value)}
          className="h-7 rounded-lg border border-input bg-card px-2 text-xs"
          disabled={verifiers.length === 0}
        >
          {verifiers.length === 0 && (
            <option value="">{t("noVerifier")}</option>
          )}
          {verifiers.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name}
            </option>
          ))}
        </select>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy || !memberId}
          onClick={() =>
            void onAction({
              op: "verify",
              disputeId: dispute.id,
              memberId,
            })
          }
        >
          {t("verify")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() =>
            void onAction({
              op: "decide",
              disputeId: dispute.id,
              decision: t("needMoreEvidence"),
            })
          }
        >
          {t("needMoreEvidence")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() =>
            void onAction({
              op: "decide",
              disputeId: dispute.id,
              decision: `${t("adoptA")}: ${dispute.a}`,
            })
          }
        >
          {t("adoptA")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={() =>
            void onAction({
              op: "decide",
              disputeId: dispute.id,
              decision: `${t("adoptB")}: ${dispute.b}`,
            })
          }
        >
          {t("adoptB")}
        </Button>
      </div>
    </li>
  )
}

function SendForm({
  run,
  busy,
  onAction,
}: {
  run: TeamRun
  busy: boolean
  onAction: OnAction
}) {
  const t = useTranslations("TeamPlan")
  const [to, setTo] = useState("all")
  const [body, setBody] = useState("")
  const tv = useTranslations("TeamViewer")
  const destination = resolveRecipient(run.plan.members, to, body)

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const text = body.trim()
    if (!text || destination.error) return
    void Promise.resolve(
      onAction({ op: "send", to: destination.to, body: text })
    ).then(
      () => setBody(""),
      () => {}
    )
  }

  return (
    <form onSubmit={submit} className="mt-3 flex flex-wrap items-end gap-2">
      <label className="text-xs text-muted-foreground" htmlFor="team-send-to">
        {t("to")}
      </label>
      <select
        id="team-send-to"
        value={to}
        onChange={(event) => setTo(event.target.value)}
        className="h-7 rounded-lg border border-input bg-card px-2 text-xs"
      >
        <option value="all">{t("all")}</option>
        <option value="lead">{t("lead")}</option>
        {run.plan.members.map((member) => (
          <option key={member.id} value={member.id}>
            {member.name}
          </option>
        ))}
      </select>
      <label className="text-xs text-muted-foreground" htmlFor="team-send-body">
        {t("body")}
      </label>
      <input
        id="team-send-body"
        value={body}
        onChange={(event) => setBody(event.target.value)}
        className="h-7 min-w-40 flex-1 rounded-lg border border-input bg-card px-2 text-xs"
      />
      <Button
        type="submit"
        size="sm"
        disabled={busy || !!destination.error || body.trim().length === 0}
      >
        {t("send")}
      </Button>
      {destination.error && (
        <span role="alert" className="text-xs text-destructive">
          {tv(destination.error)}
        </span>
      )}
    </form>
  )
}

export function TeamCards({
  conversationId,
  snapshot,
  busy = false,
  error = null,
  onAction,
}: TeamCardsProps) {
  const t = useTranslations("TeamPlan")
  const run = snapshot?.run
  if (!snapshot || !run) return null

  const isPending = run.status === "pending"
  const proposal = isPending ? (run.proposed ?? run.plan) : run.proposed
  const currentPlan = run.plan

  return (
    <div data-testid="team-cards" className="flex flex-col gap-2">
      {proposal && (
        <PlanEditor
          plan={proposal}
          isAdd={!isPending}
          busy={busy}
          onAction={onAction}
        />
      )}

      <section
        data-testid="team-run-card"
        className="rounded-2xl border border-border bg-card p-3 shadow-glass"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-heading-sm font-semibold tracking-tight">
              {t("title")}
            </h3>
            <StatusChip status={run.status} />
            <span className="text-2xs text-muted-foreground">
              v{run.revision} · {currentPlan.members.length} {t("members")} ·{" "}
              {currentPlan.tasks.length} {t("tasks")}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => openTeamViewer(conversationId)}
            >
              {t("viewTeam")}
            </Button>
            {run.status === "running" && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void onAction({ op: "pause" })}
              >
                {t("pause")}
              </Button>
            )}
            {run.status === "paused" && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => void onAction({ op: "resume" })}
              >
                {t("resume")}
              </Button>
            )}
            {(isPending ||
              run.status === "running" ||
              run.status === "paused") && (
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t("cancelConfirm"))) {
                    void onAction({ op: "cancel" })
                  }
                }}
              >
                {t("cancelRun")}
              </Button>
            )}
          </div>
        </div>

        {busy && (
          <p className="mt-2 text-xs text-muted-foreground">{t("busy")}</p>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {t("error", { error })}
          </p>
        )}

        <div className="mt-3 flex flex-wrap gap-1.5">
          {currentPlan.members.map((member) => (
            <Button
              key={member.id}
              type="button"
              size="sm"
              variant="outline"
              onClick={() => openTeamViewer(conversationId, member.id)}
            >
              {t("viewMember", { name: member.name })}
            </Button>
          ))}
        </div>

        <h4 className="mt-3 text-xs font-medium text-muted-foreground">
          {t("taskStatus")}
        </h4>
        <ul className="mt-1.5 space-y-1.5">
          {currentPlan.tasks.map((work) => {
            const status = run.tasks[work.id] ?? "waiting"
            const attempts = run.attempts.filter(
              (attempt) => attempt.taskId === work.id
            )
            const latest = attempts[attempts.length - 1]
            const completed = [...attempts]
              .reverse()
              .find((attempt) => attempt.status === "completed")
            return (
              <li
                key={work.id}
                data-testid={`team-task-${work.id}`}
                className="rounded-xl bg-muted/50 p-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-xs font-medium">
                    {work.title}
                  </span>
                  <StatusChip status={status} />
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy || status !== "review" || !completed}
                    onClick={() =>
                      completed &&
                      void onAction({
                        op: "accept",
                        taskId: work.id,
                        attemptId: completed.id,
                      })
                    }
                  >
                    {t("accept")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy || status === "held"}
                    onClick={() =>
                      void onAction({ op: "hold", taskId: work.id })
                    }
                  >
                    {t("hold")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={busy || status !== "held"}
                    onClick={() =>
                      void onAction({ op: "release", taskId: work.id })
                    }
                  >
                    {t("release")}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={
                      busy ||
                      status !== "blocked" ||
                      latest?.status === "uncertain" ||
                      run.status === "canceled"
                    }
                    onClick={() =>
                      void onAction({ op: "retry", taskId: work.id })
                    }
                  >
                    {t("retry")}
                  </Button>
                  {latest?.status === "uncertain" && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        if (
                          window.confirm(
                            t("confirmStoppedPrompt", { id: latest.id })
                          )
                        ) {
                          void onAction({
                            op: "confirmStopped",
                            taskId: work.id,
                            attemptId: latest.id,
                          })
                        }
                      }}
                    >
                      {t("confirmStopped")}
                    </Button>
                  )}
                  {attempts.map((attempt) => (
                    <Button
                      key={attempt.id}
                      type="button"
                      size="xs"
                      variant="link"
                      onClick={() =>
                        openTeamViewer(conversationId, attempt.memberId, null, {
                          runId: run.id,
                          attemptId: attempt.id,
                        })
                      }
                    >
                      {t("viewMember", {
                        name:
                          currentPlan.members.find(
                            (member) => member.id === attempt.memberId
                          )?.name ?? attempt.memberId,
                      })}
                    </Button>
                  ))}
                </div>
                <div className="mt-1 text-xs text-muted-foreground">
                  {t("evidence")}:{" "}
                  {attempts
                    .map((attempt) => attempt.result)
                    .filter(Boolean)
                    .join(" · ") || t("noEvidence")}
                </div>
              </li>
            )
          })}
        </ul>

        <h4 className="mt-3 text-xs font-medium text-muted-foreground">
          {t("disputes")}
        </h4>
        {run.disputes.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("noDisputes")}
          </p>
        ) : (
          <ul className="mt-1.5 space-y-1.5">
            {run.disputes.map((dispute) => (
              <DisputeCard
                key={dispute.id}
                run={run}
                dispute={dispute}
                busy={busy}
                onAction={onAction}
              />
            ))}
          </ul>
        )}

        <h4 className="mt-3 text-xs font-medium text-muted-foreground">
          {t("messages")}
        </h4>
        {run.messages.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">
            {t("noMessages")}
          </p>
        ) : (
          <ul className="mt-1.5 space-y-1.5">
            {run.messages.map((message) => (
              <li
                key={message.id}
                className="rounded-xl border border-border p-2"
              >
                <div className="text-2xs text-muted-foreground">
                  {message.from} → {message.to}
                </div>
                <p className="mt-0.5 whitespace-pre-wrap break-words text-xs">
                  {message.body}
                </p>
                <div className="mt-1 text-2xs text-muted-foreground">
                  {t("receipts")}:{" "}
                  {Object.entries(message.receipts)
                    .map(
                      ([member, receipt]) =>
                        `${member}: ${t(`receipt.${receipt}`)}`
                    )
                    .join(" · ")}
                </div>
              </li>
            ))}
          </ul>
        )}

        <h4 className="mt-3 text-xs font-medium text-muted-foreground">
          {t("events")}
        </h4>
        {run.events.length === 0 ? (
          <p className="mt-1 text-xs text-muted-foreground">{t("noEvents")}</p>
        ) : (
          <ol className="mt-1.5 space-y-0.5 text-xs text-muted-foreground">
            {run.events.slice(-6).map((event) => (
              <li key={event.seq} className="flex gap-2 tabular-nums">
                <span>#{event.seq}</span>
                <span className="min-w-0">{event.text}</span>
              </li>
            ))}
          </ol>
        )}

        <SendForm run={run} busy={busy} onAction={onAction} />
      </section>
    </div>
  )
}

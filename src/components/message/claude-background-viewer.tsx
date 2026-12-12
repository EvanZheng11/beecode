"use client"

/**
 * Claude Code 后台 Agent / Workflow 的详情抽屉。
 *
 * 后台任务的过程不在父会话的实时流里，而是由后端按需从磁盘读出来（见
 * `getClaudeSubagentTranscript` / `getClaudeWorkflowRun`）。agent 模式画一个 agent
 * 的时间线；workflow 模式左侧按阶段列出 agents，右侧画选中 agent 的时间线，
 * 结束后多一个「结果」页签。
 *
 * 时间线不另写一套：把后端返回的 `tool_calls` / `timeline` 挂在一个
 * `toolName: "agent"` 的 part 上，交给 Agent 卡片现成的 `useAgentCallModel` +
 * `agentChildParts` 渲染，和 `AgentCallSessionDialog` 同一条路径。
 */

import { useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { BotIcon, Loader2, WorkflowIcon } from "lucide-react"

import { ContentPartsRenderer } from "@/components/message/content-parts-renderer"
import type { SessionViewerRequest } from "@/components/message/session-viewer-host-context"
import {
  useClaudeAgentTranscript,
  useClaudeWorkflowRun,
} from "@/components/message/use-claude-background"
import {
  agentChildParts,
  useAgentCallModel,
} from "@/components/message/use-agent-call-model"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { SidePanelResizeHandle } from "@/components/ui/side-panel-resize"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import type {
  AgentToolCall,
  AgentTranscriptEntry,
  ClaudeWorkflowAgent,
  ClaudeWorkflowAgentStatus,
} from "@/lib/types"
import { cn } from "@/lib/utils"

export type ClaudeBackgroundRequest = Extract<
  SessionViewerRequest,
  { kind: "claudeBackground" }
>

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  request: ClaudeBackgroundRequest
}

export function ClaudeBackgroundViewer({ open, onOpenChange, request }: Props) {
  const t = useTranslations("ClaudeBackgroundViewer")
  const panelRef = useRef<HTMLDivElement>(null)
  // 抽屉是状态开关而不是路由：不压一条历史记录，返回手势会卸掉整页。
  useHistoryBackDismiss(open, () => onOpenChange(false))

  const isAgent = request.mode === "agent"
  const kindLabel = isAgent ? t("agentTitle") : t("workflowTitle")
  const resetKey = isAgent
    ? `agent:${request.agentId}:${request.runId ?? ""}`
    : `workflow:${request.workflowId}`
  const Icon = isAgent ? BotIcon : WorkflowIcon

  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent
        ref={panelRef}
        closeButtonClassName="top-2.5 right-3"
        className={SIDE_PANEL_CONTENT_CLASS}
      >
        <SidePanelResizeHandle
          panelRef={panelRef}
          open={open}
          resetKey={resetKey}
        />
        <DrawerTitle className="sr-only">{kindLabel}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {request.title}
        </DrawerDescription>

        <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 pr-12">
          <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium" dir="auto">
              {request.title}
            </span>
            <span className="truncate text-xs text-muted-foreground">
              {kindLabel}
            </span>
          </div>
        </header>

        {/* 只在打开时挂载内容：关闭即停止轮询，重新打开从头读。 */}
        {open ? (
          request.mode === "agent" ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 [overflow-anchor:none]">
              <AgentTranscriptView
                conversationId={request.conversationId}
                agentId={request.agentId}
                runId={request.runId ?? null}
              />
            </div>
          ) : (
            <WorkflowView
              conversationId={request.conversationId}
              workflowId={request.workflowId}
            />
          )
        ) : null}
      </DrawerContent>
    </Drawer>
  )
}

function StatusBadge({ status }: { status: ClaudeWorkflowAgentStatus }) {
  const t = useTranslations("ClaudeBackgroundViewer")
  const tone: Record<ClaudeWorkflowAgentStatus, string> = {
    running: "bg-tone-info/12 text-tone-info",
    completed: "bg-tone-success/12 text-tone-success",
    unknown: "bg-muted text-muted-foreground",
  }
  return (
    <Badge variant="secondary" className={cn("shrink-0", tone[status])}>
      {t(status)}
    </Badge>
  )
}

function LoadError({
  message,
  onRetry,
}: {
  message: string | null
  onRetry: () => void
}) {
  const t = useTranslations("ClaudeBackgroundViewer")
  return (
    <div role="alert" className="flex flex-col items-start gap-2 text-sm">
      <span className="text-destructive">{t("loadFailed")}</span>
      {message ? (
        <pre className="max-w-full whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
          {message}
        </pre>
      ) : null}
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  )
}

/** 一个 agent 的时间线：状态行、「加载更早」、时间线本体。 */
function AgentTranscriptView({
  conversationId,
  agentId,
  runId,
}: {
  conversationId: string
  agentId: string
  runId: string | null
}) {
  const t = useTranslations("ClaudeBackgroundViewer")
  const s = useClaudeAgentTranscript({ conversationId, agentId, runId })
  const { latest } = s

  if (!latest) {
    return s.error ? (
      <LoadError message={s.error} onRetry={s.retry} />
    ) : (
      <p className="text-xs text-muted-foreground">{t("loading")}</p>
    )
  }

  const subtitle = [latest.agent_type, latest.description, latest.model]
    .filter(Boolean)
    .join(" · ")

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <StatusBadge status={latest.finished ? "completed" : "running"} />
        {!latest.finished ? (
          <Loader2
            aria-hidden
            data-testid="claude-background-live"
            className="size-3.5 shrink-0 animate-spin text-muted-foreground"
          />
        ) : null}
        {subtitle ? (
          <span
            className="min-w-0 truncate text-xs text-muted-foreground"
            dir="auto"
          >
            {subtitle}
          </span>
        ) : null}
      </div>

      {s.hasEarlier ? (
        <div className="flex flex-col items-start gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={s.earlierLoading}
            onClick={() => void s.loadEarlier()}
          >
            {s.earlierLoading ? (
              <Loader2 aria-hidden className="animate-spin" />
            ) : null}
            {t("loadEarlier")}
          </Button>
          {s.earlierError ? (
            <span role="alert" className="text-xs text-destructive">
              {t("loadFailed")}：{s.earlierError}
            </span>
          ) : null}
        </div>
      ) : null}

      <ClaudeTimeline
        agentId={agentId}
        agentType={latest.agent_type}
        description={latest.description}
        model={latest.model}
        finished={latest.finished}
        toolCalls={s.merged.toolCalls}
        timeline={s.merged.timeline}
      />
    </div>
  )
}

function ClaudeTimeline({
  agentId,
  agentType,
  description,
  model,
  finished,
  toolCalls,
  timeline,
}: {
  agentId: string
  agentType: string | null
  description: string | null
  model: string | null
  finished: boolean
  toolCalls: AgentToolCall[]
  timeline: AgentTranscriptEntry[]
}) {
  const t = useTranslations("ClaudeBackgroundViewer")
  const part = useMemo<AdaptedToolCallPart>(
    () => ({
      type: "tool-call",
      toolCallId: `claude-background-${agentId}`,
      toolName: "agent",
      input: JSON.stringify({
        ...(agentType ? { subagent_type: agentType } : {}),
        ...(description ? { description } : {}),
        ...(model ? { model } : {}),
      }),
      state: finished ? "output-available" : "input-available",
      output: null,
      agentStats: { tool_calls: toolCalls, timeline },
      agentTranscript: timeline,
    }),
    [agentId, agentType, description, model, finished, toolCalls, timeline]
  )
  const m = useAgentCallModel(part)
  const parts = useMemo(
    () =>
      agentChildParts({
        piSubagentParts: m.piSubagentParts,
        hasTimeline: m.hasTimeline,
        transcript: m.transcript,
        adaptedToolCalls: m.adaptedToolCalls,
        isRunning: m.isRunning,
      }),
    [
      m.piSubagentParts,
      m.hasTimeline,
      m.transcript,
      m.adaptedToolCalls,
      m.isRunning,
    ]
  )

  if (parts.length === 0) {
    return <p className="text-xs text-muted-foreground">{t("empty")}</p>
  }
  return (
    <div className="flex flex-col gap-2">
      <ContentPartsRenderer
        parts={parts}
        role="assistant"
        isStreaming={m.isRunning}
      />
    </div>
  )
}

interface PhaseGroup {
  key: string
  label: string | null
  agents: ClaudeWorkflowAgent[]
}

/** 按 `phases` 的顺序分组；不在 `phases` 里的阶段排在后面，没有阶段的排最后。 */
function groupByPhase(
  phases: string[],
  agents: ClaudeWorkflowAgent[]
): PhaseGroup[] {
  const order = [...phases]
  for (const agent of agents) {
    if (agent.phase && !order.includes(agent.phase)) order.push(agent.phase)
  }
  const groups: PhaseGroup[] = order.map((phase) => ({
    key: `phase:${phase}`,
    label: phase,
    agents: agents.filter((agent) => agent.phase === phase),
  }))
  groups.push({
    key: "phase:none",
    label: null,
    agents: agents.filter((agent) => !agent.phase),
  })
  return groups.filter((group) => group.agents.length > 0)
}

function WorkflowView({
  conversationId,
  workflowId,
}: {
  conversationId: string
  workflowId: string
}) {
  const t = useTranslations("ClaudeBackgroundViewer")
  const s = useClaudeWorkflowRun({ conversationId, id: workflowId })
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [tab, setTab] = useState("process")
  const { run } = s
  const groups = useMemo(
    () => groupByPhase(run?.phases ?? [], s.agents),
    [run?.phases, s.agents]
  )

  if (!run) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {s.error ? (
          <LoadError message={s.error} onRetry={s.retry} />
        ) : (
          <p className="text-xs text-muted-foreground">{t("loading")}</p>
        )}
      </div>
    )
  }

  const selected =
    s.agents.find((agent) => agent.agent_id === selectedId) ?? null

  return (
    <div className="flex min-h-0 flex-1">
      <aside
        aria-label={t("agentListLabel")}
        className="flex w-56 shrink-0 flex-col overflow-y-auto border-r border-border"
      >
        <div className="flex flex-col gap-1 px-3 py-3">
          <div className="flex items-center gap-2">
            <StatusBadge status={run.finished ? "completed" : "running"} />
            {!run.finished ? (
              <Loader2
                aria-hidden
                data-testid="claude-background-live"
                className="size-3.5 shrink-0 animate-spin text-muted-foreground"
              />
            ) : null}
          </div>
          {run.summary ? (
            <p
              className="line-clamp-3 text-xs text-muted-foreground"
              dir="auto"
            >
              {run.summary}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">
            {t("agentCount", {
              loaded: s.agents.length,
              total: run.total_agents,
            })}
          </p>
        </div>

        {groups.map((group) => (
          <section key={group.key}>
            <h3
              className="px-3 pb-1 pt-2 text-xs font-medium text-muted-foreground"
              dir="auto"
            >
              {group.label ?? t("noPhase")}
            </h3>
            <ul className="flex flex-col gap-0.5 px-1.5">
              {group.agents.map((agent) => (
                <li key={agent.agent_id}>
                  <button
                    type="button"
                    aria-pressed={agent.agent_id === selectedId}
                    onClick={() => setSelectedId(agent.agent_id)}
                    className={cn(
                      "flex w-full flex-col gap-1 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-muted/60",
                      agent.agent_id === selectedId && "bg-muted"
                    )}
                  >
                    <span className="flex items-center gap-2">
                      <span
                        className="min-w-0 flex-1 truncate font-medium"
                        dir="auto"
                      >
                        {agent.label ?? agent.agent_id}
                      </span>
                      <StatusBadge status={agent.status} />
                    </span>
                    {agent.model ? (
                      <span className="truncate text-xs text-muted-foreground">
                        {agent.model}
                      </span>
                    ) : null}
                    {agent.result_summary ? (
                      <span
                        className="line-clamp-2 text-xs text-muted-foreground"
                        dir="auto"
                      >
                        {agent.result_summary}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ))}

        {s.agents.length < run.total_agents ? (
          <div className="flex flex-col items-start gap-1 px-3 py-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={s.moreLoading}
              onClick={() => void s.loadMore()}
            >
              {s.moreLoading ? (
                <Loader2 aria-hidden className="animate-spin" />
              ) : null}
              {t("loadMore")}
            </Button>
            {s.moreError ? (
              <span role="alert" className="text-xs text-destructive">
                {t("loadFailed")}：{s.moreError}
              </span>
            ) : null}
          </div>
        ) : null}
      </aside>

      <Tabs value={tab} onValueChange={setTab} className="min-w-0 flex-1 gap-0">
        {run.finished ? (
          <TabsList variant="line" className="mx-4 mt-2">
            <TabsTrigger value="process">{t("tabProcess")}</TabsTrigger>
            <TabsTrigger value="result">{t("tabResult")}</TabsTrigger>
          </TabsList>
        ) : null}
        <TabsContent
          value="process"
          className="min-h-0 overflow-y-auto px-4 py-3 [overflow-anchor:none]"
        >
          {selected ? (
            <AgentTranscriptView
              key={`${selected.agent_id}:${run.run_id}`}
              conversationId={conversationId}
              agentId={selected.agent_id}
              runId={run.run_id}
            />
          ) : (
            <p className="text-xs text-muted-foreground">{t("selectAgent")}</p>
          )}
        </TabsContent>
        {run.finished ? (
          <TabsContent
            value="result"
            className="min-h-0 overflow-y-auto px-4 py-3"
          >
            {run.result ? (
              <div className="flex flex-col gap-2">
                <pre
                  className="whitespace-pre-wrap break-words font-mono text-xs"
                  dir="auto"
                >
                  {run.result}
                </pre>
                {run.result_truncated ? (
                  <p className="text-xs text-muted-foreground">
                    {t("resultTruncated")}
                  </p>
                ) : null}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{t("empty")}</p>
            )}
          </TabsContent>
        ) : null}
      </Tabs>
    </div>
  )
}

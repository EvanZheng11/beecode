"use client"

/**
 * 智能体自带子智能体的实时查看抽屉。
 *
 * Claude Code 的 Agent/Task、OpenCode 的 subagent、pi 的 subagent 等不会给
 * 子智能体单独开一个可打开的会话：子智能体的正文、思考和工具调用随父会话的实时
 * 流到达，挂在发起它的那张工具卡片上（`agent_transcript` / `agent_stats` /
 * `_meta.piSubagent`）。这个抽屉把同一份内容放大显示。`part` 由宿主每次渲染时
 * 按发起调用的 ID 重新取最新的一份，所以子智能体还在跑时内容实时更新，不需要
 * 轮询磁盘。
 *
 * 外观与另外两个会话抽屉一致：非模态的右侧抽屉，可拖宽，重新打开回到默认宽度。
 */

import { useMemo, useRef } from "react"
import { useTranslations } from "next-intl"
import { BotIcon, Loader2 } from "lucide-react"

import { MessageResponse } from "@/components/ai-elements/message"
import { ContentPartsRenderer } from "@/components/message/content-parts-renderer"
import {
  agentChildParts,
  useAgentCallModel,
} from "@/components/message/use-agent-call-model"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { SidePanelResizeHandle } from "@/components/ui/side-panel-resize"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import { toolStepKind } from "@/lib/activity/describe-tool-call"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { parseCollabToolInput, shortAgentId } from "@/lib/collab-tool"

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 发起子智能体的那次工具调用，宿主每次渲染都传最新的一份。 */
  part: AdaptedToolCallPart
}

export function AgentCallSessionDialog({ open, onOpenChange, part }: Props) {
  const t = useTranslations("Folder.chat.contentParts")
  const panelRef = useRef<HTMLDivElement>(null)
  // 抽屉是状态开关而不是路由：不压一条历史记录，返回手势会卸掉整页。
  useHistoryBackDismiss(open, () => onOpenChange(false))

  const m = useAgentCallModel(part)
  const agents = useMemo(
    () =>
      toolStepKind(part) === "collab-agent"
        ? parseCollabToolInput(part.input)?.agents
        : undefined,
    [part]
  )
  const live = m.isRunning || m.isLiveBackgroundLaunch || m.outcomeBackground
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
  const prompt = m.prompt?.trim() || null
  // 结果：pi 的结果已在时间线最后；后台子智能体只取通知里的结果。
  const output = live
    ? null
    : m.piSubagent
      ? null
      : m.backgroundLifecycle
        ? m.backgroundLifecycle.result
        : m.taskOutcome
          ? null
          : (part.output ?? null)
  const errorText = m.isError ? (part.errorText ?? null) : m.outcomeError
  const subtitle = [m.subagentType ? m.description : null, m.model, m.effort]
    .filter(Boolean)
    .join(" · ")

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
          resetKey={part.toolCallId}
        />
        <DrawerTitle className="sr-only">{t("agentSessionTitle")}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {t("agentSessionTitle")}
        </DrawerDescription>

        <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 pr-12">
          <BotIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium" dir="auto">
              {m.subagentType ?? m.title}
            </span>
            {subtitle ? (
              <span
                className="truncate text-xs text-muted-foreground"
                dir="auto"
              >
                {subtitle}
              </span>
            ) : null}
          </div>
          {live ? (
            <Loader2
              aria-hidden
              data-testid="agent-call-session-live"
              className="ml-auto size-3.5 shrink-0 animate-spin text-muted-foreground"
            />
          ) : null}
        </header>

        {open ? (
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3 [overflow-anchor:none]">
            <div className="flex flex-col gap-4">
              {prompt ? (
                <div className="rounded-lg bg-muted/50 px-3 py-2 text-sm">
                  <div className="prose prose-sm dark:prose-invert max-w-none">
                    <MessageResponse>{prompt}</MessageResponse>
                  </div>
                </div>
              ) : null}
              {agents?.map(({ threadId, status, message }) => (
                <section key={threadId} className="min-w-0 space-y-1">
                  <div className="break-words text-xs text-muted-foreground">
                    <span title={threadId}>#{shortAgentId(threadId)}</span>
                    {status ? ` · ${status}` : null}
                  </div>
                  {message ? (
                    <MessageResponse>{message}</MessageResponse>
                  ) : null}
                </section>
              ))}
              {parts.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <ContentPartsRenderer
                    parts={parts}
                    role="assistant"
                    isStreaming={m.isRunning}
                  />
                </div>
              ) : !agents?.length && !output && !errorText ? (
                <p className="text-xs text-muted-foreground">
                  {t("agentSessionEmpty")}
                </p>
              ) : null}
              {errorText ? (
                <pre
                  role="alert"
                  className="whitespace-pre-wrap break-words rounded-lg bg-destructive/10 px-3 py-2 font-mono text-xs text-destructive"
                >
                  {errorText}
                </pre>
              ) : null}
              {output && !m.isError ? (
                <div className="prose prose-sm dark:prose-invert max-w-none text-sm">
                  <MessageResponse>{output}</MessageResponse>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </DrawerContent>
    </Drawer>
  )
}

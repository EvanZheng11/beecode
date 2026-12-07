"use client"

/**
 * Viewer for a delegated sub-agent's full conversation.
 *
 * Opens from a delegation row's "Open conversation". The whole read-only
 * streaming surface — the shared `MessageListView`, the live bridge into the
 * runtime session, and the child's blocking prompts (permission /
 * ask_user_question / plan approval, answered through the CHILD connection
 * id) — lives in `LiveTranscriptView`; this file only owns the Drawer chrome
 * and header. No attach lifecycle here: delegation children are attached by
 * the delegation provider for the parent's row, and the connection
 * registration outlives this drawer.
 *
 * A side drawer rather than a modal dialog, for two reasons:
 *
 *  - It is consulted WHILE working in the conversation that spawned the child.
 *    The wrapper's non-modal default keeps the thread behind it readable and
 *    clickable, and its `disablePointerDismissal` default keeps that from
 *    costing the drawer its life on the first click.
 *  - It nests into itself. The transcript it renders contains that child's own
 *    `delegate_to_agent` cards, each with its own "查看会话" — so a grandchild
 *    viewer mounts INSIDE this one's React tree and Base UI stacks it (parent
 *    scales back, its content fades, Escape unwinds one layer at a time).
 *    A modal dialog has no such stack: the second one simply buried the first.
 *
 * 子智能体任务到终态（完成 / 失败 / 取消）后，标题栏会出现「通知主智能体」按钮：
 * 主智能体此时往往在等下一轮 `get_delegation_status` 轮询，点一下即可让它立刻
 * 处理该子任务的结果。
 */

import { type ReactNode, useRef, useState } from "react"
import { Bell, Check, Loader2 } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  DelegationIdentityAvatar,
  DelegationIdentityName,
} from "@/components/message/delegation-identity"
import {
  LiveTranscriptView,
  useConnectionStateById,
} from "@/components/message/live-transcript-view"
import { pickModelFromTurns } from "@/components/conversations/active-session-details"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { SidePanelResizeHandle } from "@/components/ui/side-panel-resize"
import { useConversationDetail } from "@/hooks/use-conversation-detail"
import type { DelegationIdentity } from "@/hooks/use-delegation-card-model"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import { useModelLabels } from "@/hooks/use-model-labels"
import { notifyDelegationCompletion } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { isModelConfigOption } from "@/lib/model-config-groups"
import type { SessionConfigOptionInfo } from "@/lib/types"

function selectedLabel(option: SessionConfigOptionInfo | undefined) {
  if (option?.kind.type !== "select") return null
  const { current_value, options } = option.kind
  return (
    options.find((item) => item.value === current_value)?.name ||
    current_value ||
    null
  )
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  childConversationId: number
  childConnectionId: string | null
  /** Who ran the task — titles the drawer; its agent drives the transcript. */
  identity: DelegationIdentity
  /**
   * The parent's `delegate_to_agent` task text — the child's kickoff prompt,
   * known synchronously in the card. Surfaced so the kickoff user turn can be
   * shown immediately while the child's persisted transcript still lags the
   * live stream (the agent CLI writes its JSONL asynchronously).
   */
  kickoffTask?: string | null
  /** Drawn at the header's end, before the close button (a way out of the
   *  drawer, such as opening the conversation as a tab). */
  headerActions?: ReactNode
}

export function SubAgentSessionDialog({
  open,
  onOpenChange,
  childConversationId,
  childConnectionId,
  identity,
  kickoffTask,
  headerActions,
}: Props) {
  const t = useTranslations("Folder.chat.delegation")
  // 弹框宽度只在本次打开期间临时生效：每次打开（或换一个子会话）都回到
  // `SIDE_PANEL_CONTENT_CLASS` 的响应式默认宽度，不做持久化。
  const panelRef = useRef<HTMLDivElement>(null)
  // The drawer is a state toggle, not a route: without a history entry behind
  // it, the back gesture unloads the whole page instead of closing the panel.
  useHistoryBackDismiss(open, () => onOpenChange(false))

  // 子任务是否已到终态、以及它的 broker 任务 id，都取自子会话的持久化摘要
  //（`delegation_call_id` 即卡片模型 meta 里的 `task_id`）。这份详情由下方
  // `LiveTranscriptView` 在打开时拉取，这里只是读同一份运行时缓存，因此传
  // `enabled: false` 不再重复请求。
  const { detail } = useConversationDetail(childConversationId, {
    enabled: false,
  })
  const taskId = detail?.summary.delegation_call_id ?? null
  const connection = useConnectionStateById(open ? childConnectionId : null)
  const modelLabel = useModelLabels(connection?.agentType ?? identity.agentType)
  // 只读子会话实际返回的配置，不使用助手当前的默认配置替代运行值。
  const configOptions = connection?.configOptions ?? []
  const effortOption = configOptions.find(
    (option) =>
      option.category === "thought_level" ||
      ["reasoning_effort", "thought_level", "thinking", "effort"].includes(
        option.id
      )
  )
  const modelOption =
    configOptions.find((option) => option.id === "model") ??
    configOptions.find(
      (option) => option !== effortOption && isModelConfigOption(option)
    )
  const model =
    selectedLabel(modelOption) ??
    modelLabel(pickModelFromTurns(detail?.turns ?? []) ?? detail?.summary.model)
  const runtimeLabel = [model, selectedLabel(effortOption)]
    .filter(Boolean)
    .join(" · ")
  // 按钮只看 task id，不看本地状态：详情只在打开弹框时拉一次（结束后刻意不
  // 重拉，避免和转录文件写入抢时序），所以「开着弹框看它跑完」这个最常见场景
  // 里，本地 status 会一直停在 in_progress。真正的状态由后端判定——任务还在
  // 跑时 `notify_delegation_completion` 会返回「task is still running」，这里
  // 只需把它当成提示而不是错误。

  // 「已通知」只在本次弹框实例内记着，不落存储：重新打开时靠上面的终态判定
  // 重新给按钮（模型与后端都没有「已通知」标记可读）。按 task id 记而不是布尔值——
  // 同一个弹框实例会在查看另一张卡片时直接换掉子会话。
  const [notifiedTaskId, setNotifiedTaskId] = useState<string | null>(null)
  const [pendingTaskId, setPendingTaskId] = useState<string | null>(null)
  const notified = taskId !== null && notifiedTaskId === taskId
  const notifying = taskId !== null && pendingTaskId === taskId

  const handleNotify = async () => {
    if (!taskId || notifying || notified) return
    setPendingTaskId(taskId)
    try {
      const result = await notifyDelegationCompletion(taskId)
      if (result.notified) {
        setNotifiedTaskId(taskId)
        toast.success(t("notifyMainAgentDone"))
      } else if (result.message === "already notified") {
        // 之前已通知过：同样按「已通知」处理，不当作错误提示。
        setNotifiedTaskId(taskId)
      } else {
        toast.error(result.message || t("notifyMainAgentFailed"))
      }
    } catch (err) {
      toast.error(toErrorMessage(err))
    } finally {
      setPendingTaskId(null)
    }
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange} swipeDirection="right">
      {/* An x-axis drawer is already `inset-y-0`, so the old dialog's explicit
          height goes away; the width comes from the shared side-panel shape so
          this stacks flush with whatever it opened over. */}
      <DrawerContent
        ref={panelRef}
        closeButtonClassName="top-2.5 right-3"
        className={SIDE_PANEL_CONTENT_CLASS}
      >
        <SidePanelResizeHandle
          panelRef={panelRef}
          open={open}
          resetKey={childConversationId}
        />
        <DrawerTitle className="sr-only">{t("detailTitle")}</DrawerTitle>
        <DrawerDescription className="sr-only">
          {t("detailDescription")}
        </DrawerDescription>
        {open ? (
          <div className="flex h-full min-h-0 flex-col">
            {/* `px-4` and not `px-5`: the transcript below insets its rows by
                16px, so anything else here leaves the header's icon hanging off
                the column it titles. `pr-12` clears the close button. */}
            <div className="flex items-center gap-3 border-b border-border px-4 py-2.5 pr-12">
              <DelegationIdentityAvatar identity={identity} size="header" />
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <DelegationIdentityName
                  identity={identity}
                  className="min-w-0 truncate text-sm font-semibold text-foreground"
                />
                {runtimeLabel && (
                  <span
                    className="min-w-0 truncate text-xs text-muted-foreground"
                    title={runtimeLabel}
                  >
                    {runtimeLabel}
                  </span>
                )}
              </div>
              {taskId ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleNotify()}
                  disabled={notifying || notified}
                  title={t("notifyMainAgentHint")}
                  className="shrink-0 text-muted-foreground"
                >
                  {notified ? (
                    <Check />
                  ) : notifying ? (
                    <Loader2 className="animate-spin" />
                  ) : (
                    <Bell />
                  )}
                  {notified
                    ? t("notifyMainAgentNotified")
                    : t("notifyMainAgent")}
                </Button>
              ) : null}
              {headerActions}
            </div>
            <LiveTranscriptView
              conversationId={childConversationId}
              connectionId={childConnectionId}
              agentType={identity.agentType}
              kickoffText={kickoffTask}
            />
          </div>
        ) : null}
      </DrawerContent>
    </Drawer>
  )
}

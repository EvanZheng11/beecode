"use client"

/**
 * Owns the transcript's side-panel viewers — the "查看会话" drawers and the
 * file viewer — ABOVE the virtual list.
 *
 * The rows that offer those viewers — the delegation row for a
 * `delegate_to_agent` call, the sub-agent row for a grok `spawn_subagent` —
 * render inside `VirtualizedMessageThread`'s rows. Holding the viewer's open
 * state and rendering the drawer there would mean scrolling the row out of
 * virtua's buffer unmounts it and takes the open drawer down with it. Hoisting
 * the state and the drawer to `MessageListView` (which renders the
 * virtualizer, not a row inside it) is what decouples the two.
 *
 * Nesting is unaffected: the viewer's own transcript renders another
 * `MessageListView`, which provides its own host, so a grandchild viewer still
 * mounts inside the parent drawer's React tree and Base UI still stacks it.
 *
 * ONE request slot, not one per kind. Two viewers open at the same level would
 * be same-width siblings with no stacking relationship between them — one
 * flatly covering the other, which reads as a glitch. Opening a second viewer
 * therefore replaces the first. That is also why the FILE viewer lives here
 * rather than in a host of its own: a file opened from a transcript is one
 * more thing this transcript is showing off to the side, and it has to stack
 * over (or replace) whatever else the transcript already put there.
 */

import * as React from "react"
import { useTranslations } from "next-intl"

import { BrowserViewerDrawer } from "@/components/browser/browser-viewer-drawer"
import { AgentCallSessionDialog } from "@/components/message/agent-call-session-dialog"
import { ClaudeBackgroundViewer } from "@/components/message/claude-background-viewer"
import { FileViewerDrawer } from "@/components/files/file-viewer-drawer"
import {
  SessionViewerHostContext,
  type SessionViewerHostValue,
  type SessionViewerRequest,
} from "@/components/message/session-viewer-host-context"
import { SubAgentSessionDialog } from "@/components/message/sub-agent-session-dialog"
import { CloseDelegationButton } from "@/components/message/close-delegation-button"
import { SubagentSessionDialog } from "@/components/message/subagent-session-dialog"
import { Button } from "@/components/ui/button"
import {
  Drawer,
  DrawerContent,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import {
  type ConnectionStoreApi,
  useAcpActions,
  useConnectionStore,
} from "@/contexts/acp-connections-context"
import { useOptionalDelegation } from "@/contexts/delegation-context"
import {
  useDelegationCardModel,
  type DelegationCardSource,
} from "@/hooks/use-delegation-card-model"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { acpGetSessionSnapshot, acpListConnections } from "@/lib/api"
import type { AgentType } from "@/lib/types"

// The request shapes and `useSessionViewerHost` live in the leaf module beside
// this one; re-exported here so the cards that already import them from this
// path keep working.
export {
  useSessionViewerHost,
  type SessionViewerRequest,
} from "@/components/message/session-viewer-host-context"

export function SessionViewerHost({
  children,
  onOpen,
  parentConnectionId,
  parentConversationId,
  parentRuntimeKey,
  resolveAgentCall,
  activeBackgroundCommands,
}: {
  children: React.ReactNode
  parentConnectionId?: string | null
  parentConversationId?: number
  parentRuntimeKey?: number
  /** 按发起调用的 ID 取转录里最新的子智能体卡片，供 `agentCall` 抽屉实时更新。 */
  resolveAgentCall?: (toolCallId: string) => AdaptedToolCallPart | null
  activeBackgroundCommands?: ReadonlyMap<string, unknown>
  /**
   * Told each time a viewer opens. For a page that keeps side panels of its
   * own beside this host's (the assistants page's session and work drawers):
   * they are siblings, not ancestors, so the new viewer neither stacks over
   * them nor lifts what they hold over a native browser page — the page
   * closes them, the same one-slot rule as above.
   */
  onOpen?: (request: SessionViewerRequest) => void
}) {
  const [request, setRequest] = React.useState<SessionViewerRequest | null>(
    null
  )
  const [open, setOpen] = React.useState(false)
  const onOpenRef = React.useRef(onOpen)
  React.useEffect(() => {
    onOpenRef.current = onOpen
  })

  const value = React.useMemo<SessionViewerHostValue>(
    () => ({
      parentConversationId,
      parentRuntimeKey,
      open: (next) => {
        onOpenRef.current?.(next)
        setRequest(next)
        setOpen(true)
      },
    }),
    [parentConversationId, parentRuntimeKey]
  )

  // Closing only lowers the flag; the request stays so the drawer has content
  // to draw through its exit transition. Harmless afterwards — both viewers
  // gate their body (and their fetches) on `open`.
  return (
    <SessionViewerHostContext.Provider value={value}>
      {children}
      {request?.kind === "delegation" && (
        <DelegationViewer
          // A different delegation is a different child conversation, and the
          // viewer's whole live bridge is keyed to that. Remount rather than
          // re-point.
          key={request.source.parentToolUseId}
          source={request.source}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {open && request?.kind === "unboundDelegation" && (
        <UnboundDelegationViewer
          key={request.childConnectionId}
          parentConnectionId={parentConnectionId}
          childConnectionId={request.childConnectionId}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "agentSession" && (
        <SubagentSessionDialog
          key={request.sessionId}
          open={open}
          onOpenChange={setOpen}
          sessionId={request.sessionId}
          conversationId={request.conversationId ?? null}
          agentType={request.agentType}
          instance={request.instance}
          subagentType={request.subagentType}
          description={request.description}
          live={request.live}
        />
      )}
      {request?.kind === "agentCall" && (
        <AgentCallSessionDialog
          key={request.toolCallId}
          open={open}
          onOpenChange={setOpen}
          // 每次渲染都按调用 ID 取转录里最新的一份，子智能体的进度随父会话的
          // 实时流更新；取不到（宿主外打开、所在回合未加载）时用打开时的快照。
          part={resolveAgentCall?.(request.toolCallId) ?? request.part}
        />
      )}
      {request?.kind === "backgroundCommand" && (
        <SubagentSessionDialog
          key={request.taskId}
          open={open}
          onOpenChange={setOpen}
          sessionId={request.sessionId}
          agentType="antigravity"
          description={request.title}
          backgroundToolCallId={request.toolCallId}
          live={activeBackgroundCommands?.has(request.taskId)}
        />
      )}
      {request?.kind === "claudeBackground" && (
        <ClaudeBackgroundViewer
          key={
            request.mode === "agent"
              ? `agent:${request.conversationId}:${request.agentId}:${request.runId ?? ""}`
              : `workflow:${request.conversationId}:${request.workflowId}`
          }
          open={open}
          onOpenChange={setOpen}
          request={request}
        />
      )}
      {request?.kind === "file" && (
        <FileViewerDrawer
          request={request}
          open={open}
          onOpenChange={setOpen}
        />
      )}
      {request?.kind === "browser" && (
        <BrowserViewerDrawer
          key={`${request.remote ? "remote:" : ""}${request.url}`}
          url={request.url}
          remote={request.remote === true}
          open={open}
          onOpenChange={setOpen}
        />
      )}
    </SessionViewerHostContext.Provider>
  )
}

/**
 * Re-derives the delegation's live model here rather than taking the card's
 * word for it.
 *
 * `DelegationCardSource` is nothing but the tool call's own serializable
 * fields, and `useDelegationCardModel` turns those plus the live connection /
 * binding stores into the agent type, status and child ids. Running it here
 * means the viewer keeps tracking the child — a late binding, a reconnect that
 * moves `childConnectionId` — long after the card that opened it was scrolled
 * away and unmounted. A snapshot of the resolved ids would have frozen at
 * whatever was known at click time.
 */
function DelegationViewer({
  source,
  open,
  onOpenChange,
}: {
  source: DelegationCardSource
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const model = useDelegationCardModel(source)
  const { identity, childConversationId, childConnectionId } = model

  if (childConversationId == null) return null

  return (
    <SubAgentSessionDialog
      open={open}
      onOpenChange={onOpenChange}
      childConversationId={childConversationId}
      childConnectionId={childConnectionId}
      identity={identity}
      headerActions={<CloseDelegationButton model={model} />}
    />
  )
}

// 只统计查看器主动建立的订阅。已有的正式委派由 DelegationProvider 管理。
const viewerSubscriptions = new WeakMap<
  ConnectionStoreApi,
  Map<string, number>
>()

/** 没有父工具卡片时，按运行列表给出的子连接查找会话，不能按名称或顺序猜。 */
function UnboundDelegationViewer({
  parentConnectionId: initialParentConnectionId,
  childConnectionId,
  onOpenChange,
}: {
  parentConnectionId?: string | null
  childConnectionId: string
  onOpenChange: (open: boolean) => void
}) {
  // 抽屉按子连接挂载。父会话重连时，已打开的子会话仍沿用发起时的归属。
  const [parentConnectionId] = React.useState(initialParentConnectionId)
  const t = useTranslations("Folder.chat.messageList")
  const tDelegation = useTranslations("Folder.chat.delegation")
  const store = useConnectionStore()
  const { attachDelegationChild, detachDelegationChild } = useAcpActions()
  const delegation = useOptionalDelegation()
  const latestDelegation = React.useRef(delegation)
  React.useEffect(() => {
    latestDelegation.current = delegation
  }, [delegation])
  const [attempt, setAttempt] = React.useState(0)
  const [failed, setFailed] = React.useState(false)
  const [child, setChild] = React.useState<{
    conversationId: number
    agentType: AgentType
  } | null>(null)

  React.useEffect(() => {
    let cancelled = false
    let attached: number | null = null
    let subscriptions = viewerSubscriptions.get(store)
    if (!subscriptions) {
      subscriptions = new Map()
      viewerSubscriptions.set(store, subscriptions)
    }
    const viewers = subscriptions
    async function load() {
      const snapshot = await acpGetSessionSnapshot(childConnectionId)
      if (cancelled) return
      if (
        snapshot?.connection_id !== childConnectionId ||
        snapshot.conversation_id == null ||
        snapshot.conversation_id <= 0
      ) {
        setFailed(true)
        return
      }
      const conversationId = snapshot.conversation_id
      const agentType =
        store.getConnection(childConnectionId)?.agentType ??
        (await acpListConnections()).find((c) => c.id === childConnectionId)
          ?.agent_type
      if (cancelled) return
      if (!agentType) {
        setFailed(true)
        return
      }
      const count = viewers.get(childConnectionId) ?? 0
      if (!count && !store.getConnection(childConnectionId)) {
        attachDelegationChild({
          connectionId: childConnectionId,
          parentConnectionId: parentConnectionId ?? childConnectionId,
          parentToolUseId: `viewer:${childConnectionId}`,
          agentType,
          hydrate: true,
        })
      } else if (!count) {
        setChild({ conversationId, agentType })
        return
      }
      viewers.set(childConnectionId, count + 1)
      attached = conversationId
      setChild({ conversationId, agentType })
    }
    void load().catch(() => {
      if (!cancelled) setFailed(true)
    })
    return () => {
      cancelled = true
      if (attached == null) return
      const count = viewers.get(childConnectionId) ?? 0
      if (count > 1) {
        viewers.set(childConnectionId, count - 1)
        return
      }
      viewers.delete(childConnectionId)
      // 正式绑定可能在抽屉打开后才到达，此时由委派上下文接管连接。
      const binding =
        latestDelegation.current?.findByChildConversationId(attached)
      if (binding?.childConnectionId !== childConnectionId) {
        detachDelegationChild(childConnectionId)
      }
    }
  }, [
    parentConnectionId,
    childConnectionId,
    attempt,
    store,
    attachDelegationChild,
    detachDelegationChild,
  ])

  if (child) {
    return (
      <SubAgentSessionDialog
        open
        onOpenChange={onOpenChange}
        childConversationId={child.conversationId}
        childConnectionId={childConnectionId}
        identity={{
          agentType: child.agentType,
          assistantId: null,
          assistantName: null,
          botUid: null,
        }}
      />
    )
  }
  return (
    <Drawer open onOpenChange={onOpenChange} swipeDirection="right">
      <DrawerContent className={SIDE_PANEL_CONTENT_CLASS}>
        <DrawerTitle className="sr-only">
          {tDelegation("detailTitle")}
        </DrawerTitle>
        <div className="flex h-full flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
          {failed ? t("errorTitle") : t("loading")}
          {failed && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFailed(false)
                setAttempt((n) => n + 1)
              }}
            >
              {t("errorActionReload")}
            </Button>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

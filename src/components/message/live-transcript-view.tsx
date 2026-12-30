"use client"

/**
 * Shared read-only live-transcript surface: the same `MessageListView` used by
 * the main conversation panel, without the input bar, send signal, or
 * reload/new-session handlers — plus the viewed conversation's open requests
 * (approvals, questions, plan approvals, forms), answered through the viewed
 * connection id.
 *
 * Extracted from the delegation sub-agent dialog so other embeds (the work-task
 * transcript viewer) reuse the exact same streaming pipeline. The host owns the
 * chrome (Dialog/Drawer + header) and, when the viewed connection is not a
 * delegation child already attached by its parent, the host also owns the
 * `attachDelegationChild`/`detachDelegationChild` lifecycle.
 *
 * Streaming: while mounted, the connection's transcript is bound to the
 * runtime session for `conversationId` (`bindTranscriptView`): its snapshot
 * loads there and its `agent://event`s apply on top, so `MessageListView`
 * shows real-time deltas; without a connection the session reads the
 * conversation's history. On unmount the view releases its binding and drops
 * the session once no other viewer holds it, so a later close-mid-stream
 * reopen fetches the persisted transcript afresh.
 */

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"

import {
  MessageListView,
  type LiveRunsSource,
  type ResolvedMessageGroup,
} from "@/components/message/message-list-view"
import { useConversationDetail } from "@/hooks/use-conversation-detail"
import { useConversationRuntimeActions } from "@/stores/conversation-runtime-store"
import {
  useAcpActions,
  useConnectionStore,
  type ConnectionState,
} from "@/contexts/acp-connections-context"
import {
  ConnectionBlockingPrompts,
  useOpenRequests,
} from "@/components/chat/connection-blocking-prompts"
import { ConversationStopCard } from "@/components/chat/stop-card"
import { ActivityLiveProvider } from "@/components/message/activity/activity-live-context"
import { OwnConnectionProvider } from "@/components/message/own-connection-context"
import { EMPTY_TOOL_APPROVALS } from "@/lib/activity/approval"
import { awaitingItemId, blockingPrompts } from "@/lib/blocking-prompts"
import { getAgentLabel } from "@/lib/custom-agents"
import type { AgentType } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useConversationStop } from "@/stores/conversation-stops-store"

export function useConnectionStateById(
  connectionId: string | null
): ConnectionState | undefined {
  const store = useConnectionStore()
  const subscribe = useCallback(
    (cb: () => void) => {
      if (!connectionId) return () => {}
      return store.subscribeKey(connectionId, cb)
    },
    [store, connectionId]
  )
  const getSnapshot = useCallback(
    () => (connectionId ? store.getConnection(connectionId) : undefined),
    [store, connectionId]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 把连接的实时转录绑定到 `conversationId` 的运行时会话，让只读视图看到
 * 上游快照与 `agent://event` 的流式增量；没有连接时只读历史。
 *
 * 多个抽屉可以同时显示同一个运行时会话：最后一个退出时才释放正文，避免
 * 先关的视图把另一个仍在看的视图清空，也避免关闭中途结束时残留的会话在
 * 重新打开时显示半截回复。
 */
const transcriptViewers = new Map<number, number>()

export function useLiveTranscriptBinding(
  conversationId: number,
  connectionId: string | null
) {
  const acpActions = useAcpActions()
  const { refetchDetail, removeConversation } = useConversationRuntimeActions()

  useEffect(() => {
    const unbind = connectionId
      ? acpActions.bindTranscriptView(connectionId, conversationId)
      : null
    void refetchDetail(conversationId)
    transcriptViewers.set(
      conversationId,
      (transcriptViewers.get(conversationId) ?? 0) + 1
    )
    return () => {
      unbind?.()
      const count = transcriptViewers.get(conversationId) ?? 0
      if (count > 1) {
        transcriptViewers.set(conversationId, count - 1)
        return
      }
      transcriptViewers.delete(conversationId)
      removeConversation(conversationId)
    }
  }, [
    acpActions,
    connectionId,
    conversationId,
    refetchDetail,
    removeConversation,
  ])
}

interface LiveTranscriptViewProps {
  conversationId: number
  /** Live connection to mirror from; null renders the persisted transcript
   *  only. The host attaches/detaches non-delegation connections itself. */
  connectionId: string | null
  agentType: AgentType | null
  /** Pure per-user-turn phase label (see `MessageListView.userTurnHeader`). */
  userTurnHeader?: ((group: ResolvedMessageGroup) => string | null) | null
}

export function LiveTranscriptView({
  conversationId,
  connectionId,
  agentType,
  userTurnHeader = null,
}: LiveTranscriptViewProps) {
  const conn = useConnectionStateById(connectionId)
  const connStatus = conn?.status ?? null
  // The agent behind this transcript: the viewed connection's own, else the
  // host's word for it, which a conversation that went on with another agent
  // may have left behind.
  const transcriptAgent = conn?.agentType ?? agentType ?? null
  const isStreaming = connStatus === "prompting"

  useLiveTranscriptBinding(conversationId, connectionId)

  // Reader only — its built-in auto-fetch is disabled; the binding above is
  // the sole fetch path.
  const { detail, loading, error, acpLoadError } = useConversationDetail(
    conversationId,
    { enabled: false }
  )
  // Stopped because what it runs on can't be used: answered here like its
  // requests.
  const stopped = useConversationStop(conversationId) !== null

  // While streaming, mask loading as false: the live transcript owns the
  // reply, so we don't want a skeleton over the live stream. Passed to
  // MessageListView only.
  const detailLoading = isStreaming ? false : loading

  // The session runs with the user's configured permission level, so it may
  // open requests — an approval, a question, a plan approval, a form — and
  // every one is answered with `respondToRequest` through the viewed
  // connection id, a question as much as an approval: how the answer reaches
  // the agent is the backend's `response_route`, not this read-only view's.
  const openRequests = useOpenRequests(conversationId)
  const prompts = useMemo(
    () => blockingPrompts(openRequests, conversationId),
    [openRequests, conversationId]
  )

  // The viewed conversation's own live state for the activity timeline — this
  // view mounts inside another conversation's panel, whose open approval and
  // answers are not this transcript's.
  const awaitingToolCallId = awaitingItemId(prompts)
  const awaitingUser = prompts !== null
  const approvals = conn?.toolApprovals ?? EMPTY_TOOL_APPROVALS
  const activityLive = useMemo(
    () => ({ awaitingToolCallId, awaitingUser, approvals }),
    [awaitingToolCallId, awaitingUser, approvals]
  )

  // What the viewed connection has running beyond its turn. Listed, never
  // stopped: this is a read-only view of another session.
  const runsConnectionId = conn?.connectionId ?? null
  const runsAsyncTasks = conn?.asyncTasks
  const runsBackgroundTasks = conn?.backgroundTasks
  const runsDelegatedChildren = conn?.delegatedChildren
  const liveRuns = useMemo<LiveRunsSource | null>(
    () =>
      runsAsyncTasks && runsBackgroundTasks && runsDelegatedChildren
        ? {
            connectionId: runsConnectionId,
            asyncTasks: runsAsyncTasks,
            backgroundTasks: runsBackgroundTasks,
            delegatedChildren: runsDelegatedChildren,
            agentName: transcriptAgent
              ? getAgentLabel(transcriptAgent)
              : undefined,
          }
        : null,
    [
      runsConnectionId,
      runsAsyncTasks,
      runsBackgroundTasks,
      runsDelegatedChildren,
      transcriptAgent,
    ]
  )

  return (
    // Sized as a flex child: fills the host column's remaining height under
    // its header (h-full here would overflow by the header's height).
    <div className="flex min-h-0 flex-1 flex-col">
      {connectionId && prompts && (
        <ConnectionBlockingPrompts
          connectionId={connectionId}
          prompts={prompts}
          agentType={transcriptAgent}
          itemClassName="border-b border-border px-4 py-3"
        />
      )}
      {transcriptAgent ? (
        <div className={cn("shrink-0", stopped && "px-4 pt-3")}>
          <ConversationStopCard
            conversationId={conversationId}
            agentType={transcriptAgent}
            folderId={detail?.summary.folder_id ?? null}
          />
        </div>
      ) : null}
      {/* No padding of its own. `MessageListView` insets its own content —
          every virtualized row is wrapped in `mx-auto chat-row-w px-4` and the
          virtualizer adds 16px above the first row and below the last — so a
          padded wrapper here doubled it, and in a panel this narrow the two
          layers cost the transcript a visible chunk of its width. This is
          exactly how the main conversation panel mounts the same component. */}
      <div className="min-h-0 flex-1">
        {/* It mounts inside another conversation's panel too, whose
            connection is not the one shown here: nothing in it acts on that
            one (reconnecting would end the wrong turn). */}
        <OwnConnectionProvider value={null}>
          <ActivityLiveProvider value={activityLive}>
            <MessageListView
              conversationId={conversationId}
              // The viewed connection's own cwd. A delegation child runs in a
              // scratch dir whose folder row this client may not have seen yet
              // (it is created closed, without a folder-change broadcast), so
              // the folder lookup would come up empty; `undefined` when there
              // is no live connection keeps that lookup as the fallback.
              imageRoot={conn?.workingDir ?? undefined}
              agentType={transcriptAgent ?? "claude_code"}
              // With no agent known, that default is a guess, and what it last
              // advertised in this folder says nothing about this transcript:
              // `[]` badges no command at all rather than another agent's.
              availableCommands={transcriptAgent ? conn?.availableCommands : []}
              connStatus={connStatus}
              isActive={false}
              detailLoading={detailLoading}
              detailError={error}
              acpLoadError={acpLoadError}
              hideEmptyState={false}
              userTurnHeader={userTurnHeader}
              liveRuns={liveRuns}
              stopped={stopped}
            />
          </ActivityLiveProvider>
        </OwnConnectionProvider>
      </div>
    </div>
  )
}

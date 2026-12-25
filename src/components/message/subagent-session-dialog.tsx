"use client"

/**
 * Read-only viewer for a sub-agent that ran as a session of its own.
 *
 * Grok is the case this exists for: `spawn_subagent` starts a FULL, standalone
 * session (its own directory, its own `updates.jsonl`, `session_kind:
 * "subagent"` in `summary.json`) and forwards none of the child's chunks or
 * tool calls over ACP. So there is nothing to stream into the parent
 * transcript — but the child writes its transcript to disk as it works, and
 * `get_conversation` parses any session by its native id (the sidebar hides
 * sub-agent sessions in `build_summary`; direct opens still resolve). Reading
 * that file on a timer is therefore a real live view of a running child, and
 * the same call serves a finished one.
 *
 * Deliberately NOT `LiveTranscriptView`/`MessageListView`: those are bound to a
 * codeg conversation row and a live ACP connection, and a grok sub-agent has
 * neither. This renders the parsed turns directly with the shared
 * `ContentPartsRenderer`, which is what the main thread uses for each turn's
 * body anyway.
 *
 * Chrome-wise it is the same side drawer as the other two session viewers:
 * non-modal (the parent thread stays live behind it — this one keeps polling
 * a running child, so watching both at once is the point), no pointer
 * dismissal, and stackable when the card it opens from is itself inside a
 * drawer.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2 } from "lucide-react"
import Ansi from "ansi-to-react"

import { AgentIcon } from "@/components/agent-icon"
import { ContentPartsRenderer } from "@/components/message/content-parts-renderer"
import {
  SearchExcerpt,
  TranscriptSearchBar,
  TranscriptTextHighlights,
  useTranscriptSearch,
} from "@/components/message/transcript-search"
import { DelegationStatusIndexProvider } from "@/components/message/delegation-status-index-context"
import { useHistoryBackDismiss } from "@/hooks/use-history-back-dismiss"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  SIDE_PANEL_CONTENT_CLASS,
} from "@/components/ui/drawer"
import { SidePanelResizeHandle } from "@/components/ui/side-panel-resize"
import {
  adaptMessageTurns,
  type AdaptedMessage,
} from "@/lib/adapters/ai-elements-adapter"
import { getConversation } from "@/lib/api"
import { normalizeCommandOutput } from "@/lib/activity/command"
import { toErrorMessage } from "@/lib/app-error"
import {
  collectDelegationStatusTasks,
  createDelegationStatusIndexer,
} from "@/lib/delegation-status-index"
import { usePageHandoffName } from "@/lib/browser/use-page-handoff-name"
import { toolStatusUnsettled } from "@/lib/tool-call-lifecycle"
import type { AgentType, ContentBlock, MessageTurn } from "@/lib/types"
import { cn } from "@/lib/utils"

/** 抽屉打开期间的轮询间隔（毫秒）。子智能体持续写入磁盘转录时，按此节奏增量重读。 */
export const LIVE_REFRESH_MS = 2000

/** `live=false` 时连续无转录变化超过该时长（毫秒）则停止跟随轮询。 */
export const FOLLOW_IDLE_TIMEOUT_MS = 30_000

function blockSignature(block: ContentBlock | undefined): string {
  if (!block) return ""
  switch (block.type) {
    case "text":
    case "thinking":
      return `${block.type}:${block.text.length}`
    case "tool_use":
      return `${block.type}:${block.tool_use_id ?? ""}:${block.status ?? ""}:${block.input_preview?.length ?? 0}`
    case "tool_result":
      return `${block.type}:${block.tool_use_id ?? ""}:${block.is_error ? 1 : 0}:${block.output_preview?.length ?? 0}:${block.agent_transcript?.length ?? 0}`
    case "image_generation":
      return `${block.type}:${block.status ?? ""}:${block.image ? 1 : 0}:${block.output_text?.length ?? 0}`
    case "turn_error":
      return `${block.type}:${block.message.length}`
    case "plan":
      return `${block.type}:${block.entries.length}`
    case "image":
      return `${block.type}:${block.data.length}`
  }
}

/** 计算转录的轻量签名，仅关注回合数与末尾块状态/长度，避免深比较整份转录。 */
function transcriptSignature(turns: MessageTurn[]): string {
  if (turns.length === 0) return "0"
  const lastTurn = turns[turns.length - 1]!
  const lastBlock = lastTurn.blocks[lastTurn.blocks.length - 1]
  return `${turns.length}|${lastTurn.id}|${lastTurn.blocks.length}|${lastTurn.completed_at ?? ""}|${blockSignature(lastBlock)}`
}

function backgroundCommandTurns(turns: MessageTurn[], toolCallId: string) {
  return turns.flatMap((turn) => {
    const blocks = turn.blocks.filter(
      (block) =>
        block.type === "tool_result" && block.tool_use_id === toolCallId
    )
    return blocks.length ? [{ ...turn, blocks }] : []
  })
}

/**
 * Calls the transcript itself says are still working, per turn index.
 *
 * Reading a RUNNING session's file is exactly the case the adapter's "a
 * `tool_use` with no `tool_result` means the conversation ended, so it
 * completed" rule gets wrong — and here it doesn't even apply: the grok parser
 * pairs every call with a placeholder result and backfills it, so an unfinished
 * call arrives MATCHED and lands in the settled branch. The parser's own
 * `status` is the only honest signal, and it is used affirmatively: absent (any
 * other agent) or already terminal leaves the call exactly where it was.
 *
 * Gated on `live` by the caller — a child that was interrupted keeps whatever
 * status it was last given, so once the parent card settles the transcript's
 * stale `in_progress` must stop producing a spinner nothing will ever clear.
 */
function inProgressToolCallsByTurn(
  turns: MessageTurn[]
): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>()
  turns.forEach((turn, i) => {
    const pending = new Set<string>()
    for (const block of turn.blocks) {
      if (
        block.type === "tool_use" &&
        block.tool_use_id &&
        toolStatusUnsettled(block.status)
      ) {
        pending.add(block.tool_use_id)
      }
    }
    if (pending.size > 0) out.set(i, pending)
  })
  return out
}

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The child's native session id (`agent_stats.child_session_id`, or the live
   *  `meta.grokSubagentSession.childSessionId`). */
  sessionId: string
  agentType: AgentType
  /** The sub-agent's declared type ("general-purpose", "explore", …) — the
   *  dialog's subtitle, since a child session has no user-set title. */
  subagentType?: string | null
  /** The parent's `description` argument: what this child was asked to do. */
  description?: string | null
  /** Keep re-reading the transcript while true (the child is still running). */
  live?: boolean
  backgroundToolCallId?: string
}

export function SubagentSessionDialog({
  open,
  onOpenChange,
  sessionId,
  agentType,
  subagentType,
  description,
  live = false,
  backgroundToolCallId,
}: Props) {
  const t = useTranslations("Folder.chat.contentParts")
  const tActivity = useTranslations("Folder.chat.activity")
  const tTasks = useTranslations("Folder.chat.asyncTasks")
  const tList = useTranslations("Folder.chat.messageList")
  const sharedT = useTranslations("Folder.chat.shared")
  // 弹框宽度只在本次打开期间临时生效：每次打开（或换一个子会话）都回到
  // `SIDE_PANEL_CONTENT_CLASS` 的响应式默认宽度，不做持久化。
  const panelRef = useRef<HTMLDivElement>(null)
  // The dialog is a state toggle, not a route: without a history entry behind
  // it, the back gesture unloads the whole page instead of closing the dialog.
  useHistoryBackDismiss(open, () => onOpenChange(false))
  const pageHandoffName = usePageHandoffName()
  const [messages, setMessages] = useState<AdaptedMessage[] | null>(null)
  const [rawTranscript, setRawTranscript] = useState<{
    sessionId: string
    turns: MessageTurn[]
  } | null>(null)
  const commandOutput = backgroundToolCallId
    ? rawTranscript?.turns
        .flatMap((turn) => turn.blocks)
        .reverse()
        .find((block) => block.type === "tool_result")
    : undefined
  const exitCode =
    !live && commandOutput?.type === "tool_result"
      ? commandOutput.exit_code
      : null
  const searchRows = useMemo(
    () =>
      rawTranscript?.sessionId === sessionId
        ? rawTranscript.turns.map((turn) => [turn])
        : [],
    [rawTranscript, sessionId]
  )
  const search = useTranscriptSearch({ scope: sessionId, rows: searchRows })
  const searchHit = search.hit
  const hitRef = useRef<HTMLDivElement>(null)
  const searchBodyRef = useRef<HTMLDivElement>(null)
  const searchTargetIndex = searchHit?.index
  useEffect(() => {
    if (searchTargetIndex !== undefined)
      hitRef.current?.scrollIntoView({ block: "start" })
  }, [searchTargetIndex, search.jump])
  const [error, setError] = useState<string | null>(null)
  // Only the FIRST load blanks the body: a refresh that lands mid-read must not
  // flash the transcript away and bounce the scroll position.
  const [loading, setLoading] = useState(false)
  const [following, setFollowing] = useState(false)
  const mountedRef = useRef(true)
  const openRef = useRef(open)
  const liveRef = useRef(live)
  const lastSignatureRef = useRef<string | null>(null)
  const lastChangeAtRef = useRef(0)
  // A child session large enough to parse slower than the refresh cadence would
  // otherwise stack reads: ticks would queue behind each other and an older
  // parse landing after a newer one would rewind the transcript on screen. So a
  // tick is skipped while a read is outstanding, and any read whose sequence
  // has been superseded drops its result instead of applying it.
  const inFlightRef = useRef(false)
  const seqRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const load = useCallback(
    async (initial: boolean) => {
      // An open is user-initiated and always runs; only the timer defers.
      if (!initial && inFlightRef.current) return
      const seq = ++seqRef.current
      inFlightRef.current = true
      if (initial) setLoading(true)
      try {
        const detail = await getConversation(agentType, sessionId)
        if (!mountedRef.current || !openRef.current || seq !== seqRef.current)
          return
        const turns = backgroundToolCallId
          ? backgroundCommandTurns(detail.turns, backgroundToolCallId)
          : detail.turns
        const sig = backgroundToolCallId
          ? JSON.stringify(turns.map((turn) => turn.blocks))
          : transcriptSignature(turns)
        const changed =
          lastSignatureRef.current === null || sig !== lastSignatureRef.current
        if (changed) {
          lastSignatureRef.current = sig
          lastChangeAtRef.current = Date.now()
        }
        const idleTimedOut =
          !initial &&
          !liveRef.current &&
          !changed &&
          Date.now() - lastChangeAtRef.current >= FOLLOW_IDLE_TIMEOUT_MS
        if (idleTimedOut) {
          setFollowing(false)
        }
        const stillFollowing = liveRef.current || !idleTimedOut
        setRawTranscript({ sessionId, turns })
        setMessages(
          backgroundToolCallId
            ? []
            : adaptMessageTurns(
                turns,
                {
                  attachedResources: sharedT("attachedResources"),
                  toolCallFailed: sharedT("toolCallFailed"),
                  pageHandoffName,
                },
                undefined,
                stillFollowing ? inProgressToolCallsByTurn(turns) : undefined
              )
        )
        setError(null)
      } catch (err) {
        if (!mountedRef.current || !openRef.current || seq !== seqRef.current)
          return
        // A refresh failing after a good read (the child rewrote the file
        // mid-parse) keeps the last transcript rather than replacing it with an
        // error — the next tick will very likely succeed.
        if (initial) {
          setError(toErrorMessage(err))
        } else if (
          !liveRef.current &&
          Date.now() - lastChangeAtRef.current >= FOLLOW_IDLE_TIMEOUT_MS
        ) {
          setFollowing(false)
        }
      } finally {
        // Only the newest read owns the gate: an older one finishing later must
        // not reopen it while its successor is still outstanding.
        if (seq === seqRef.current) inFlightRef.current = false
        if (mountedRef.current && initial) setLoading(false)
      }
    },
    [agentType, sessionId, sharedT, pageHandoffName, backgroundToolCallId]
  )

  useEffect(() => {
    openRef.current = open
    if (!open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 关闭时立即停止跟随状态
      setFollowing(false)
      return
    }
    lastSignatureRef.current = null
    lastChangeAtRef.current = Date.now()
    setFollowing(true)
    void load(true)
  }, [open, load])

  useEffect(() => {
    liveRef.current = live
    if (!open || !live) return
    lastChangeAtRef.current = Date.now()
    // eslint-disable-next-line react-hooks/set-state-in-effect -- live 由 false 变为 true 时恢复跟随
    setFollowing(true)
  }, [open, live])

  useEffect(() => {
    if (!open || (!live && !following)) return
    const timer = window.setInterval(() => void load(false), LIVE_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [open, live, following, load])

  // The child's status rows answer to its own transcript's index, not to the
  // thread this drawer is opened from (`@/lib/delegation-status-index`). The
  // indexer keeps it across the refreshes that change no task's newest row.
  const [indexDelegationStatus] = useState(() =>
    createDelegationStatusIndexer()
  )
  const delegationStatusIndex = useMemo(
    () =>
      indexDelegationStatus(
        (messages ?? []).map((message) =>
          collectDelegationStatusTasks(message.content)
        )
      ),
    [indexDelegationStatus, messages]
  )

  const subtitle = [subagentType, description].filter(Boolean).join(" · ")
  const title = backgroundToolCallId ? tTasks("title") : t("agentSessionTitle")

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
          resetKey={sessionId}
        />
        <DrawerTitle className="sr-only">{title}</DrawerTitle>
        <DrawerDescription className="sr-only">{title}</DrawerDescription>

        <header className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3 pr-12">
          <AgentIcon agentType={agentType} className="size-4 shrink-0" />
          <div className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium">{title}</span>
            {subtitle ? (
              <span className="truncate text-xs text-muted-foreground">
                {subtitle}
              </span>
            ) : null}
          </div>
          {live || following ? (
            <Loader2
              aria-hidden
              className="ml-auto size-3.5 shrink-0 animate-spin text-muted-foreground"
            />
          ) : null}
        </header>

        {!backgroundToolCallId && <TranscriptSearchBar search={search} />}
        <TranscriptTextHighlights
          containerRef={searchBodyRef}
          query={search.open ? search.query : ""}
        />
        {/* No native scroll anchoring: a long reply's timeline keeps the view
            still itself as its rows are drawn and change height
            (`useTimelineWindow`), as in the transcript's own port. */}
        <div
          ref={searchBodyRef}
          className="min-h-0 flex-1 overflow-y-auto px-4 py-3 [overflow-anchor:none]"
        >
          {loading && messages == null ? (
            <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
              <Loader2 className="mr-2 size-3.5 animate-spin" />
              {backgroundToolCallId
                ? tList("loading")
                : t("agentSessionLoading")}
            </div>
          ) : error ? (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : backgroundToolCallId ? (
            <>
              {live && (
                <p className="mb-2 text-xs text-muted-foreground">
                  {tActivity("row.taskRunning")}
                </p>
              )}
              {exitCode != null && (
                <p className="mb-2 font-mono text-xs text-muted-foreground">
                  {tActivity("metric.exit", { code: exitCode })}
                </p>
              )}
              {commandOutput?.type === "tool_result" &&
              commandOutput.output_preview ? (
                <pre
                  className="activity-ansi whitespace-pre-wrap break-words font-mono text-xs"
                  dir="ltr"
                >
                  <Ansi>
                    {normalizeCommandOutput(commandOutput.output_preview)}
                  </Ansi>
                </pre>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {tActivity("detail.noOutput")}
                </p>
              )}
            </>
          ) : messages && messages.length > 0 ? (
            <DelegationStatusIndexProvider value={delegationStatusIndex}>
              <div className="flex flex-col gap-4">
                {messages.map((message, i) => (
                  <div
                    key={`${message.id ?? "turn"}-${i}`}
                    className={cn(
                      "flex flex-col gap-2",
                      // The kickoff prompt (and any later user turn) reads as
                      // an aside — the child's own work is the content here.
                      message.role === "user" &&
                        "rounded-lg bg-muted/50 px-3 py-2 text-sm"
                    )}
                  >
                    {searchHit?.index === i && (
                      <div ref={hitRef}>
                        <SearchExcerpt hit={searchHit} />
                      </div>
                    )}
                    <ContentPartsRenderer
                      parts={message.content}
                      role={message.role}
                    />
                  </div>
                ))}
              </div>
            </DelegationStatusIndexProvider>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t("agentSessionEmpty")}
            </p>
          )}
        </div>
      </DrawerContent>
    </Drawer>
  )
}

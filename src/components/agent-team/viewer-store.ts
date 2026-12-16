"use client"

/**
 * Agent Team 查看抽屉的轻量路由表。
 *
 * 原三处入口（会话详情、运行中、委派活动）都只持有工具侧的 ID。这里保存
 * `TeamViewerHost` 从真实团队快照建立的索引，让它们只在命中实际执行记录时
 * 改开团队抽屉；普通委派和原生只读子智能体继续走各自原来的查看器。
 */

import { useCallback, useSyncExternalStore } from "react"

import type { SessionViewerRequest } from "@/components/message/session-viewer-host-context"
import { findTeamAttempt } from "@/lib/live-runs"
import type { TeamRun } from "@/lib/agent-team-types"

export interface TeamViewerAttemptRef {
  runId: string
  attemptId: string
}

export interface TeamViewerTarget {
  conversationId: number
  /** null 表示整个团队；有值时是成员 ID。 */
  memberId: string | null
  /** 无独立子会话时沿用原来的工具调用查看器。 */
  fallback?: SessionViewerRequest | null
  /** 从「来源」跳回时要定位的消息。 */
  focusMessageId?: string | null
  /** 指定历史执行；缺省时成员视图取该成员最近一次执行。 */
  runId?: string | null
  attemptId?: string | null
  nonce: number
}

const targets = new Map<number, TeamViewerTarget>()
const runs = new Map<number, TeamRun>()
const listeners = new Map<number, Set<() => void>>()

function listenersFor(conversationId: number): Set<() => void> {
  let set = listeners.get(conversationId)
  if (!set) {
    set = new Set()
    listeners.set(conversationId, set)
  }
  return set
}

function emit(conversationId: number): void {
  for (const listener of listenersFor(conversationId)) listener()
}

/** AC1：缺省 memberId 时打开整个团队。 */
export function openTeamViewer(
  conversationId: number,
  memberId?: string | null,
  fallback: SessionViewerRequest | null = null,
  attempt: TeamViewerAttemptRef | null = null
): void {
  const current = targets.get(conversationId)
  targets.set(conversationId, {
    conversationId,
    memberId: memberId ?? null,
    fallback,
    focusMessageId: null,
    runId: attempt?.runId ?? null,
    attemptId: attempt?.attemptId ?? null,
    nonce: (current?.nonce ?? 0) + 1,
  })
  emit(conversationId)
}

/** 从团队记录点「来源」：切到成员并定位原消息，同时清掉原视图的筛选。 */
export function openTeamViewerSource(
  conversationId: number,
  memberId: string,
  messageId: string
): void {
  const current = targets.get(conversationId)
  targets.set(conversationId, {
    conversationId,
    memberId,
    fallback: null,
    focusMessageId: messageId,
    runId: null,
    attemptId: null,
    nonce: (current?.nonce ?? 0) + 1,
  })
  emit(conversationId)
}

export function closeTeamViewer(conversationId: number): void {
  if (!targets.delete(conversationId)) return
  emit(conversationId)
}

export function setTeamViewerRun(
  conversationId: number,
  run: TeamRun | undefined
): void {
  if (run) runs.set(conversationId, run)
  else runs.delete(conversationId)
}

export function clearTeamViewerRun(conversationId: number): void {
  if (!runs.delete(conversationId)) return
  emit(conversationId)
}

export function useTeamViewerTarget(conversationId: number) {
  const subscribe = useCallback(
    (listener: () => void) => {
      const set = listenersFor(conversationId)
      set.add(listener)
      return () => {
        set.delete(listener)
      }
    },
    [conversationId]
  )
  const getSnapshot = useCallback(
    () => targets.get(conversationId) ?? null,
    [conversationId]
  )
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

/**
 * 入口侧调用：命中团队执行就打开团队抽屉，返回 false 时调用方必须保留原行为。
 */
export function tryOpenTeamViewerFromDelegation(
  conversationId: number | null | undefined,
  hints: {
    delegationId?: string | null
    childConversationId?: number | null
  },
  fallback: SessionViewerRequest | null = null
): boolean {
  if (conversationId == null || conversationId <= 0) return false
  const run = runs.get(conversationId)
  if (!run) return false
  const match = findTeamAttempt(run, hints)
  if (!match) return false
  openTeamViewer(conversationId, match.member.id, fallback, {
    runId: run.id,
    attemptId: match.attempt.id,
  })
  return true
}

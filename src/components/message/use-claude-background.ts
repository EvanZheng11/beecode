"use client"

/**
 * Claude Code 后台 Agent / Workflow 查看器的数据层。
 *
 * 两个 hook 都遵循 `subagent-session-dialog.tsx` 的轮询写法：每 `LIVE_REFRESH_MS`
 * 重读一次；已 finished、或连续 `FOLLOW_IDLE_TIMEOUT_MS` 没有变化就停。hook 只在
 * 抽屉打开时挂载（宿主只在 `open` 时渲染内容），所以关闭即卸载、定时器随之清理，
 * 重新打开会从头读。上一次读取还没返回时，定时器的那一拍直接跳过；序号落后的读取
 * 结果丢弃，避免旧结果覆盖新结果。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  FOLLOW_IDLE_TIMEOUT_MS,
  LIVE_REFRESH_MS,
} from "@/components/message/subagent-session-dialog"
import { getClaudeSubagentTranscript, getClaudeWorkflowRun } from "@/lib/api"
import type {
  AgentToolCall,
  AgentTranscriptEntry,
  ClaudeSubagentTranscript,
  ClaudeWorkflowAgent,
  ClaudeWorkflowRun,
} from "@/lib/types"

/** 防止后端分页异常时无限翻页。 */
const MAX_PAGES_PER_REFRESH = 50

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * 把按 offset 升序排列的转录分页拼成一份。每页的 `tool_call` 标记里的
 * `childIndex` 是该页 `tool_calls` 内的序号，拼接时要加上前面各页的工具调用数。
 */
export function mergeTranscriptPages(pages: ClaudeSubagentTranscript[]): {
  toolCalls: AgentToolCall[]
  timeline: AgentTranscriptEntry[]
} {
  const toolCalls: AgentToolCall[] = []
  const timeline: AgentTranscriptEntry[] = []
  for (const page of pages) {
    const base = toolCalls.length
    for (const entry of page.timeline) {
      timeline.push(
        entry.type === "tool_call"
          ? { ...entry, childIndex: entry.childIndex + base }
          : entry
      )
    }
    toolCalls.push(...page.tool_calls)
  }
  return { toolCalls, timeline }
}

export function useClaudeAgentTranscript(params: {
  conversationId: string
  agentId: string
  runId?: string | null
}) {
  const { conversationId, agentId, runId } = params
  const [pages, setPages] = useState<ClaudeSubagentTranscript[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [earlierLoading, setEarlierLoading] = useState(false)
  const [earlierError, setEarlierError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)

  const pagesRef = useRef<ClaudeSubagentTranscript[]>([])
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const earlierBusyRef = useRef(false)
  const seqRef = useRef(0)
  const lastSignatureRef = useRef<string | null>(null)
  // 首次加载时才写入真实时间，避免在渲染期调用 Date.now()。
  const lastChangeAtRef = useRef(0)

  const commit = useCallback((next: ClaudeSubagentTranscript[]) => {
    pagesRef.current = next
    setPages(next)
  }, [])

  const read = useCallback(
    (offset?: number, limit?: number) =>
      getClaudeSubagentTranscript({
        conversationId,
        agentId,
        runId: runId ?? null,
        offset,
        limit,
      }),
    [conversationId, agentId, runId]
  )

  const load = useCallback(
    async (initial: boolean) => {
      if (!initial && inFlightRef.current) return
      const seq = ++seqRef.current
      inFlightRef.current = true
      if (initial) lastChangeAtRef.current = Date.now()
      try {
        let tail: ClaudeSubagentTranscript[]
        let from: number | null = null
        if (initial || pagesRef.current.length === 0) {
          // 缺省 offset = 最后一页，后端回填实际 offset。
          tail = [await read()]
        } else {
          // 刷新：从已持有的最后一页起重读，并跟到当前末尾。
          const held = pagesRef.current
          const lastHeld = held[held.length - 1]!
          from = lastHeld.offset
          let page = await read(lastHeld.offset, lastHeld.limit)
          tail = [page]
          for (
            let i = 0;
            i < MAX_PAGES_PER_REFRESH &&
            page.limit > 0 &&
            page.offset + page.limit < page.total;
            i += 1
          ) {
            page = await read(page.offset + page.limit, page.limit)
            tail.push(page)
          }
        }
        if (!mountedRef.current || seq !== seqRef.current) return
        // 读取期间用户可能翻出了更早的页：以提交时刻持有的为准。
        const cutoff = from ?? tail[0]!.offset
        const kept = pagesRef.current.filter((page) => page.offset < cutoff)
        commit([...kept, ...tail])
        setError(null)

        const latest = tail[tail.length - 1]!
        const signature = `${latest.mtime_ms}:${latest.size}:${latest.total}:${latest.finished}`
        if (signature !== lastSignatureRef.current) {
          lastSignatureRef.current = signature
          lastChangeAtRef.current = Date.now()
        }
        if (
          latest.finished ||
          Date.now() - lastChangeAtRef.current >= FOLLOW_IDLE_TIMEOUT_MS
        ) {
          setStopped(true)
        }
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return
        if (pagesRef.current.length === 0) {
          setError(errorMessage(err))
        } else if (
          Date.now() - lastChangeAtRef.current >=
          FOLLOW_IDLE_TIMEOUT_MS
        ) {
          // 刷新失败保留上一份内容，下一拍多半会成功；久无进展才放弃。
          setStopped(true)
        }
      } finally {
        if (seq === seqRef.current) inFlightRef.current = false
        if (mountedRef.current && initial) setLoading(false)
      }
    },
    [read, commit]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    // 在微任务里发起首读，避免在 effect 体内同步触发 setState。
    void Promise.resolve().then(() => load(true))
  }, [load])

  useEffect(() => {
    if (stopped) return
    const timer = window.setInterval(() => void load(false), LIVE_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [stopped, load])

  const loadEarlier = useCallback(async () => {
    const first = pagesRef.current[0]
    if (!first || first.offset <= 0 || earlierBusyRef.current) return
    earlierBusyRef.current = true
    setEarlierLoading(true)
    setEarlierError(null)
    const limit = Math.max(1, Math.min(first.limit, first.offset))
    const offset = first.offset - limit
    try {
      const page = await read(offset, limit)
      if (!mountedRef.current) return
      commit([page, ...pagesRef.current])
    } catch (err) {
      if (mountedRef.current) setEarlierError(errorMessage(err))
    } finally {
      earlierBusyRef.current = false
      if (mountedRef.current) setEarlierLoading(false)
    }
  }, [read, commit])

  const retry = useCallback(() => {
    setError(null)
    setLoading(true)
    setStopped(false)
    lastSignatureRef.current = null
    lastChangeAtRef.current = Date.now()
    void load(true)
  }, [load])

  const merged = useMemo(() => mergeTranscriptPages(pages), [pages])
  const latest = pages.length > 0 ? pages[pages.length - 1]! : null

  return {
    latest,
    merged,
    hasEarlier: pages.length > 0 && pages[0]!.offset > 0,
    loading,
    error,
    earlierLoading,
    earlierError,
    loadEarlier,
    retry,
  }
}

export function useClaudeWorkflowRun(params: {
  conversationId: string
  id: string
}) {
  const { conversationId, id } = params
  const [run, setRun] = useState<ClaudeWorkflowRun | null>(null)
  const [agents, setAgents] = useState<ClaudeWorkflowAgent[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [moreLoading, setMoreLoading] = useState(false)
  const [moreError, setMoreError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)

  const agentsRef = useRef<ClaudeWorkflowAgent[]>([])
  const hasRunRef = useRef(false)
  const mountedRef = useRef(true)
  const inFlightRef = useRef(false)
  const moreBusyRef = useRef(false)
  const seqRef = useRef(0)
  const lastSignatureRef = useRef<string | null>(null)
  // 首次加载时才写入真实时间，避免在渲染期调用 Date.now()。
  const lastChangeAtRef = useRef(0)

  const read = useCallback(
    (offset: number) => getClaudeWorkflowRun({ conversationId, id, offset }),
    [conversationId, id]
  )

  const load = useCallback(
    async (initial: boolean) => {
      if (!initial && inFlightRef.current) return
      const seq = ++seqRef.current
      inFlightRef.current = true
      if (initial) lastChangeAtRef.current = Date.now()
      try {
        // 刷新要保住用户已经翻出来的 agents：从头读到至少同样多。
        const wanted = initial ? 0 : agentsRef.current.length
        const first = await read(0)
        const all = [...first.agents]
        const target = Math.min(wanted, first.total_agents)
        for (
          let i = 0;
          all.length < target && i < MAX_PAGES_PER_REFRESH;
          i += 1
        ) {
          const next = await read(all.length)
          if (next.agents.length === 0) break
          all.push(...next.agents)
        }
        if (!mountedRef.current || seq !== seqRef.current) return
        agentsRef.current = all
        hasRunRef.current = true
        setAgents(all)
        setRun(first)
        setError(null)

        const signature = `${first.mtime_ms}:${first.total_agents}:${first.finished}:${all
          .map((agent) => `${agent.agent_id}=${agent.status}`)
          .join(",")}`
        if (signature !== lastSignatureRef.current) {
          lastSignatureRef.current = signature
          lastChangeAtRef.current = Date.now()
        }
        if (
          first.finished ||
          Date.now() - lastChangeAtRef.current >= FOLLOW_IDLE_TIMEOUT_MS
        ) {
          setStopped(true)
        }
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return
        if (!hasRunRef.current) {
          setError(errorMessage(err))
        } else if (
          Date.now() - lastChangeAtRef.current >=
          FOLLOW_IDLE_TIMEOUT_MS
        ) {
          setStopped(true)
        }
      } finally {
        if (seq === seqRef.current) inFlightRef.current = false
        if (mountedRef.current && initial) setLoading(false)
      }
    },
    [read]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    // 在微任务里发起首读，避免在 effect 体内同步触发 setState。
    void Promise.resolve().then(() => load(true))
  }, [load])

  useEffect(() => {
    if (stopped) return
    const timer = window.setInterval(() => void load(false), LIVE_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [stopped, load])

  const loadMore = useCallback(async () => {
    if (moreBusyRef.current) return
    moreBusyRef.current = true
    setMoreLoading(true)
    setMoreError(null)
    try {
      const page = await read(agentsRef.current.length)
      if (!mountedRef.current) return
      const all = [...agentsRef.current, ...page.agents]
      agentsRef.current = all
      setAgents(all)
      setRun(page)
    } catch (err) {
      if (mountedRef.current) setMoreError(errorMessage(err))
    } finally {
      moreBusyRef.current = false
      if (mountedRef.current) setMoreLoading(false)
    }
  }, [read])

  const retry = useCallback(() => {
    setError(null)
    setLoading(true)
    setStopped(false)
    lastSignatureRef.current = null
    lastChangeAtRef.current = Date.now()
    void load(true)
  }, [load])

  return {
    run,
    agents,
    loading,
    error,
    moreLoading,
    moreError,
    loadMore,
    retry,
  }
}

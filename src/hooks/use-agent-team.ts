"use client"

import { useCallback, useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"

import { teamRequest } from "@/lib/agent-team"
import { toLocalizedErrorMessage } from "@/lib/app-error"
import type {
  TeamAction,
  TeamRequest,
  TeamRun,
  TeamSnapshot,
} from "@/lib/agent-team-types"

/** 活跃团队按这个间隔回读快照；其他窗口的操作由此在约 1.5 秒内可见。 */
export const TEAM_POLL_INTERVAL_MS = 1500

const ACTIVE_RUN_STATUSES = new Set<TeamRun["status"]>([
  "pending",
  "running",
  "paused",
  "pausing",
])

type ErrorSource = "load" | "action" | "poll"

interface TeamStoreState {
  snapshot?: TeamSnapshot
  busy: boolean
  error: unknown | null
  errorSource: ErrorSource | null
}

interface TeamStore {
  state: TeamStoreState
  listeners: Set<() => void>
  queue: Promise<unknown>
  pending: number
  loadStarted: boolean
  pollTimer: ReturnType<typeof setInterval> | null
  pollInFlight: boolean
  /** 每次写入快照后递增，用来丢弃先发出、后返回的轮询结果。 */
  snapshotSeq: number
}

const DISABLED_STATE: TeamStoreState = {
  snapshot: undefined,
  busy: false,
  error: null,
  errorSource: null,
}

const NOOP_SUBSCRIBE = () => () => {}

const stores = new Map<number, TeamStore>()

let operationCounter = 0
function createOperationId(): string {
  operationCounter += 1
  const randomUUID = globalThis.crypto?.randomUUID?.()
  return (
    randomUUID ?? `${Date.now().toString(36)}-${operationCounter.toString(36)}`
  )
}

function storeFor(conversationId: number): TeamStore {
  let store = stores.get(conversationId)
  if (!store) {
    store = {
      state: { busy: false, error: null, errorSource: null },
      listeners: new Set(),
      queue: Promise.resolve(),
      pending: 0,
      loadStarted: false,
      pollTimer: null,
      pollInFlight: false,
      snapshotSeq: 0,
    }
    stores.set(conversationId, store)
  }
  return store
}

function publish(store: TeamStore, patch: Partial<TeamStoreState>) {
  let changed = false
  for (const key of Object.keys(patch) as (keyof TeamStoreState)[]) {
    if (!Object.is(store.state[key], patch[key])) {
      changed = true
      break
    }
  }
  if (!changed) return
  store.state = { ...store.state, ...patch }
  for (const listener of [...store.listeners]) listener()
}

function requestFor(
  conversationId: number,
  action: TeamAction,
  snapshot: TeamSnapshot | undefined
): TeamRequest {
  if (action.op === "get") return { ...action, conversationId }

  // 每次 act 都生成新编号；并发 act 由队列串行执行，取发送时的最新快照版本。
  const request: TeamRequest = {
    ...action,
    conversationId,
    operationId: createOperationId(),
  }
  if (snapshot?.run) {
    request.runId = snapshot.run.id
    request.revision = snapshot.run.revision
  }
  return request
}

function enqueue(
  store: TeamStore,
  source: ErrorSource,
  request: TeamRequest
): Promise<TeamSnapshot> {
  store.pending += 1
  publish(
    store,
    source === "action"
      ? { busy: true, error: null, errorSource: null }
      : { busy: true }
  )

  const task = async () => {
    try {
      const snapshot = await teamRequest(request)
      store.snapshotSeq += 1
      publish(store, { snapshot, error: null, errorSource: null })
      return snapshot
    } catch (error) {
      if (source === "load") store.loadStarted = false
      publish(store, { error, errorSource: source })
      throw error
    }
  }

  const execution = store.queue.then(task, task)
  // 队列不因一次失败而停摆；调用方仍拿到原始 rejection。
  store.queue = execution.then(
    () => undefined,
    () => undefined
  )
  void execution
    .finally(() => {
      store.pending -= 1
      publish(store, { busy: store.pending > 0 })
    })
    .catch(() => {})
  return execution
}

function ensureLoaded(conversationId: number, store: TeamStore) {
  if (store.loadStarted) return
  store.loadStarted = true
  void enqueue(store, "load", { op: "get", conversationId }).catch(() => {})
}

function shouldPoll(state: TeamStoreState): boolean {
  const { snapshot } = state
  if (!snapshot) return false
  const status = snapshot.run?.status
  // 已开启的会话在 completed / canceled 后仍要接收下一次提案；运行中的团队
  // 即使开关已关也要继续跟踪到终态。
  return snapshot.enabled || Boolean(status && ACTIVE_RUN_STATUSES.has(status))
}

function poll(conversationId: number, store: TeamStore) {
  if (store.pollInFlight || store.pending > 0 || !shouldPoll(store.state))
    return

  store.pollInFlight = true
  const seq = store.snapshotSeq
  void teamRequest({ op: "get", conversationId })
    .then((snapshot) => {
      if (seq !== store.snapshotSeq || store.pending > 0) return
      if (store.state.errorSource === "poll") {
        publish(store, { error: null, errorSource: null })
      }
      publish(store, { snapshot })
    })
    .catch((error: unknown) => {
      if (seq !== store.snapshotSeq || store.pending > 0) return
      if (store.state.errorSource === null) {
        publish(store, { error, errorSource: "poll" })
      }
    })
    .finally(() => {
      store.pollInFlight = false
    })
}

function subscribeStore(
  conversationId: number,
  store: TeamStore,
  listener: () => void
) {
  store.listeners.add(listener)
  if (store.listeners.size === 1) {
    ensureLoaded(conversationId, store)
    store.pollTimer = setInterval(
      () => poll(conversationId, store),
      TEAM_POLL_INTERVAL_MS
    )
  }
  return () => {
    store.listeners.delete(listener)
    if (store.listeners.size === 0 && store.pollTimer !== null) {
      clearInterval(store.pollTimer)
      store.pollTimer = null
    }
  }
}

export interface UseAgentTeamResult {
  snapshot: TeamSnapshot | undefined
  act: (action: TeamAction) => Promise<TeamSnapshot>
  busy: boolean
  error: string | null
}

/**
 * 会话级团队状态。`0` 是设置页使用的虚拟会话，`null` / `undefined` 表示禁用。
 * 同一会话的多个入口共享一份状态：只有第一个订阅者触发初始读取和轮询。
 */
export function useAgentTeam(
  conversationId: number | null | undefined
): UseAgentTeamResult {
  const t = useTranslations("TeamRequest")
  const activeId = conversationId == null ? null : conversationId
  const store = activeId === null ? null : storeFor(activeId)

  const subscribe = useCallback(
    (listener: () => void) =>
      activeId === null || store === null
        ? NOOP_SUBSCRIBE()
        : subscribeStore(activeId, store, listener),
    [activeId, store]
  )
  const getSnapshot = useCallback(() => store?.state ?? DISABLED_STATE, [store])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const act = useCallback(
    async (action: TeamAction) => {
      if (activeId === null || store === null) throw new Error(t("disabled"))
      // 版本在点击时冻结；前面排队的请求即使改变了快照，也不能偷换本次核准。
      const request = requestFor(activeId, action, store.state.snapshot)
      return enqueue(store, "action", request)
    },
    [activeId, store, t]
  )

  return {
    snapshot: state.snapshot,
    act,
    busy: state.busy,
    error:
      state.error == null
        ? null
        : toLocalizedErrorMessage(state.error, (key, params) =>
            key === "requestFailed"
              ? t("requestFailed", { error: params?.error ?? "" })
              : key
          ),
  }
}

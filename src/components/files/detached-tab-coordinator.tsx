"use client"

import { useEffect, useLayoutEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import {
  useWorkspaceActions,
  useWorkspaceFileTabs,
  type WorkspaceHandoffPrepareResult,
} from "@/contexts/workspace-context"
import { browserListTabs } from "@/lib/browser/browser-api"
import { getBrowserTabState } from "@/lib/browser/browser-tab-store"
import {
  openDetachedTabChannel,
  type DetachedTabHandler,
  type DetachedTabOperation,
} from "@/lib/detached-tab-channel"
import {
  cancelDetachedTabDrag,
  DETACHED_TAB_DRAG_END_EVENT,
} from "@/lib/detached-tab-gesture"
import {
  abandonDetachedTabHandoff,
  ackDetachedTabHandoff,
  beginDetachedTabHandoff,
  cancelDetachedTabHandoff,
  claimDetachedTabHandoff,
  closeDetachedTabsWindow,
  finalizeDetachedTabHandoff,
  finishDetachedTabHandoff,
  listIncomingDetachedTabHandoffs,
  publishDetachedTabHandoff,
  retireDetachedTabHandoff,
  statusDetachedTabHandoff,
  type DetachedTabHandoffPhase,
} from "@/lib/detached-tab-handoff"
import { inspectDetachedTabDrop } from "@/lib/detached-tab-hit-test"
import {
  consumeNativeDetachedTabDrag,
  listenNativeDetachedTabDrops,
  subscribeNativeDetachedTabRelease,
} from "@/lib/detached-tab-native-drag"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { browserTabBackendId } from "@/lib/file-tab-id"
import {
  getActiveRemoteConnectionId,
  getShellTransport,
  isDesktop,
} from "@/lib/transport"

type Channel = Awaited<ReturnType<typeof openDetachedTabChannel>>
type Prepared = Extract<WorkspaceHandoffPrepareResult, { ok: true }>["prepared"]
type DropTarget = { label: string; index?: number }

export interface DetachedTabMoveTarget {
  label: string
  caption?: string
}

interface HandoffSnapshot {
  prepared: Prepared
  sourceWindowId: string
  index?: number
  requiresLiveBrowser: boolean
}

interface OutgoingHandoff {
  target: string
  prepared: Prepared
  removed: boolean
  fromMenu: boolean
}

interface IncomingHandoff {
  snapshot: HandoffSnapshot
  stagingToken: string
  committed: boolean
}

const canceledPhases = new Set<DetachedTabHandoffPhase>([
  "abandoned",
  "canceled",
  "expired",
  "targetClosed",
])
const BROWSER_BRIDGE_READY_EVENT = "detached-tabs:browser-bridge-ready"
const MOVE_TARGET_TIMEOUT_MS = 1000
const DROP_CONFIRMATION_DELAY_MS = 400
const DROP_CONFIRMATION_DURATION_MS = 10_000

function reportFailedDrop(error: unknown) {
  console.warn("[detached-tabs] 页签拖拽未完成", error)
}

// 每个窗口的前端运行在独立文档中，这里只记录本窗口的监听状态。
let coordinator: {
  channel: Channel
  moveFromMenu: (tabId: string, target: string | null) => Promise<void>
} | null = null
let browserBridgeReady = false

export function setDetachedBrowserBridgeReady(ready: boolean): void {
  browserBridgeReady = ready
  if (ready && typeof window !== "undefined") {
    window.dispatchEvent(new Event(BROWSER_BRIDGE_READY_EVENT))
  }
}

function isWorkspaceWindow(label: string): boolean {
  return (
    label === "main" ||
    label.startsWith("remote-workspace-") ||
    label.startsWith("detached-tabs-")
  )
}

async function inspectMoveTarget(
  channel: Channel,
  label: string,
  tabId: string,
  remoteConnectionId: number | null
) {
  // 先确认连接一致，再把可能含文件路径的页签标识交给对方检测冲突。
  const ready = await channel.request(
    label,
    "ready",
    {},
    MOVE_TARGET_TIMEOUT_MS
  )
  if (!ready.accepted || ready.remoteConnectionId !== remoteConnectionId)
    return null
  const answer = await channel.request(
    label,
    "inspect-move-target",
    { tabId, remoteConnectionId },
    MOVE_TARGET_TIMEOUT_MS
  )
  return answer.accepted === true &&
    answer.remoteConnectionId === remoteConnectionId
    ? answer
    : null
}

export async function listDetachedTabMoveTargets(
  tabId: string
): Promise<DetachedTabMoveTarget[]> {
  const current = coordinator
  if (!isDesktop() || !current) return []
  const source = getCurrentWindowLabel()
  const remoteConnectionId = getActiveRemoteConnectionId()
  const primary =
    remoteConnectionId === null
      ? "main"
      : `remote-workspace-${remoteConnectionId}`
  const { getAllWindows } = await import("@tauri-apps/api/window")
  const windows = (await getAllWindows()).filter(
    ({ label }) =>
      label !== source &&
      (label === primary || label.startsWith("detached-tabs-"))
  )
  const targets = await Promise.allSettled(
    windows.map(async (window) => {
      const { label } = window
      if (!(await window.isVisible())) return null
      const answer = await inspectMoveTarget(
        current.channel,
        label,
        tabId,
        remoteConnectionId
      )
      return answer && { label, caption: answer.caption }
    })
  )
  if (
    coordinator !== current ||
    getActiveRemoteConnectionId() !== remoteConnectionId
  )
    return []
  return targets
    .flatMap((target) =>
      target.status === "fulfilled" && target.value ? [target.value] : []
    )
    .sort((a, b) => {
      if (a.label === primary) return -1
      if (b.label === primary) return 1
      return a.label.localeCompare(b.label)
    })
}

export async function moveDetachedTab(tabId: string, target: string | null) {
  if (!coordinator) throw new Error("页签窗口尚未准备好")
  await coordinator.moveFromMenu(tabId, target)
}

const inspectControl: DetachedTabHandler = async (operation, payload) => {
  if (operation === "ready") {
    return {
      accepted: browserBridgeReady,
      remoteConnectionId: getActiveRemoteConnectionId(),
    }
  }
  if (operation !== "inspect-drop") throw new Error("不支持的页签请求")
  const remoteConnectionId = getActiveRemoteConnectionId()
  if (payload.remoteConnectionId !== remoteConnectionId) {
    return { accepted: false, remoteConnectionId }
  }
  if (!browserBridgeReady) throw new Error("目标窗口尚未准备好")
  if (typeof payload.x !== "number" || typeof payload.y !== "number") {
    throw new Error("页签落点无效")
  }
  const index = inspectDetachedTabDrop({ x: payload.x, y: payload.y })
  return index === null
    ? { accepted: false, remoteConnectionId }
    : { accepted: true, index, remoteConnectionId }
}

/** 先由原生层找到光标下的顶层窗口，再由该窗口判断页签栏。 */
export async function resolveDetachedTabDrop() {
  if (!isDesktop() || !coordinator) throw new Error("页签窗口尚未准备好")
  const current = coordinator.channel
  const hit = await getShellTransport().call<unknown>("detached_tab_hit_test")
  if (!hit || typeof hit !== "object") throw new Error("无法确认页签落点")
  const result = hit as Record<string, unknown>
  if (result.kind === "outside") return null
  if (result.kind === "unsupported") {
    throw new Error("当前窗口系统尚不能安全判断跨窗口拖拽")
  }
  if (
    result.kind !== "window" ||
    typeof result.label !== "string" ||
    !isWorkspaceWindow(result.label) ||
    typeof result.x !== "number" ||
    !Number.isFinite(result.x) ||
    typeof result.y !== "number" ||
    !Number.isFinite(result.y)
  ) {
    throw new Error("无法确认页签落点")
  }
  const answer = await current.request(result.label, "inspect-drop", {
    x: result.x,
    y: result.y,
    remoteConnectionId: getActiveRemoteConnectionId(),
  })
  if (answer.remoteConnectionId !== getActiveRemoteConnectionId()) {
    throw new Error("目标窗口不属于当前工作区")
  }
  if (answer.accepted === false) return null
  if (
    answer.accepted !== true ||
    typeof answer.index !== "number" ||
    !Number.isSafeInteger(answer.index) ||
    answer.index < 0
  ) {
    throw new Error("目标窗口未明确报告页签接收位置")
  }
  return { label: result.label, index: answer.index }
}

function readSnapshot(value: unknown): HandoffSnapshot {
  const snapshot = value as Partial<HandoffSnapshot> | null
  const prepared = snapshot?.prepared
  const tab = prepared?.snapshot?.tab
  if (
    !snapshot ||
    typeof snapshot.sourceWindowId !== "string" ||
    typeof snapshot.requiresLiveBrowser !== "boolean" ||
    typeof prepared?.transferId !== "string" ||
    !tab ||
    tab.id !== prepared.tabId ||
    (tab.kind !== "file" && tab.kind !== "browser")
  ) {
    throw new Error("页签快照无效")
  }
  return {
    sourceWindowId: snapshot.sourceWindowId,
    requiresLiveBrowser: snapshot.requiresLiveBrowser,
    prepared,
    index: snapshot.index,
  }
}

async function readyWindow(connection: Channel, label: string) {
  // 新窗口启动时可能还未注册事件监听。事件超时后再确认是否就绪。
  const expires = performance.now() + 10_000
  while (performance.now() < expires) {
    const answer = await connection
      .request(label, "ready", {}, 2500)
      .catch(() => null)
    if (
      answer?.accepted &&
      answer.remoteConnectionId === getActiveRemoteConnectionId()
    )
      return
    if (answer && answer.remoteConnectionId !== getActiveRemoteConnectionId())
      break
    if (answer) await new Promise((resolve) => window.setTimeout(resolve, 250))
  }
  throw new Error("目标页签窗口尚未就绪")
}

export function DetachedTabCoordinator() {
  const t = useTranslations("Folder.fileWorkspace")
  const actions = useWorkspaceActions()
  const { allFileTabs, fileTabs, activeFileTabId } = useWorkspaceFileTabs()
  const workspace = useRef({
    actions,
    t,
    tabs: allFileTabs ?? fileTabs,
    visibleTabs: fileTabs,
    activeFileTabId,
  })
  useLayoutEffect(() => {
    workspace.current = {
      actions,
      t,
      tabs: allFileTabs ?? fileTabs,
      visibleTabs: fileTabs,
      activeFileTabId,
    }
  }, [actions, allFileTabs, fileTabs, activeFileTabId, t])

  useEffect(() => {
    if (!isDesktop()) return
    const label = getCurrentWindowLabel()
    if (!isWorkspaceWindow(label)) return
    let disposed = false
    let owned: Channel | null = null
    let stopNativeDrops: (() => void) | undefined
    let stopNativeRelease: (() => void) | undefined
    let confirmationTimer: number | undefined
    let confirmationToast: string | number | undefined
    const dragging = new Set<string>()
    const outgoing = new Map<string, OutgoingHandoff>()
    const incoming = new Map<string, IncomingHandoff>()
    const receiving = new Map<string, Promise<void>>()
    let retry: number | undefined
    let reconciling = false
    const query = (id: string) => statusDetachedTabHandoff(id).catch(() => null)

    function discardIncoming(id: string) {
      const previous = incoming.get(id)
      if (previous && !previous.committed) {
        workspace.current.actions.abortIncomingWorkspaceTab(
          previous.stagingToken
        )
      }
      incoming.delete(id)
    }

    async function advanceTarget(id: string) {
      let phase = await query(id)
      if (disposed || !phase) return
      if (canceledPhases.has(phase) || phase === "published") {
        discardIncoming(id)
        return
      }

      let transfer = incoming.get(id)
      if (!transfer) {
        // 文档重载后，原生代理会轮换目标令牌；快照中的源交接 ID 保持不变。
        const snapshot = readSnapshot(await claimDetachedTabHandoff(id))
        if (disposed) return
        const staged = workspace.current.actions.stageIncomingWorkspaceTab({
          windowId: label,
          sourceWindowId: snapshot.sourceWindowId,
          prepared: snapshot.prepared,
          index: snapshot.index,
        })
        if (!staged.ok) {
          if (
            phase === "offered" ||
            phase === "claimed" ||
            phase === "accepted" ||
            phase === "finalizing"
          ) {
            await abandonDetachedTabHandoff(id)
          }
          return
        }
        transfer = {
          snapshot,
          stagingToken: staged.stagingToken,
          committed: false,
        }
        incoming.set(id, transfer)
      }

      if (phase === "offered" || phase === "claimed") {
        phase = await ackDetachedTabHandoff(id).catch(() => query(id))
      }
      if (disposed) return
      if (
        phase === "finalizing" ||
        phase === "sourceClosed" ||
        phase === "sourceClosedAfterAcceptance"
      ) {
        phase = await finalizeDetachedTabHandoff(id).catch(async () => {
          const actual = await query(id)
          if (actual !== "finalizing") return actual
          // 仍在提交前的状态，撤销也必须由后端裁决。保留暂存直到取得终态。
          return abandonDetachedTabHandoff(id).catch(() => query(id))
        })
      }
      if (!disposed && phase && canceledPhases.has(phase)) discardIncoming(id)
      if (disposed || phase !== "retired") return

      const { snapshot, stagingToken } = transfer
      if (!transfer.committed) {
        const backendId = browserTabBackendId(snapshot.prepared.tabId)
        if (backendId) {
          // 重载后的清扫可能已经列出移入的页面。等清扫全部返回，再发布并解除保护。
          if (!browserBridgeReady) return
          const live = (await browserListTabs()).find(
            (tab) => tab.tabId === backendId
          )
          if (disposed || (!live && snapshot.requiresLiveBrowser)) return
          const hydrated = workspace.current.actions.hydrateBrowserHandoff({
            stagingToken,
            state: live ?? null,
          })
          if (!hydrated.ok) return
        }
        const committed =
          await workspace.current.actions.commitIncomingWorkspaceTab({
            windowId: label,
            stagingToken,
          })
        if (!committed.ok) return
        transfer.committed = true
        workspace.current.actions.switchFileTab(committed.tabId)
      }
      if (disposed) return
      const published = await publishDetachedTabHandoff(id).catch(() =>
        query(id)
      )
      if (published === "published") incoming.delete(id)
    }

    function receive(id: string) {
      const inFlight = receiving.get(id)
      if (inFlight) return inFlight
      const next = advanceTarget(id).finally(() => receiving.delete(id))
      receiving.set(id, next)
      return next
    }

    const handleControl: DetachedTabHandler = async (
      operation,
      payload,
      source
    ) => {
      if (operation === "ready" || operation === "inspect-drop") {
        return inspectControl(operation, payload, source)
      }
      if (operation === "inspect-move-target") {
        const remoteConnectionId = getActiveRemoteConnectionId()
        const { tabs, visibleTabs, activeFileTabId } = workspace.current
        if (
          disposed ||
          !browserBridgeReady ||
          source === label ||
          !isWorkspaceWindow(source) ||
          payload.remoteConnectionId !== remoteConnectionId ||
          !payload.tabId ||
          tabs.some((tab) => tab.id === payload.tabId)
        ) {
          return { accepted: false, remoteConnectionId }
        }
        const active = visibleTabs.find((tab) => tab.id === activeFileTabId)
        const tabTitle =
          active?.kind === "browser" && getBrowserTabState(active.id)?.title
        const caption = (tabTitle || active?.title)
          ?.trim()
          .slice(0, 128)
          .replace(/[\uD800-\uDBFF]$/, "")
        return {
          accepted: true,
          remoteConnectionId,
          ...(caption ? { caption } : {}),
        }
      }
      if (operation === "native-drop") {
        const { gestureId, index, remoteConnectionId } = payload
        if (
          disposed ||
          !gestureId ||
          index === undefined ||
          source === label ||
          !isWorkspaceWindow(source) ||
          remoteConnectionId !== getActiveRemoteConnectionId()
        ) {
          return { accepted: false }
        }
        const tabId = consumeNativeDetachedTabDrag(gestureId)
        if (!tabId) return { accepted: false }
        await dropTab(tabId, index === null ? null : { label: source, index })
        return { accepted: true }
      }
      if (payload.transferId && !disposed) {
        // 请求只用于唤醒目标。领取及每个阶段均以当前窗口身份调用本机代理。
        await receive(payload.transferId)
        if (!(await query(payload.transferId))) recoverIncoming()
        return {}
      }
      throw new Error("无效的页签交接信号")
    }

    async function advanceSource(id: string, transfer: OutgoingHandoff) {
      const { prepared, target } = transfer
      const signal = (operation: DetachedTabOperation) =>
        owned?.request(target, operation, { transferId: id }).catch(() => null)

      let phase = await query(id)
      if (disposed || !phase) return
      if (phase === "offered" || phase === "claimed") {
        await signal("prepare-transfer")
        phase = await query(id)
        if (phase === "offered" || phase === "claimed") {
          phase = await cancelDetachedTabHandoff(id).catch(() => query(id))
        }
      }
      if (disposed) return
      if (phase === "accepted") {
        phase = await finishDetachedTabHandoff(id).catch(() => query(id))
      }
      if (phase === "finalizing") {
        await signal("accept-transfer")
        phase = await query(id)
      }
      if (disposed) return
      if (phase === "finished") {
        if (!transfer.removed) {
          const result =
            await workspace.current.actions.finishWorkspaceTabHandoff({
              windowId: label,
              prepared,
            })
          if (!result.ok) return
          transfer.removed = true
        }
        if (disposed) return
        phase = await retireDetachedTabHandoff(id).catch(() => query(id))
      }
      if (phase === "retired") {
        await signal("finish-transfer")
        phase = await query(id)
      }
      if (disposed) return
      if (phase && canceledPhases.has(phase)) {
        workspace.current.actions.abortWorkspaceTabHandoff({
          windowId: label,
          transferId: id,
        })
        outgoing.delete(id)
        if (transfer.fromMenu) toast.error(workspace.current.t("moveTabFailed"))
        void signal("cancel-transfer")
      }
      if (phase === "published") {
        outgoing.delete(id)
        if (
          label.startsWith("detached-tabs-") &&
          workspace.current.tabs.length === 0
        ) {
          await closeDetachedTabsWindow()
        }
      }
    }

    function reconcile() {
      if (disposed || reconciling || outgoing.size === 0) return
      reconciling = true
      void Promise.allSettled(
        Array.from(outgoing, ([id, move]) => advanceSource(id, move))
      ).then(() => {
        reconciling = false
        if (!disposed && outgoing.size > 0)
          retry = window.setTimeout(reconcile, 1000)
      })
    }

    function recoverIncoming() {
      void listIncomingDetachedTabHandoffs()
        .then((ids) => {
          if (!disposed) {
            return Promise.allSettled(
              Array.from(new Set([...ids, ...incoming.keys()]), receive)
            )
          }
        })
        .catch(() => {})
    }

    async function moveFromMenu(tabId: string, target: string | null) {
      if (target !== null) {
        const remoteConnectionId = getActiveRemoteConnectionId()
        if (
          !owned ||
          target === label ||
          !isWorkspaceWindow(target) ||
          !(await inspectMoveTarget(
            owned,
            target,
            tabId,
            remoteConnectionId
          )) ||
          getActiveRemoteConnectionId() !== remoteConnectionId
        ) {
          throw new Error("目标页签窗口不可用")
        }
      }
      await dropTab(tabId, target === null ? null : { label: target }, true)
    }

    async function dropTab(
      tabId: string,
      explicitTarget?: DropTarget | null,
      fromMenu = false
    ) {
      if (
        disposed ||
        !owned ||
        dragging.has(tabId) ||
        !workspace.current.tabs.some((tab) => tab.id === tabId)
      ) {
        if (fromMenu) throw new Error("源页签不可用")
        return
      }
      dragging.add(tabId)
      try {
        const drop =
          explicitTarget === undefined
            ? await resolveDetachedTabDrop()
            : explicitTarget
        if (disposed || drop?.label === label) return
        const result = workspace.current.actions.prepareWorkspaceTabHandoff({
          windowId: label,
          tabId,
        })
        if (!result.ok) {
          if (fromMenu) throw new Error("无法冻结源页签")
          return
        }
        const { prepared } = result
        const id = prepared.transferId
        const abort = () =>
          workspace.current.actions.abortWorkspaceTabHandoff({
            windowId: label,
            transferId: id,
          })
        let target: string
        try {
          // 创建新窗口会使源窗口失焦。此时源缓冲已冻结，可保留未保存的状态。
          target =
            drop?.label ??
            (await getShellTransport().call<string>(
              "open_detached_tabs_window"
            ))
          if (!drop) await readyWindow(owned, target)
        } catch (error) {
          abort()
          throw error
        }
        if (disposed) {
          abort()
          return
        }
        const requiresLiveBrowser =
          prepared.snapshot.tab.kind === "browser" &&
          Boolean(getBrowserTabState(tabId))
        const snapshot: HandoffSnapshot = {
          prepared,
          sourceWindowId: label,
          index: drop?.index,
          requiresLiveBrowser,
        }
        try {
          await beginDetachedTabHandoff({
            targetWindow: target,
            tabId,
            transferId: id,
            snapshot,
            requiresLiveBrowser,
          })
        } catch (error) {
          // 结构化命令拒绝且没有记录，才确认本次 begin 没有交接对象。
          const phase = await query(id)
          if (!phase && error && typeof error === "object" && "code" in error) {
            abort()
            if (fromMenu) throw error
            return
          }
        }
        if (!disposed) {
          outgoing.set(id, { prepared, target, removed: false, fromMenu })
          reconcile()
        }
      } finally {
        dragging.delete(tabId)
      }
    }

    function onDragEnd(event: Event) {
      const id: unknown = (event as CustomEvent<unknown>).detail
      if (typeof id === "string") {
        void dropTab(id).catch(reportFailedDrop)
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || !cancelDetachedTabDrag()) return
      event.preventDefault()
      event.stopPropagation()
    }

    function dismissDropConfirmation() {
      window.clearTimeout(confirmationTimer)
      if (confirmationToast !== undefined) {
        toast.dismiss(confirmationToast)
        confirmationToast = undefined
      }
    }

    void openDetachedTabChannel(label, handleControl)
      .then((opened) => {
        if (disposed) {
          opened.close()
          return
        }
        owned = opened
        coordinator = { channel: opened, moveFromMenu }
        window.addEventListener(DETACHED_TAB_DRAG_END_EVENT, onDragEnd)
        window.addEventListener("keydown", onKeyDown, true)
        stopNativeRelease = subscribeNativeDetachedTabRelease((release) => {
          dismissDropConfirmation()
          if (!release) return
          // 先给跨窗口的落点回执留一点时间。实际放入和手动确认共用同一个凭证。
          confirmationTimer = window.setTimeout(() => {
            const { t, tabs } = workspace.current
            if (!tabs.some((tab) => tab.id === release.tabId)) return
            confirmationToast = toast(t("tabDropUnconfirmed"), {
              duration: DROP_CONFIRMATION_DURATION_MS,
              action: {
                label: t("detachTabInNewWindow"),
                onClick: () => {
                  const tabId = consumeNativeDetachedTabDrag(
                    release.gestureId,
                    "confirmDetach"
                  )
                  if (tabId) void dropTab(tabId, null).catch(reportFailedDrop)
                },
              },
            })
          }, DROP_CONFIRMATION_DELAY_MS)
        })
        stopNativeDrops = listenNativeDetachedTabDrops(
          ({ sourceWindow, gestureId, index }) => {
            if (disposed) return
            if (sourceWindow === label) {
              const tabId = consumeNativeDetachedTabDrag(gestureId)
              if (!tabId) return
              if (index === null) {
                void dropTab(tabId, null).catch(reportFailedDrop)
                return
              }
              const { visibleTabs, actions } = workspace.current
              const from = visibleTabs.findIndex((tab) => tab.id === tabId)
              if (from < 0) return
              const next = visibleTabs.slice()
              const [tab] = next.splice(from, 1)
              // 落点基于移除之前的页签栏，越过源位置时减去源页签所占的一格。
              next.splice(from < index ? index - 1 : index, 0, tab)
              actions.reorderFileTabs(next)
              return
            }
            if (!browserBridgeReady) return
            void opened
              .request(sourceWindow, "native-drop", {
                gestureId,
                index,
                remoteConnectionId: getActiveRemoteConnectionId(),
              })
              .catch(() => {})
          }
        )
        window.addEventListener("focus", recoverIncoming)
        window.addEventListener(BROWSER_BRIDGE_READY_EVENT, recoverIncoming)
        recoverIncoming()
      })
      .catch((error: unknown) => {
        console.error("[detached-tabs] 无法启动窗口通信:", error)
      })
    return () => {
      disposed = true
      window.clearTimeout(retry)
      window.removeEventListener(DETACHED_TAB_DRAG_END_EVENT, onDragEnd)
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("focus", recoverIncoming)
      window.removeEventListener(BROWSER_BRIDGE_READY_EVENT, recoverIncoming)
      stopNativeDrops?.()
      stopNativeRelease?.()
      dismissDropConfirmation()
      if (coordinator?.channel === owned) coordinator = null
      owned?.close()
      browserBridgeReady = false
    }
  }, [])
  return null
}

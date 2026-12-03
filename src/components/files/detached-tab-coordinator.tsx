"use client"

import { useEffect } from "react"

import {
  openDetachedTabChannel,
  type DetachedTabHandler,
} from "@/lib/detached-tab-channel"
import { inspectDetachedTabDrop } from "@/lib/detached-tab-hit-test"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import {
  getActiveRemoteConnectionId,
  getShellTransport,
  isDesktop,
} from "@/lib/transport"

type Channel = Awaited<ReturnType<typeof openDetachedTabChannel>>

// 每个窗口的前端运行在独立文档中，这里只记录本窗口的监听状态。
let channel: Channel | null = null
let browserBridgeReady = false

export function setDetachedBrowserBridgeReady(ready: boolean): void {
  browserBridgeReady = ready
}

function isWorkspaceWindow(label: string): boolean {
  return (
    label === "main" ||
    label.startsWith("remote-workspace-") ||
    label.startsWith("detached-tabs-")
  )
}

const handleControl: DetachedTabHandler = async (operation, payload) => {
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
  if (!isDesktop() || !channel) throw new Error("页签窗口尚未准备好")
  const current = channel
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

/** 接收窗口只测量自己的页签栏；实际交接仍须由原生通道校验身份。 */
export function DetachedTabCoordinator() {
  useEffect(() => {
    if (!isDesktop()) return
    let disposed = false
    let owned: Channel | null = null
    void openDetachedTabChannel(getCurrentWindowLabel(), handleControl)
      .then((opened) => {
        if (disposed) {
          opened.close()
          return
        }
        owned = opened
        channel = opened
      })
      .catch((error: unknown) => {
        console.error("[detached-tabs] 无法启动窗口通信:", error)
      })
    return () => {
      disposed = true
      if (channel === owned) channel = null
      owned?.close()
      browserBridgeReady = false
    }
  }, [])
  return null
}

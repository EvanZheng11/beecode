import { getShellTransport } from "@/lib/transport"

export type DetachedTabHandoffPhase =
  | "offered"
  | "claimed"
  | "accepted"
  | "finalizing"
  | "finished"
  | "retired"
  | "published"
  | "abandoned"
  | "canceled"
  | "expired"
  | "sourceClosed"
  | "sourceClosedAfterAcceptance"
  | "targetClosed"

/** 文件缓冲只通过受目标窗口身份校验的 IPC 传递，不进入窗口事件。 */
export function beginDetachedTabHandoff(params: {
  targetWindow: string
  tabId: string
  transferId: string
  snapshot: unknown
  requiresLiveBrowser?: boolean
}): Promise<string> {
  return getShellTransport().call<string>("begin_detached_tab_handoff", params)
}

export function claimDetachedTabHandoff(transferId: string): Promise<unknown> {
  return getShellTransport().call<unknown>("claim_detached_tab_handoff", {
    transferId,
  })
}

export function ackDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "ack_detached_tab_handoff",
    { transferId }
  )
}

export function statusDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "status_detached_tab_handoff",
    { transferId }
  )
}

export function finishDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "finish_detached_tab_handoff",
    { transferId }
  )
}

export function finalizeDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "finalize_detached_tab_handoff",
    { transferId }
  )
}

export function abandonDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "abandon_detached_tab_handoff",
    { transferId }
  )
}

export function retireDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "retire_detached_tab_handoff",
    { transferId }
  )
}

export function publishDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "publish_detached_tab_handoff",
    { transferId }
  )
}

export function listIncomingDetachedTabHandoffs(): Promise<string[]> {
  return getShellTransport().call<string[]>(
    "list_incoming_detached_tab_handoffs"
  )
}

export function closeDetachedTabsWindow(): Promise<void> {
  return getShellTransport().call<void>("close_detached_tabs_window")
}

export function cancelDetachedTabHandoff(
  transferId: string
): Promise<DetachedTabHandoffPhase> {
  return getShellTransport().call<DetachedTabHandoffPhase>(
    "cancel_detached_tab_handoff",
    { transferId }
  )
}

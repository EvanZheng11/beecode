// 独立窗口（`detached-tabs-*`）里没有会话页签，页签树和输入框都在开它的那个
// 工作区窗口里。所以「把页面发给会话」在这些窗口里要跨窗口走一趟：本文件只
// 负责这一趟，怎么选中目标会话、收到的东西长什么样，仍由原来的两处决定
// （`browser-page-handoff.tsx` 与 `session-attachment-events.ts`）。
//
// 事件里的页面内容必须先是可序列化的：Tauri 事件按 JSON 传递，`File`/`Blob`
// 会变成 `{}`，所以图片统一转成 base64 再走，接收端重新装回 `File`。
import { emitAttachPageToSession } from "@/lib/session-attachment-events"
import { randomUUID } from "@/lib/utils"
import { disposeTauriListener } from "@/lib/tauri-listener"
import { getActiveRemoteConnectionId, isDesktop } from "@/lib/transport"

import { getCurrentWindowLabel } from "./window-label"

/** 同 `commands/detached_tab_handoff.rs` 与 `windows.rs` 里的前缀。 */
export const DETACHED_TABS_PREFIX = "detached-tabs-"

/** 工作区窗口广播「我这里现在停在哪个会话上」。 */
export const PAGE_HANDOFF_PRESENCE_EVENT = "codeg:browser-page-handoff-presence"
export const PAGE_HANDOFF_PRESENCE_REQUEST_EVENT =
  "codeg:browser-page-handoff-presence-request"
/** 独立窗口把页面交给工作区窗口。 */
export const PAGE_HANDOFF_SEND_EVENT = "codeg:browser-page-handoff-send"
/** 工作区窗口的回答：有没有会话输入框真的收下它。 */
export const PAGE_HANDOFF_REPLY_EVENT = "codeg:browser-page-handoff-reply"

/** 跨窗口能带的内容：`File` 换成 base64。 */
export interface PageHandoffImage {
  mime: string
  data: string
  name: string
}

export interface PageHandoffTransfer {
  label: string
  text: string
  uri: string
  image?: PageHandoffImage
}

/** 工作区窗口的可接收状态。`conversationTabId` 为空表示它没停在会话上。 */
export interface PageHandoffPresence {
  /** 发广播的窗口自己的 label（`main` / `remote-workspace-*`）。 */
  windowLabel: string
  /** 该窗口所属的远程连接；本机为 null。跨连接永远不匹配。 */
  remoteConnectionId: number | null
  conversationTabId: string | null
}

export interface PageHandoffSendRequest {
  requestId: string
  /** 请谁回答：请求方自己的 label。 */
  sourceWindow: string
  remoteConnectionId: number | null
  conversationTabId: string
  page: PageHandoffTransfer
}

export interface PageHandoffSendReply {
  requestId: string
  accepted: boolean
}

/** 页面的去向：本窗口的会话，或者转交给工作区窗口里那个会话。 */
export interface PageHandoffTarget {
  conversationTabId: string
  /** null 表示就在本窗口投递。 */
  relayWindow: string | null
}

/** 应答方必须在这么久内回答，否则当作没人接收。 */
const REPLY_TIMEOUT_MS = 4000
/** 广播过了这么久没再听一遍就当它不在了：窗口被销毁不会有告别消息。 */
const PRESENCE_TTL_MS = 12_000

// ── 谁现在能接收 ────────────────────────────────────────────────────────────
// 每个窗口的文档各自记。只有工作区窗口广播，独立窗口只读，不写回。
interface Peer {
  presence: PageHandoffPresence
  at: number
}

const peers = new Map<string, Peer>()
const peerListeners = new Set<() => void>()
let peerSnapshot: readonly PageHandoffPresence[] = []

function publishPeers(): void {
  const now = Date.now()
  const fresh: Peer[] = []
  for (const [label, peer] of peers) {
    if (now - peer.at > PRESENCE_TTL_MS) {
      peers.delete(label)
      continue
    }
    fresh.push(peer)
  }
  // 最近广播的排在后面：选目标时从后往前找。
  fresh.sort((a, b) => a.at - b.at)
  peerSnapshot = fresh.map((peer) => peer.presence)
  for (const listener of [...peerListeners]) listener()
}

/** 记下一个工作区窗口的广播。 */
export function notePageHandoffPresence(presence: PageHandoffPresence): void {
  peers.set(presence.windowLabel, { presence, at: Date.now() })
  publishPeers()
}

/** 用 `useSyncExternalStore` 订阅：收到的广播列表。 */
export function subscribePageHandoffPeers(listener: () => void): () => void {
  peerListeners.add(listener)
  return () => {
    peerListeners.delete(listener)
  }
}

export function pageHandoffPeers(): readonly PageHandoffPresence[] {
  return peerSnapshot
}

/** 丢掉久未再听到的广播。窗口被销毁不会有告别消息，下一次广播也不会来。 */
export function sweepPageHandoffPeers(): void {
  publishPeers()
}

/** 仅测试用：模块级广播表不能跨用例残留。 */
export function resetPageHandoffPeersForTests(): void {
  peers.clear()
  peerSnapshot = []
}

/** 只有工作区窗口能接收：`main`、`remote-workspace-*`。 */
export function isWorkspaceHostLabel(label: string): boolean {
  return label === "main" || /^remote-workspace-[1-9]\d*$/.test(label)
}

export function pageHandoffWorkspaceLabel(
  remoteConnectionId: number | null
): string {
  return remoteConnectionId === null
    ? "main"
    : `remote-workspace-${remoteConnectionId}`
}

/** 独立页签窗口：没有页签栏，也没有会话，页面只能交给开它的工作区窗口。 */
export function isDetachedTabsWindow(
  label: string = getCurrentWindowLabel()
): boolean {
  return label.startsWith(DETACHED_TABS_PREFIX)
}

/** 独立窗口该把页面交给谁。
 *
 * 只认同一个工作区：远程连接必须完全一致（本机窗口只认本机），本机窗口只认
 * 没有连接的那个。有多个时取最近广播的那个，并且只在它确实停在会话上时才给
 * 答案 —— 没有会话就没有可以落进去的输入框，宁可不给，也不猜一个。
 */
export function pageHandoffRelay(
  peersNow: readonly PageHandoffPresence[],
  remoteConnectionId: number | null,
  selfLabel: string = getCurrentWindowLabel()
): { relayWindow: string; conversationTabId: string } | null {
  const relayWindow = pageHandoffWorkspaceLabel(remoteConnectionId)
  if (relayWindow === selfLabel) return null
  for (let index = peersNow.length - 1; index >= 0; index--) {
    const peer = peersNow[index]
    if (peer.windowLabel !== relayWindow) continue
    if (peer.remoteConnectionId !== remoteConnectionId) continue
    if (!peer.conversationTabId) continue
    return {
      relayWindow,
      conversationTabId: peer.conversationTabId,
    }
  }
  return null
}

function isConnectionId(value: unknown): value is number | null {
  return (
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0)
  )
}

function isImage(value: unknown): value is PageHandoffImage {
  if (!value || typeof value !== "object") return false
  const image = value as Record<string, unknown>
  return (
    typeof image.mime === "string" &&
    image.mime.startsWith("image/") &&
    typeof image.data === "string" &&
    typeof image.name === "string" &&
    image.name.length > 0
  )
}

export function isPageHandoffPresence(
  value: unknown
): value is PageHandoffPresence {
  if (!value || typeof value !== "object") return false
  const presence = value as Record<string, unknown>
  return (
    typeof presence.windowLabel === "string" &&
    isWorkspaceHostLabel(presence.windowLabel) &&
    isConnectionId(presence.remoteConnectionId) &&
    (presence.conversationTabId === null ||
      (typeof presence.conversationTabId === "string" &&
        presence.conversationTabId.length > 0))
  )
}

export function isPageHandoffSendRequest(
  value: unknown
): value is PageHandoffSendRequest {
  if (!value || typeof value !== "object") return false
  const request = value as Record<string, unknown>
  const page = request.page as Record<string, unknown> | undefined
  return (
    typeof request.requestId === "string" &&
    request.requestId.length > 0 &&
    typeof request.sourceWindow === "string" &&
    isDetachedTabsWindow(request.sourceWindow) &&
    isConnectionId(request.remoteConnectionId) &&
    typeof request.conversationTabId === "string" &&
    request.conversationTabId.length > 0 &&
    !!page &&
    typeof page.label === "string" &&
    typeof page.text === "string" &&
    typeof page.uri === "string" &&
    (page.image === undefined || isImage(page.image))
  )
}

/** 读成 data URL：`FileReader` 在处理 base64 的编码上比手写循环更可靠，
 *  也省下几兆字节的大数组。 */
function readAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const reader = new FileReader()
      reader.onload = () =>
        resolve(typeof reader.result === "string" ? reader.result : null)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(file)
    } catch {
      resolve(null)
    }
  })
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** 跨窗口要带图片时把 `File` 换成 base64；事件本身按 JSON 传递。 */
export async function pageHandoffImage(
  file: File
): Promise<PageHandoffImage | undefined> {
  const url = await readAsDataUrl(file)
  const comma = url ? url.indexOf(",") : -1
  if (!url || comma < 0) return undefined
  const media = /^data:([^;,]+)/.exec(url)?.[1]
  return {
    mime: file.type || media || "image/png",
    data: url.slice(comma + 1),
    name: file.name || "page.png",
  }
}

/** 接收端把带过来的图片装回 `File`；坏数据返回 undefined。 */
export function pageHandoffFile(image: PageHandoffImage): File | undefined {
  try {
    return new File([fromBase64(image.data)], image.name, { type: image.mime })
  } catch {
    return undefined
  }
}

/** 把页面送进它该去的会话。返回会话输入框是否真的收下它。
 *
 *  独立窗口走工作区窗口，那里没有输入框、或者那是一个已经关掉的会话，都会
 *  得到 false —— 与同窗口内没人接收时的回答一致。 */
export async function deliverPageHandoff(
  target: PageHandoffTarget,
  page: {
    label: string
    text: string
    uri: string
    image?: File
  }
): Promise<boolean> {
  if (!target.relayWindow) {
    return emitAttachPageToSession({
      tabId: target.conversationTabId,
      label: page.label,
      text: page.text,
      uri: page.uri,
      image: page.image,
    })
  }
  if (!isDesktop()) return false
  const remoteConnectionId = getActiveRemoteConnectionId()
  if (target.relayWindow !== pageHandoffWorkspaceLabel(remoteConnectionId))
    return false
  const image = page.image ? await pageHandoffImage(page.image) : undefined
  if (page.image && !image) return false
  return sendPageHandoff(target.relayWindow, remoteConnectionId, {
    conversationTabId: target.conversationTabId,
    page: {
      label: page.label,
      text: page.text,
      uri: page.uri,
      image,
    },
  })
}

/** 交给 `relayWindow` 的会话，并等它的回答。没有回答按没人接收处理。 */
async function sendPageHandoff(
  relayWindow: string,
  remoteConnectionId: number | null,
  request: { conversationTabId: string; page: PageHandoffTransfer }
): Promise<boolean> {
  const requestId = randomUUID()
  const sourceWindow = getCurrentWindowLabel()
  const { emitTo, listen } = await import("@tauri-apps/api/event")
  let settled = false
  let stop: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const answer = await new Promise<boolean>((resolve) => {
    const settle = (accepted: boolean) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(accepted)
    }
    timer = setTimeout(() => settle(false), REPLY_TIMEOUT_MS)
    void listen<PageHandoffSendReply>(
      PAGE_HANDOFF_REPLY_EVENT,
      (event) => {
        const reply = event.payload
        if (!reply || reply.requestId !== requestId) return
        settle(reply.accepted === true)
      },
      { target: { kind: "WebviewWindow", label: sourceWindow } }
    )
      .then((off) => {
        if (settled) {
          disposeTauriListener(off, "page-handoff")
          return
        }
        stop = off
        return emitTo(relayWindow, PAGE_HANDOFF_SEND_EVENT, {
          requestId,
          sourceWindow,
          remoteConnectionId,
          conversationTabId: request.conversationTabId,
          page: request.page,
        } satisfies PageHandoffSendRequest)
      })
      .catch((error: unknown) => {
        console.warn("[page-handoff] 无法把页面交给工作区窗口:", error)
        settle(false)
      })
  })

  disposeTauriListener(stop, "page-handoff")
  return answer
}

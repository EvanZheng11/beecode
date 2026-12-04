import { randomUUID } from "@/lib/utils"
import { disposeTauriListener } from "@/lib/tauri-listener"

const EVENT = "detached-tabs://exchange"
const REQUEST_TIMEOUT_MS = 5000

export type DetachedTabOperation =
  | "ready"
  | "inspect-drop"
  | "inspect-move-target"
  | "native-drop"
  | "prepare-transfer"
  | "accept-transfer"
  | "finish-transfer"
  | "cancel-transfer"
  | "status-transfer"

/** 事件只携带控制信息；文件缓冲等内容必须走有调用方校验的交接通道。 */
export interface DetachedTabSignal {
  transferId?: string
  gestureId?: string
  tabId?: string
  x?: number
  y?: number
  index?: number | null
  accepted?: boolean
  status?: string
  remoteConnectionId?: number | null
  caption?: string
}

interface RequestMessage {
  kind: "request"
  id: string
  source: string
  operation: DetachedTabOperation
  payload: DetachedTabSignal
}

interface ResponseMessage {
  kind: "response"
  id: string
  source: string
  ok: boolean
  payload?: DetachedTabSignal
}

type Message = RequestMessage | ResponseMessage

interface PendingRequest {
  target: string
  resolve: (value: DetachedTabSignal) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ChannelTransport {
  send: (target: string, message: Message) => Promise<void>
  subscribe: (handler: (message: unknown) => void) => Promise<() => void>
}

export type DetachedTabHandler = (
  operation: DetachedTabOperation,
  payload: DetachedTabSignal,
  source: string
) => Promise<DetachedTabSignal>

const OPERATIONS: readonly string[] = [
  "ready",
  "inspect-drop",
  "inspect-move-target",
  "native-drop",
  "prepare-transfer",
  "accept-transfer",
  "finish-transfer",
  "cancel-transfer",
  "status-transfer",
]

function isSignal(value: unknown): value is DetachedTabSignal {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const signal = value as Record<string, unknown>
  return Object.entries(signal).every(([key, item]) => {
    switch (key) {
      case "transferId":
      case "gestureId":
      case "status":
      case "caption":
        return typeof item === "string" && item.length <= 128
      case "tabId":
        return typeof item === "string" && item.length <= 8192
      case "x":
      case "y":
        return typeof item === "number" && Number.isFinite(item)
      case "index":
        return (
          item === null ||
          (typeof item === "number" && Number.isSafeInteger(item) && item >= 0)
        )
      case "accepted":
        return typeof item === "boolean"
      case "remoteConnectionId":
        return (
          item === null ||
          (typeof item === "number" && Number.isSafeInteger(item) && item > 0)
        )
      default:
        return false
    }
  })
}

function isMessage(value: unknown): value is Message {
  if (!value || typeof value !== "object") return false
  const message = value as Record<string, unknown>
  if (
    typeof message.id !== "string" ||
    !message.id ||
    typeof message.source !== "string" ||
    !message.source
  ) {
    return false
  }
  if (message.kind === "response") {
    return (
      typeof message.ok === "boolean" &&
      (!message.ok || isSignal(message.payload))
    )
  }
  return (
    message.kind === "request" &&
    typeof message.operation === "string" &&
    OPERATIONS.includes(message.operation) &&
    isSignal(message.payload)
  )
}

/** 标签仅用于匹配回复，身份和最终状态仍需由原生交接通道校验。 */
export async function createDetachedTabChannel(
  label: string,
  transport: ChannelTransport,
  handler: DetachedTabHandler
) {
  const pending = new Map<string, PendingRequest>()
  let closed = false
  const unsubscribe = await transport.subscribe((value) => {
    if (closed || !isMessage(value)) return
    if (value.kind === "response") {
      const request = pending.get(value.id)
      if (!request || request.target !== value.source) return
      pending.delete(value.id)
      clearTimeout(request.timer)
      if (value.ok && value.payload) request.resolve(value.payload)
      else request.reject(new Error("目标窗口未能处理页签请求"))
      return
    }

    void Promise.resolve()
      .then(() => handler(value.operation, value.payload, value.source))
      .then(
        (payload) => {
          if (closed) return
          if (!isSignal(payload)) {
            return transport.send(value.source, {
              kind: "response",
              id: value.id,
              source: label,
              ok: false,
            })
          }
          return transport.send(value.source, {
            kind: "response",
            id: value.id,
            source: label,
            ok: true,
            payload,
          })
        },
        () => {
          if (closed) return
          return transport.send(value.source, {
            kind: "response",
            id: value.id,
            source: label,
            ok: false,
          })
        }
      )
      .catch((error: unknown) => {
        console.error("[detached-tabs] 无法回复目标窗口:", error)
      })
  })

  return {
    request(
      target: string,
      operation: DetachedTabOperation,
      payload: DetachedTabSignal,
      timeoutMs = REQUEST_TIMEOUT_MS
    ): Promise<DetachedTabSignal> {
      if (closed) return Promise.reject(new Error("页签通信已关闭"))
      if (!isSignal(payload))
        return Promise.reject(new Error("页签控制消息格式无效"))
      const id = randomUUID()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error("页签请求超时，结果尚未确认"))
        }, timeoutMs)
        pending.set(id, { target, resolve, reject, timer })
        void transport
          .send(target, {
            kind: "request",
            id,
            source: label,
            operation,
            payload,
          })
          .catch((error: unknown) => {
            const request = pending.get(id)
            if (!request) return
            pending.delete(id)
            clearTimeout(request.timer)
            request.reject(
              error instanceof Error ? error : new Error("页签请求发送失败")
            )
          })
      })
    },
    close(): void {
      if (closed) return
      closed = true
      try {
        unsubscribe()
      } catch (error) {
        console.warn("[detached-tabs] 无法注销事件监听:", error)
      }
      for (const request of pending.values()) {
        clearTimeout(request.timer)
        request.reject(new Error("页签通信已关闭"))
      }
      pending.clear()
    },
  }
}

/** 桌面窗口间通过 Tauri 事件通信；事件本身不能作为敏感内容的隔离边界。 */
export async function openDetachedTabChannel(
  label: string,
  handler: DetachedTabHandler
) {
  const { emitTo, listen } = await import("@tauri-apps/api/event")
  return createDetachedTabChannel(
    label,
    {
      send: (target, message) => emitTo(target, EVENT, message),
      subscribe: async (onMessage) => {
        const unsubscribe = await listen<unknown>(
          EVENT,
          (event) => onMessage(event.payload),
          { target: { kind: "WebviewWindow", label } }
        )
        return () => disposeTauriListener(unsubscribe, "detached-tabs")
      },
    },
    handler
  )
}

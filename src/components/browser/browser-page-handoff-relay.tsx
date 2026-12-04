"use client"

import { useEffect, useLayoutEffect, useRef } from "react"

import { useTabStore } from "@/contexts/tab-context"
import {
  isDetachedTabsWindow,
  isPageHandoffPresence,
  isPageHandoffSendRequest,
  isWorkspaceHostLabel,
  notePageHandoffPresence,
  PAGE_HANDOFF_PRESENCE_EVENT,
  PAGE_HANDOFF_PRESENCE_REQUEST_EVENT,
  PAGE_HANDOFF_REPLY_EVENT,
  PAGE_HANDOFF_SEND_EVENT,
  pageHandoffFile,
  pageHandoffWorkspaceLabel,
  sweepPageHandoffPeers,
  type PageHandoffPresence,
  type PageHandoffSendReply,
} from "@/lib/browser/page-handoff-transfer"
import { getCurrentWindowLabel } from "@/lib/browser/window-label"
import { emitAttachPageToSession } from "@/lib/session-attachment-events"
import { disposeTauriListener } from "@/lib/tauri-listener"
import { getActiveRemoteConnectionId, isDesktop } from "@/lib/transport"

/**
 * 跨窗口「把页面发给会话」的两端，都挂在这个组件里。
 *
 * 工作区窗口（`main` / `remote-workspace-*`）是页面真正的去处：只有它的会话
 * 输入框在听 `ATTACH_PAGE_TO_SESSION_EVENT`。所以它一直广播自己现在停在哪个
 * 会话上，并在收到独立窗口的转交时用同一条事件投递，把「有没有输入框收下」
 * 原样回答。会话一关就立刻广播空值，独立窗口那边的入口随之变灰。
 *
 * 独立窗口（`detached-tabs-*`）只是听：它没有页签栏，也没有会话。
 *
 * 独立窗口会主动请求状态，主窗口在后台时不必依赖它的定时器。
 *
 * 用的是本机事件（`plugin:event`），不是 `getTransport()`：远程工作区窗口的
 * 页面也留在同一台机器上，跨窗口这一趟始终是本机两个 webview 之间的事，不该
 * 绕到远端服务器。
 */
const BEAT_MS = 5_000

export function BrowserPageHandoffRelay() {
  const tabs = useTabStore((s) => s.tabs)
  const activeTabId = useTabStore((s) => s.activeTabId)
  const tabsHydrated = useTabStore((s) => s.tabsHydrated)
  const state = useRef({ tabs, activeTabId, tabsHydrated })
  const announceRef = useRef<() => void>(() => {})
  useLayoutEffect(() => {
    state.current = { tabs, activeTabId, tabsHydrated }
    // 会话换了、关了，独立窗口该立刻知道，不必等下一拍。
    announceRef.current()
  }, [tabs, activeTabId, tabsHydrated])

  useEffect(() => {
    if (!isDesktop()) return
    const label = getCurrentWindowLabel()
    const host = isWorkspaceHostLabel(label)
    if (!host && !isDetachedTabsWindow(label)) return

    let disposed = false
    const listeners: Array<() => void> = []
    let beat: ReturnType<typeof setInterval> | undefined

    void (async () => {
      const { emit, emitTo, listen } = await import("@tauri-apps/api/event")
      const target = { kind: "WebviewWindow", label } as const
      // 卸载可能发生在两次 await 之间：那之后的监听就地注销，不留到窗口关闭。
      const keep = (off: () => void) => {
        if (disposed) disposeTauriListener(off, "page-handoff")
        else listeners.push(off)
      }

      if (!host) {
        keep(
          await listen<unknown>(
            PAGE_HANDOFF_PRESENCE_EVENT,
            (event) => {
              if (isPageHandoffPresence(event.payload)) {
                notePageHandoffPresence(event.payload)
              }
            },
            { target }
          )
        )
        if (disposed) return
        const requestPresence = () => {
          sweepPageHandoffPeers()
          void emitTo(
            pageHandoffWorkspaceLabel(getActiveRemoteConnectionId()),
            PAGE_HANDOFF_PRESENCE_REQUEST_EVENT,
            label
          ).catch(() => {})
        }
        requestPresence()
        beat = setInterval(requestPresence, BEAT_MS)
        window.addEventListener("focus", requestPresence)
        keep(() => window.removeEventListener("focus", requestPresence))
        return
      }

      // 只有工作区窗口有会话，也只有它能广播和在转交时投递。
      const announce = (requester?: string) => {
        const {
          tabs: open,
          activeTabId: active,
          tabsHydrated: hydrated,
        } = state.current
        // 页签还没装载完就先不广播：那时「没有会话」只是暂时的，说出去会让
        // 独立窗口以为这里没有可以接收的输入框。
        if (!hydrated) return
        const activeTab = open.find((tab) => tab.id === active)
        const presence: PageHandoffPresence = {
          windowLabel: label,
          remoteConnectionId: getActiveRemoteConnectionId(),
          conversationTabId:
            activeTab && activeTab.kind === "conversation"
              ? activeTab.id
              : null,
        }
        const delivery = requester
          ? emitTo(requester, PAGE_HANDOFF_PRESENCE_EVENT, presence)
          : emit(PAGE_HANDOFF_PRESENCE_EVENT, presence)
        void delivery.catch(() => {})
      }
      const sendOff = await listen<unknown>(
        PAGE_HANDOFF_SEND_EVENT,
        (event) => {
          const request = event.payload
          if (!isPageHandoffSendRequest(request)) return
          const reply = (accepted: boolean) =>
            emitTo(request.sourceWindow, PAGE_HANDOFF_REPLY_EVENT, {
              requestId: request.requestId,
              accepted,
            } satisfies PageHandoffSendReply).catch(() => {
              /* 请求方超时后自己当作没人接收 */
            })
          // 只接收同一个工作区的页面：本机窗口不收远程连接的东西，反之亦然。
          if (
            request.remoteConnectionId !== getActiveRemoteConnectionId() ||
            !state.current.tabs.some(
              (tab) =>
                tab.kind === "conversation" &&
                tab.id === request.conversationTabId
            )
          ) {
            void reply(false)
            return
          }
          const image = request.page.image
            ? pageHandoffFile(request.page.image)
            : undefined
          if (request.page.image && !image) {
            void reply(false)
            return
          }
          void reply(
            emitAttachPageToSession({
              tabId: request.conversationTabId,
              label: request.page.label,
              text: request.page.text,
              uri: request.page.uri,
              image,
            })
          )
        },
        // Tauri 的 Any 监听也会收到定向事件，必须明确绑定接收窗口。
        { target }
      )
      keep(sendOff)
      if (disposed) return
      keep(
        await listen<unknown>(
          PAGE_HANDOFF_PRESENCE_REQUEST_EVENT,
          ({ payload }) => {
            if (typeof payload === "string" && isDetachedTabsWindow(payload)) {
              announce(payload)
            }
          },
          { target }
        )
      )
      if (disposed) return
      announceRef.current = announce
      announce()
    })().catch((error: unknown) => {
      console.warn("[page-handoff] 跨窗口接收不可用:", error)
    })

    return () => {
      disposed = true
      announceRef.current = () => {}
      if (beat) clearInterval(beat)
      for (const off of listeners) disposeTauriListener(off, "page-handoff")
    }
  }, [])

  return null
}

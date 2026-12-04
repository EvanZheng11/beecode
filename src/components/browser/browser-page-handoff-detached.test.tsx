import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { BrowserWorkspaceTab } from "@/contexts/workspace-context"
import enMessages from "@/i18n/messages/en.json"
import type { BrowserTabState, PageHandoff } from "@/lib/browser/types"

/**
 * 独立窗口（`detached-tabs-*`）里把页面发给会话。
 *
 * 这个窗口没有页签栏，也就没有会话输入框：页面必须交给开它的工作区窗口。
 * 这里用真实的 `BrowserSendToChatControl` 拉起整条链路 —— 选元素、截图 ——
 * 只把最后那一步的窗口间事件换成假的。
 */
const mocks = vi.hoisted(() => ({
  pick: vi.fn(),
  pickCancel: vi.fn(() => Promise.resolve()),
  capture: vi.fn(),
  console: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  windowLabel: "detached-tabs-a",
  remoteConnectionId: null as number | null,
  emitTo: vi.fn(() => Promise.resolve()),
  listen: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
  off: vi.fn(),
  tabs: [] as Array<{ id: string; kind: string }>,
  activeTabId: null as string | null,
}))

vi.mock("@/hooks/use-is-mac", () => ({ useIsMac: () => false }))
vi.mock("@/lib/browser/browser-api", () => ({
  browserPickElement: mocks.pick,
  browserPickCancel: mocks.pickCancel,
  browserPageCapture: mocks.capture,
  browserPageConsole: mocks.console,
}))
vi.mock("sonner", () => ({
  toast: { success: mocks.success, error: mocks.error, info: mocks.info },
}))
vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => mocks.windowLabel,
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => mocks.remoteConnectionId,
  getShellTransport: () => ({ call: vi.fn(() => Promise.resolve()) }),
  getTransport: () => ({ call: vi.fn(() => Promise.resolve()) }),
}))
vi.mock("@tauri-apps/api/event", () => ({
  emitTo: mocks.emitTo,
  emit: vi.fn(() => Promise.resolve()),
  listen: mocks.listen,
}))
// 独立窗口没有页签栏：默认页签树是空的，永远选不出会话。
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (
    selector: (s: {
      tabs: Array<{ id: string; kind: string }>
      activeTabId: string | null
    }) => unknown
  ) => selector({ tabs: mocks.tabs, activeTabId: mocks.activeTabId }),
}))

import {
  notePageHandoffPresence,
  PAGE_HANDOFF_REPLY_EVENT,
  PAGE_HANDOFF_SEND_EVENT,
  resetPageHandoffPeersForTests,
} from "@/lib/browser/page-handoff-transfer"
import { resetBrowserTabStoreForTests } from "@/lib/browser/browser-tab-store"

import { BrowserSendToChatControl } from "./browser-page-handoff"

const tab = {
  id: "browser:abc",
  kind: "browser",
  folderId: 1,
  title: "example.com",
  browser: {
    initialUrl: "https://example.com/",
    openerTabId: null,
    profile: "default",
  },
} as BrowserWorkspaceTab

function state(over: Partial<BrowserTabState> = {}): BrowserTabState {
  return {
    tabId: "abc",
    ownerWindow: "detached-tabs-a",
    kind: "page",
    surface: "child",
    channel: "native",
    channelError: null,
    url: "https://example.com/orders",
    requestedUrl: "https://example.com/orders",
    title: "Orders",
    favicon: null,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    origin: "https://example.com",
    zoom: 1,
    error: null,
    remoteHost: null,
    openerTabId: null,
    profile: "default",
    agentGrant: null,
    ...over,
  }
}

function handoff(over: Partial<PageHandoff> = {}): PageHandoff {
  return {
    cancelled: false,
    label: "",
    text: "Captured from a web page…",
    url: "https://example.com/orders",
    count: 0,
    ...over,
  }
}

function wrap() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <div data-browser-tab-view="">
        <BrowserSendToChatControl tab={tab} state={state()} />
      </div>
    </NextIntlClientProvider>
  )
}

async function openMenu() {
  const trigger = screen.getByRole("button", { name: "Send to chat" })
  await act(async () => {
    for (const type of ["pointerdown", "pointerup", "click"]) {
      fireEvent(
        trigger,
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 0,
        })
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return trigger
}

async function choose(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name }))
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** 工作区窗口那一端：收下页面并回答。 */
function hostAccepts(conversationTabId = "conv-1") {
  notePageHandoffPresence({
    windowLabel: "main",
    remoteConnectionId: null,
    conversationTabId,
  })
  mocks.listen.mockImplementation(
    (
      event: string,
      handler: (payload: { payload: unknown }) => void
    ): Promise<() => void> => {
      mocks.listeners.set(event, handler)
      return Promise.resolve(mocks.off)
    }
  )
  return {
    /** 模拟源窗口的回答。 */
    reply: (requestId: string, accepted: boolean) => {
      const handler = mocks.listeners.get(PAGE_HANDOFF_REPLY_EVENT)
      act(() => handler?.({ payload: { requestId, accepted } }))
    },
    sent: () =>
      mocks.emitTo.mock.calls.map(
        (call) => call as unknown as [string, string, { requestId: string }]
      ),
  }
}

describe("a detached window sending a page to the chat", () => {
  beforeEach(() => {
    resetBrowserTabStoreForTests()
    resetPageHandoffPeersForTests()
    mocks.windowLabel = "detached-tabs-a"
    mocks.remoteConnectionId = null
    mocks.tabs = []
    mocks.activeTabId = null
    for (const fn of [
      mocks.pick,
      mocks.pickCancel,
      mocks.capture,
      mocks.console,
      mocks.success,
      mocks.error,
      mocks.info,
      mocks.emitTo,
      mocks.listen,
      mocks.off,
    ]) {
      fn.mockClear()
    }
    mocks.pickCancel.mockResolvedValue(undefined)
    mocks.console.mockResolvedValue(handoff({ count: 0 }))
    mocks.emitTo.mockImplementation(() => Promise.resolve())
    // 默认：没有工作区窗口在广播。
    mocks.listen.mockResolvedValue(mocks.off)
  })
  afterEach(() => {
    resetBrowserTabStoreForTests()
    resetPageHandoffPeersForTests()
    mocks.listeners.clear()
  })

  it("has nowhere to send until the workspace window says it is on a conversation", async () => {
    wrap()
    const trigger = screen.getByRole("button", { name: "Send to chat" })
    expect(trigger).toBeDisabled()
    expect(trigger).toHaveAttribute(
      "title",
      "Open a conversation to send this page to"
    )
  })

  // 旧链路的失败点：独立窗口里控件的目标取自本窗口的页签树，那里没有会话，
  // 于是永远是「没有可以发送的会话」。现在目标由工作区窗口广播。
  it("hands a picked element to the conversation the host window is showing", async () => {
    const host = hostAccepts("conv-7")
    mocks.pick.mockResolvedValue(handoff({ label: "button#export" }))
    wrap()
    const trigger = await openMenu()
    expect(trigger).not.toBeDisabled()

    await act(async () => {
      fireEvent.click(
        screen.getByRole("menuitem", { name: "Pick an element…" })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    expect(mocks.pick).toHaveBeenCalledWith("abc")
    const sent = host
      .sent()
      .filter(([, event]) => event === PAGE_HANDOFF_SEND_EVENT)
    expect(sent).toHaveLength(1)
    const [target, , request] = sent[0]
    expect(target).toBe("main")
    expect(request).toMatchObject({
      sourceWindow: "detached-tabs-a",
      remoteConnectionId: null,
      conversationTabId: "conv-7",
      page: { label: "button#export", uri: "https://example.com/orders" },
    })

    host.reply(request.requestId, true)
    await waitFor(() =>
      expect(mocks.success).toHaveBeenCalledWith("Added to the chat")
    )
  })

  it("says the conversation is gone when no composer takes the page", async () => {
    const host = hostAccepts("conv-1")
    mocks.capture.mockResolvedValue(handoff())
    wrap()
    await openMenu()
    await choose("Send a screenshot")

    const [, , request] = host
      .sent()
      .filter(([, event]) => event === PAGE_HANDOFF_SEND_EVENT)[0]
    host.reply(request.requestId, false)
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith(
        "That conversation is no longer open"
      )
    )
    expect(mocks.success).not.toHaveBeenCalled()
  })

  // 独立窗口里没有页签栏，也没有输入框：即便它的页签仓库里还留着会话，也不能
  // 把页面投进一个这里根本不存在的地方，那就只会得到「会话已经不在了」。
  it("never treats a tab id of its own as somewhere to deliver", async () => {
    mocks.tabs = [{ id: "conv-local", kind: "conversation" }]
    mocks.activeTabId = "conv-local"
    const host = hostAccepts("conv-host")
    mocks.capture.mockResolvedValue(handoff())
    wrap()
    await openMenu()
    await choose("Send a screenshot")
    const sent = host
      .sent()
      .filter(([, event]) => event === PAGE_HANDOFF_SEND_EVENT)
    expect(sent).toHaveLength(1)
    expect(sent[0][2]).toMatchObject({ conversationTabId: "conv-host" })
  })

  it("never sends a page from another workspace window", async () => {
    notePageHandoffPresence({
      windowLabel: "remote-workspace-7",
      remoteConnectionId: 7,
      conversationTabId: "conv-remote",
    })
    wrap()
    // 本机独立窗口：远程连接的会话不是它的去处。
    expect(screen.getByRole("button", { name: "Send to chat" })).toBeDisabled()

    // 同一个连接的独立窗口才认。
    mocks.remoteConnectionId = 7
    const view = wrap()
    expect(
      screen.getAllByRole("button", { name: "Send to chat" })[1]
    ).not.toBeDisabled()
    view.unmount()
  })
})

import { act, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ATTACH_PAGE_TO_SESSION_EVENT,
  type AttachPageToSessionDetail,
} from "@/lib/session-attachment-events"

/**
 * 工作区窗口那一端：它把页面投进自己的会话输入框，并如实回答。
 *
 * 这是独立窗口那条链路的另一半 —— 独立窗口只是把页面交过来，真正收下的是
 * 这里的 `ATTACH_PAGE_TO_SESSION_EVENT`。
 */
type Handler = (event: { payload: unknown }) => void

const mocks = vi.hoisted(() => ({
  windowLabel: "main",
  remoteConnectionId: null as number | null,
  hydrated: true,
  activeTabId: "conv-1" as string | null,
  tabs: [
    { id: "conv-1", kind: "conversation" },
    { id: "file-1", kind: "file" },
  ] as Array<{ id: string; kind: string }>,
  listeners: new Map<string, Handler>(),
  emit: vi.fn(() => Promise.resolve()),
  emitTo: vi.fn(() => Promise.resolve()),
  listen: vi.fn(),
  off: vi.fn(),
}))

vi.mock("@/lib/browser/window-label", () => ({
  getCurrentWindowLabel: () => mocks.windowLabel,
}))
vi.mock("@/lib/transport", () => ({
  isDesktop: () => true,
  getActiveRemoteConnectionId: () => mocks.remoteConnectionId,
}))
vi.mock("@tauri-apps/api/event", () => ({
  emit: mocks.emit,
  emitTo: mocks.emitTo,
  listen: mocks.listen,
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: (selector: (state: unknown) => unknown) =>
    selector({
      tabs: mocks.tabs,
      activeTabId: mocks.activeTabId,
      tabsHydrated: mocks.hydrated,
    }),
}))

import {
  PAGE_HANDOFF_PRESENCE_EVENT,
  PAGE_HANDOFF_PRESENCE_REQUEST_EVENT,
  PAGE_HANDOFF_REPLY_EVENT,
  PAGE_HANDOFF_SEND_EVENT,
} from "@/lib/browser/page-handoff-transfer"

import { BrowserPageHandoffRelay } from "./browser-page-handoff-relay"

const attachListeners: Array<(event: Event) => void> = []
function captureComposer(accept = true): AttachPageToSessionDetail[] {
  const seen: AttachPageToSessionDetail[] = []
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<AttachPageToSessionDetail>).detail
    seen.push(detail)
    if (accept) detail.accepted = true
  }
  window.addEventListener(ATTACH_PAGE_TO_SESSION_EVENT, listener)
  attachListeners.push(listener)
  return seen
}

async function mount() {
  const view = render(<BrowserPageHandoffRelay />)
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
  return view
}

function send(request: unknown) {
  const handler = mocks.listeners.get(PAGE_HANDOFF_SEND_EVENT)
  act(() => handler?.({ payload: request }))
}

describe("the workspace window's side of a detached handoff", () => {
  beforeEach(() => {
    mocks.windowLabel = "main"
    mocks.remoteConnectionId = null
    mocks.hydrated = true
    mocks.activeTabId = "conv-1"
    mocks.listeners.clear()
    for (const fn of [mocks.emit, mocks.emitTo, mocks.listen, mocks.off]) {
      fn.mockClear()
    }
    mocks.listen.mockImplementation(
      (event: string, handler: Handler): Promise<() => void> => {
        mocks.listeners.set(event, handler)
        return Promise.resolve(mocks.off)
      }
    )
  })
  afterEach(() => {
    for (const listener of attachListeners.splice(0)) {
      window.removeEventListener(ATTACH_PAGE_TO_SESSION_EVENT, listener)
    }
  })

  it("broadcasts the conversation it is showing, so a detached window has somewhere to send", async () => {
    await mount()
    expect(mocks.emit).toHaveBeenCalledWith(PAGE_HANDOFF_PRESENCE_EVENT, {
      windowLabel: "main",
      remoteConnectionId: null,
      conversationTabId: "conv-1",
    })

    // 停在文件页签上就没有会话可以落进去 —— 说出来，别让独立窗口猜。
    mocks.emit.mockClear()
    mocks.activeTabId = "file-1"
    const view = await mount()
    expect(mocks.emit).toHaveBeenCalledWith(PAGE_HANDOFF_PRESENCE_EVENT, {
      windowLabel: "main",
      remoteConnectionId: null,
      conversationTabId: null,
    })
    view.unmount()
  })

  it("does not broadcast before its own tabs are loaded", async () => {
    mocks.hydrated = false
    await mount()
    expect(mocks.emit).not.toHaveBeenCalledWith(
      PAGE_HANDOFF_PRESENCE_EVENT,
      expect.anything()
    )
  })

  it("answers a detached window's request without waiting for a timer", async () => {
    await mount()
    act(() => {
      mocks.listeners.get(PAGE_HANDOFF_PRESENCE_REQUEST_EVENT)?.({
        payload: "detached-tabs-a",
      })
    })
    expect(mocks.emitTo).toHaveBeenCalledWith(
      "detached-tabs-a",
      PAGE_HANDOFF_PRESENCE_EVENT,
      {
        windowLabel: "main",
        remoteConnectionId: null,
        conversationTabId: "conv-1",
      }
    )
  })

  it("asks only its own workspace when opened or focused", async () => {
    mocks.windowLabel = "detached-tabs-a"
    mocks.remoteConnectionId = 7
    await mount()
    expect(mocks.emitTo).toHaveBeenCalledWith(
      "remote-workspace-7",
      PAGE_HANDOFF_PRESENCE_REQUEST_EVENT,
      "detached-tabs-a"
    )
    mocks.emitTo.mockClear()
    act(() => window.dispatchEvent(new Event("focus")))
    expect(mocks.emitTo).toHaveBeenCalledTimes(1)
  })

  it("puts a handed-over page in the composer and answers whether one took it", async () => {
    const seen = captureComposer()
    await mount()
    expect(mocks.listen).toHaveBeenCalledWith(
      PAGE_HANDOFF_SEND_EVENT,
      expect.any(Function),
      { target: { kind: "WebviewWindow", label: "main" } }
    )
    send({
      requestId: "r1",
      sourceWindow: "detached-tabs-a",
      remoteConnectionId: null,
      conversationTabId: "conv-1",
      page: { label: "button#export", text: "…", uri: "https://example.com" },
    })
    expect(seen).toMatchObject([
      { tabId: "conv-1", label: "button#export", uri: "https://example.com" },
    ])
    expect(mocks.emitTo).toHaveBeenCalledWith(
      "detached-tabs-a",
      PAGE_HANDOFF_REPLY_EVENT,
      { requestId: "r1", accepted: true }
    )
  })

  it("answers no when the conversation it was meant for is closed", async () => {
    captureComposer(false)
    await mount()
    send({
      requestId: "r2",
      sourceWindow: "detached-tabs-a",
      remoteConnectionId: null,
      conversationTabId: "conv-gone",
      page: { label: "Page", text: "…", uri: "https://example.com" },
    })
    expect(mocks.emitTo).toHaveBeenCalledWith(
      "detached-tabs-a",
      PAGE_HANDOFF_REPLY_EVENT,
      { requestId: "r2", accepted: false }
    )
  })

  it("refuses a page from a different workspace", async () => {
    const seen = captureComposer()
    await mount()
    send({
      requestId: "r3",
      sourceWindow: "detached-tabs-b",
      remoteConnectionId: 7,
      conversationTabId: "conv-1",
      page: { label: "Page", text: "…", uri: "https://example.com" },
    })
    expect(seen).toHaveLength(0)
    expect(mocks.emitTo).toHaveBeenCalledWith(
      "detached-tabs-b",
      PAGE_HANDOFF_REPLY_EVENT,
      { requestId: "r3", accepted: false }
    )
  })

  it("ignores anything that is not one of these requests", async () => {
    const seen = captureComposer()
    await mount()
    send({ requestId: "r4" })
    send({ ...{ requestId: "r5" }, page: {} })
    expect(seen).toHaveLength(0)
    expect(mocks.emitTo).not.toHaveBeenCalled()
  })

  it("takes a page only where it can put one", async () => {
    // 独立窗口收不到也不广播：它只把广播记下来，交给 `pageHandoffRelay` 用。
    mocks.windowLabel = "detached-tabs-a"
    await mount()
    expect(mocks.emit).not.toHaveBeenCalled()
    const handler = mocks.listeners.get(PAGE_HANDOFF_PRESENCE_EVENT)
    expect(handler).toBeDefined()
    act(() =>
      handler?.({
        payload: {
          windowLabel: "main",
          remoteConnectionId: null,
          conversationTabId: "conv-1",
        },
      })
    )
  })

  it("only hears broadcasts inside a workspace or a detached window", async () => {
    mocks.windowLabel = "settings"
    await mount()
    expect(mocks.listen).not.toHaveBeenCalled()
  })
})

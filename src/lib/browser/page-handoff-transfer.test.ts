import { describe, expect, it, vi } from "vitest"

import {
  isPageHandoffPresence,
  isPageHandoffSendRequest,
  isDetachedTabsWindow,
  isWorkspaceHostLabel,
  pageHandoffFile,
  pageHandoffImage,
  pageHandoffRelay,
  type PageHandoffPresence,
} from "./page-handoff-transfer"

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(new Error("unreadable"))
    reader.readAsDataURL(file)
  })
}

function presence(
  over: Partial<PageHandoffPresence> = {}
): PageHandoffPresence {
  return {
    windowLabel: "main",
    remoteConnectionId: null,
    conversationTabId: "conv-1",
    ...over,
  }
}

describe("pageHandoffRelay", () => {
  it("hands a page to the local workspace window that is showing a conversation", () => {
    expect(pageHandoffRelay([presence()], null, "detached-tabs-a")).toEqual({
      relayWindow: "main",
      conversationTabId: "conv-1",
    })
  })

  it("never crosses a remote connection, in either direction", () => {
    // 本机独立窗口不收远程连接窗口的会话。
    expect(
      pageHandoffRelay(
        [
          presence({
            windowLabel: "remote-workspace-7",
            remoteConnectionId: 7,
          }),
        ],
        null,
        "detached-tabs-a"
      )
    ).toBeNull()
    // 远程连接的独立窗口也不收本机会话。
    expect(pageHandoffRelay([presence()], 7, "detached-tabs-a")).toBeNull()
    // 同一个连接才匹配。
    expect(
      pageHandoffRelay(
        [
          presence({
            windowLabel: "remote-workspace-7",
            remoteConnectionId: 7,
          }),
        ],
        7,
        "detached-tabs-a"
      )
    ).toEqual({
      relayWindow: "remote-workspace-7",
      conversationTabId: "conv-1",
    })
  })

  it("gives nothing when the host is not sitting on a conversation", () => {
    expect(
      pageHandoffRelay(
        [presence({ conversationTabId: null })],
        null,
        "detached-tabs-a"
      )
    ).toBeNull()
    expect(pageHandoffRelay([], null, "detached-tabs-a")).toBeNull()
  })

  it("takes the most recently heard host, and never itself", () => {
    expect(
      pageHandoffRelay(
        [
          presence({ conversationTabId: "conv-old" }),
          presence({
            windowLabel: "remote-workspace-3",
            remoteConnectionId: 3,
            conversationTabId: "conv-remote",
          }),
          presence({ conversationTabId: "conv-new" }),
        ],
        null,
        "detached-tabs-a"
      )
    ).toEqual({ relayWindow: "main", conversationTabId: "conv-new" })
    expect(
      pageHandoffRelay(
        [presence({ windowLabel: "detached-tabs-b", conversationTabId: "x" })],
        null,
        "detached-tabs-a"
      )
    ).toBeNull()
  })
})

describe("window labels", () => {
  it("tells the windows that can receive from the ones that only send", () => {
    expect(isWorkspaceHostLabel("main")).toBe(true)
    expect(isWorkspaceHostLabel("remote-workspace-12")).toBe(true)
    expect(isWorkspaceHostLabel("remote-workspace-0")).toBe(false)
    expect(isWorkspaceHostLabel("remote-workspace-+3")).toBe(false)
    expect(isWorkspaceHostLabel("detached-tabs-a")).toBe(false)
    expect(isDetachedTabsWindow("detached-tabs-a")).toBe(true)
    expect(isDetachedTabsWindow("main")).toBe(false)
  })
})

describe("页面内容跨窗口", () => {
  it("carries a picture as base64 and puts it back as a file", async () => {
    const bytes = new Uint8Array([1, 2, 3, 250])
    const image = await pageHandoffImage(
      new File([bytes], "screenshot.png", { type: "image/png" })
    )
    expect(image).toEqual({
      mime: "image/png",
      data: btoa(String.fromCharCode(1, 2, 3, 250)),
      name: "screenshot.png",
    })
    if (!image) throw new Error("no image")
    const file = pageHandoffFile(image)
    expect(file?.name).toBe("screenshot.png")
    expect(file?.type).toBe("image/png")
    // jsdom 的 `File` 没有 `arrayBuffer`；读回来的字节用 `FileReader` 核对。
    expect(await readDataUrl(file!)).toBe("data:image/png;base64,AQID+g==")
  })

  it("drops a picture it cannot read instead of the block beside it", async () => {
    class BrokenReader {
      result: string | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(): void {
        queueMicrotask(() => this.onerror?.())
      }
    }
    vi.stubGlobal("FileReader", BrokenReader)
    try {
      expect(
        await pageHandoffImage(
          new File([new Uint8Array([1])], "x.png", { type: "image/png" })
        )
      ).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
    expect(
      pageHandoffFile({ mime: "image/png", data: "!!!", name: "y.png" })
    ).toBeUndefined()
  })
})

describe("跨窗口消息校验", () => {
  it("accepts what this app sends", () => {
    expect(isPageHandoffPresence(presence())).toBe(true)
    expect(
      isPageHandoffSendRequest({
        requestId: "r1",
        sourceWindow: "detached-tabs-a",
        remoteConnectionId: null,
        conversationTabId: "conv-1",
        page: { label: "Page", text: "…", uri: "https://example.com" },
      })
    ).toBe(true)
  })

  it("refuses anything else — a page is content, not an instruction", () => {
    expect(isPageHandoffPresence({ windowLabel: "detached-tabs-a" })).toBe(
      false
    )
    expect(isPageHandoffPresence({ ...presence(), conversationTabId: 7 })).toBe(
      false
    )
    expect(
      isPageHandoffPresence({ ...presence(), remoteConnectionId: 0 })
    ).toBe(false)
    expect(
      isPageHandoffSendRequest({
        requestId: "r1",
        sourceWindow: "detached-tabs-a",
        remoteConnectionId: null,
        conversationTabId: "conv-1",
        page: {
          label: "Page",
          text: "…",
          uri: "https://example.com",
          image: {},
        },
      })
    ).toBe(false)
    expect(isPageHandoffSendRequest({ requestId: "r1" })).toBe(false)
    // 只收独立窗口的转交：别的窗口（设置、主窗口自己）不在这条路上。
    expect(
      isPageHandoffSendRequest({
        requestId: "r1",
        sourceWindow: "main",
        remoteConnectionId: null,
        conversationTabId: "conv-1",
        page: { label: "Page", text: "…", uri: "https://example.com" },
      })
    ).toBe(false)
  })
})

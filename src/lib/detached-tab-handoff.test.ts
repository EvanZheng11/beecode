import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  ackDetachedTabHandoff,
  beginDetachedTabHandoff,
  cancelDetachedTabHandoff,
  claimDetachedTabHandoff,
  finishDetachedTabHandoff,
  statusDetachedTabHandoff,
} from "./detached-tab-handoff"

const state = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getShellTransport: () => ({ call: state.call }),
}))

beforeEach(() => {
  state.call.mockReset()
  state.call.mockResolvedValue("accepted")
})

describe("detached tab handoff IPC", () => {
  it("将快照通过 shell IPC 发给指定窗口的内存交接代理", async () => {
    const params = {
      targetWindow: "detached-tabs-a",
      tabId: "file:/a",
      transferId: "test-id",
      snapshot: { content: "未保存" },
    }
    await beginDetachedTabHandoff(params)
    expect(state.call).toHaveBeenCalledWith(
      "begin_detached_tab_handoff",
      params
    )
  })

  it("分别调用领取、确认、查询、完成与取消接口", async () => {
    await claimDetachedTabHandoff("id")
    await ackDetachedTabHandoff("id")
    await statusDetachedTabHandoff("id")
    await finishDetachedTabHandoff("id")
    await cancelDetachedTabHandoff("id")
    expect(state.call.mock.calls.map(([command]) => command)).toEqual([
      "claim_detached_tab_handoff",
      "ack_detached_tab_handoff",
      "status_detached_tab_handoff",
      "finish_detached_tab_handoff",
      "cancel_detached_tab_handoff",
    ])
  })
})

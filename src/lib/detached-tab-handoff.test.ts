import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  abandonDetachedTabHandoff,
  ackDetachedTabHandoff,
  beginDetachedTabHandoff,
  cancelDetachedTabHandoff,
  claimDetachedTabHandoff,
  finalizeDetachedTabHandoff,
  finishDetachedTabHandoff,
  listIncomingDetachedTabHandoffs,
  publishDetachedTabHandoff,
  retireDetachedTabHandoff,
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

  it("通过本机 IPC 查询和推进交接状态", async () => {
    await claimDetachedTabHandoff("id")
    await ackDetachedTabHandoff("id")
    await statusDetachedTabHandoff("id")
    await finishDetachedTabHandoff("id")
    await finalizeDetachedTabHandoff("id")
    await retireDetachedTabHandoff("id")
    await publishDetachedTabHandoff("id")
    await listIncomingDetachedTabHandoffs()
    await abandonDetachedTabHandoff("id")
    await cancelDetachedTabHandoff("id")
    expect(state.call.mock.calls).toEqual([
      ["claim_detached_tab_handoff", { transferId: "id" }],
      ["ack_detached_tab_handoff", { transferId: "id" }],
      ["status_detached_tab_handoff", { transferId: "id" }],
      ["finish_detached_tab_handoff", { transferId: "id" }],
      ["finalize_detached_tab_handoff", { transferId: "id" }],
      ["retire_detached_tab_handoff", { transferId: "id" }],
      ["publish_detached_tab_handoff", { transferId: "id" }],
      ["list_incoming_detached_tab_handoffs"],
      ["abandon_detached_tab_handoff", { transferId: "id" }],
      ["cancel_detached_tab_handoff", { transferId: "id" }],
    ])
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ call: vi.fn(), remoteId: vi.fn() }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
  getShellTransport: () => ({ call: mocks.call }),
  getActiveRemoteConnectionId: mocks.remoteId,
}))

import {
  customImportArchive,
  customImportDirectory,
  customImportFromAgent,
  customImportRemote,
} from "./api"

describe("技能导入覆盖授权", () => {
  beforeEach(() => {
    mocks.call.mockReset().mockResolvedValue([])
    mocks.remoteId.mockReset().mockReturnValue(null)
  })
  afterEach(() => vi.unstubAllGlobals())

  it("未确认时不授权任何覆盖", async () => {
    await customImportArchive("/skills/demo.skill")
    expect(mocks.call).toHaveBeenLastCalledWith(
      "custom_import_archive",
      { sourcePath: "/skills/demo.skill", overwriteIds: [] },
      { timeoutMs: 300_000 }
    )
    await customImportDirectory("/skills")
    expect(mocks.call).toHaveBeenLastCalledWith(
      "custom_import_directory",
      { sourcePath: "/skills", overwriteIds: [] },
      { timeoutMs: 300_000 }
    )
    await customImportRemote("https://example.test/skills.zip")
    expect(mocks.call).toHaveBeenLastCalledWith(
      "custom_import_remote",
      { url: "https://example.test/skills.zip", overwriteIds: [] },
      { timeoutMs: 90_000 }
    )
    await customImportFromAgent({ agentType: "claude_code", ids: ["notes"] })
    expect(mocks.call).toHaveBeenLastCalledWith("custom_import_from_agent", {
      agentType: "claude_code",
      ids: ["notes"],
      overwriteIds: [],
    })
  })

  it("各入口均只透传明确确认的技能 ID", async () => {
    await customImportArchive("/skills/demo.zip", ["notes"])
    expect(mocks.call).toHaveBeenLastCalledWith(
      "custom_import_archive",
      { sourcePath: "/skills/demo.zip", overwriteIds: ["notes"] },
      { timeoutMs: 300_000 }
    )
    await customImportDirectory("/skills", ["notes"])
    expect(mocks.call).toHaveBeenLastCalledWith(
      "custom_import_directory",
      { sourcePath: "/skills", overwriteIds: ["notes"] },
      { timeoutMs: 300_000 }
    )
    await customImportRemote("https://example.test/skills.zip", ["notes"])
    expect(mocks.call).toHaveBeenLastCalledWith(
      "custom_import_remote",
      { url: "https://example.test/skills.zip", overwriteIds: ["notes"] },
      { timeoutMs: 90_000 }
    )
    await customImportFromAgent({
      agentType: "claude_code",
      ids: ["notes"],
      overwriteIds: ["notes"],
    })
    expect(mocks.call).toHaveBeenLastCalledWith("custom_import_from_agent", {
      agentType: "claude_code",
      ids: ["notes"],
      overwriteIds: ["notes"],
    })
  })

  it("远程桌面通过本地代理上传选中的文件", async () => {
    mocks.remoteId.mockReturnValue(42)
    await customImportArchive("/skills/demo.skill", ["notes"])
    expect(mocks.call).toHaveBeenCalledWith(
      "remote_upload_custom_skill_archive",
      {
        connectionId: 42,
        sourcePath: "/skills/demo.skill",
        overwriteIds: ["notes"],
      }
    )
  })

  it("浏览器以表单上传文件并传入已确认的覆盖 ID", async () => {
    const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
    fetch.mockImplementation(async () => Response.json([]))
    vi.stubGlobal("fetch", fetch)
    vi.stubGlobal("localStorage", { getItem: () => "test-token" })
    const archive = new File(["example"], "demo.zip")

    await customImportArchive(archive)
    await customImportArchive(archive, ["notes"])

    expect(fetch).toHaveBeenCalledWith(
      "/api/custom_import_archive",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer test-token",
        }),
      })
    )
    const [initial, retry] = fetch.mock.calls.map(([, request]) => request.body)
    expect(initial).toBeInstanceOf(FormData)
    expect(retry).toBeInstanceOf(FormData)
    if (initial instanceof FormData && retry instanceof FormData) {
      expect(initial.get("file")).toEqual(archive)
      expect(initial.has("overwriteIds")).toBe(false)
      expect(retry.get("overwriteIds")).toBe('["notes"]')
    }
  })
})

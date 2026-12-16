import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { TeamSnapshot } from "@/lib/agent-team-types"
import { useAgentTeam } from "./use-agent-team"

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock("@/lib/transport", () => ({ getTransport: () => ({ call }) }))
vi.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, string>) =>
    params?.error ? `${key}:${params.error}` : key,
}))

function snapshot(revision = 1, goal = "目标"): TeamSnapshot {
  const settings = {
    maxParallel: 3,
    fallback: "same" as const,
    allowTemp: true,
    strictEffort: false,
    candidates: {},
  }
  return {
    enabled: true,
    settings,
    run: {
      id: "run-1",
      revision,
      status: "running",
      plan: { goal, members: [], tasks: [] },
      settings,
      tasks: {},
      attempts: [],
      messages: [],
      disputes: [],
      events: [],
    },
  }
}

type Request = { op: string; conversationId: number; [key: string]: unknown }

function requests() {
  return call.mock.calls.map(
    ([, args]) => (args as { request: Request }).request
  )
}

async function settle() {
  await act(async () => {
    await Promise.resolve()
  })
}

let nextId = 1000

beforeEach(() => {
  vi.useFakeTimers()
  call.mockReset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe("useAgentTeam", () => {
  it("null 禁用，0 作为设置会话读取", async () => {
    const disabled = renderHook(() => useAgentTeam(null))
    expect(disabled.result.current.snapshot).toBeUndefined()
    expect(disabled.result.current.busy).toBe(false)
    expect(call).not.toHaveBeenCalled()
    await expect(disabled.result.current.act({ op: "get" })).rejects.toThrow(
      "disabled"
    )

    const settings = snapshot()
    call.mockResolvedValueOnce(settings)
    const hook = renderHook(() => useAgentTeam(0))
    await settle()
    expect(requests()).toEqual([{ op: "get", conversationId: 0 }])
    expect(hook.result.current.snapshot).toBe(settings)
  })

  it("同会话多入口共享请求和状态，非 get 自动补版本与操作编号", async () => {
    const id = nextId++
    const initial = snapshot(4)
    const next = snapshot(5)
    let resolveAction!: (value: TeamSnapshot) => void
    let actionCalls = 0
    call.mockImplementation(
      async (_command: string, args: { request: Request }) => {
        if (args.request.op === "get") return initial
        actionCalls += 1
        if (actionCalls > 1) return next
        return new Promise<TeamSnapshot>((resolve) => {
          resolveAction = resolve
        })
      }
    )

    const first = renderHook(() => useAgentTeam(id))
    const second = renderHook(() => useAgentTeam(id))
    await settle()
    expect(call).toHaveBeenCalledTimes(1)
    expect(first.result.current.snapshot).toBe(initial)
    expect(second.result.current.snapshot).toBe(initial)

    let action!: Promise<TeamSnapshot>
    await act(async () => {
      action = first.result.current.act({ op: "pause" })
    })
    expect(first.result.current.busy).toBe(true)
    expect(second.result.current.busy).toBe(true)

    await act(async () => {
      resolveAction(next)
      await action
    })
    expect(first.result.current.busy).toBe(false)
    expect(second.result.current.snapshot).toBe(next)
    const actionRequest = requests()[1]
    expect(actionRequest).toMatchObject({
      op: "pause",
      conversationId: id,
      runId: "run-1",
      revision: 4,
    })
    expect(typeof actionRequest.operationId).toBe("string")

    await act(async () => {
      await second.result.current.act({ op: "resume" })
    })
    const again = requests()[2]
    expect(again.operationId).not.toBe(actionRequest.operationId)
    expect(again.revision).toBe(5)
  })

  it("活跃快照每 1.5 秒轮询一次，全部卸载后停止", async () => {
    const id = nextId++
    const first = snapshot(1)
    const second = snapshot(2)
    let gets = 0
    call.mockImplementation(async () => (++gets === 1 ? first : second))

    const a = renderHook(() => useAgentTeam(id))
    const b = renderHook(() => useAgentTeam(id))
    await settle()
    expect(gets).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(gets).toBe(2)
    expect(a.result.current.snapshot).toBe(second)
    expect(b.result.current.snapshot).toBe(second)

    a.unmount()
    b.unmount()
    const afterUnmount = gets
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500)
    })
    expect(gets).toBe(afterUnmount)
  })

  it("轮询迟到结果不会覆盖较新的 act 结果", async () => {
    const id = nextId++
    const initial = snapshot(1)
    const newer = snapshot(2)
    let resolvePoll!: (value: TeamSnapshot) => void
    let gets = 0
    call.mockImplementation(
      async (_command: string, args: { request: Request }) => {
        if (args.request.op === "get") {
          gets += 1
          return gets === 1
            ? initial
            : new Promise<TeamSnapshot>((resolve) => {
                resolvePoll = resolve
              })
        }
        return newer
      }
    )

    const { result } = renderHook(() => useAgentTeam(id))
    await settle()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(gets).toBe(2)

    await act(async () => {
      await result.current.act({ op: "pause" })
    })
    expect(result.current.snapshot).toBe(newer)

    await act(async () => {
      resolvePoll(initial)
    })
    expect(result.current.snapshot).toBe(newer)
  })

  it("错误可本地化显示，下一次成功操作清除", async () => {
    const id = nextId++
    const initial = snapshot(1)
    const next = snapshot(2)
    call.mockImplementation(
      async (_command: string, args: { request: Request }) => {
        if (args.request.op === "get") return initial
        if (args.request.op === "pause") {
          throw {
            code: "task_execution_failed",
            message: "Team request failed",
            i18n_key: "requestFailed",
            i18n_params: { error: "版本冲突" },
          }
        }
        return next
      }
    )

    const { result } = renderHook(() => useAgentTeam(id))
    await settle()
    await expect(
      act(async () => {
        await result.current.act({ op: "pause" })
      })
    ).rejects.toBeTruthy()
    expect(result.current.error).toBe("requestFailed:版本冲突")
    expect(result.current.busy).toBe(false)

    await act(async () => {
      await result.current.act({ op: "resume" })
    })
    expect(result.current.error).toBeNull()
    expect(result.current.snapshot).toBe(next)
  })

  it("已开启会话进入终态后仍继续轮询下一次提案", async () => {
    const id = nextId++
    const base = snapshot(1)
    const completed: TeamSnapshot = {
      ...base,
      run: base.run && { ...base.run, status: "completed" },
    }
    const proposed = snapshot(2)
    let gets = 0
    call.mockImplementation(async () => (++gets === 1 ? completed : proposed))

    const { result } = renderHook(() => useAgentTeam(id))
    await settle()
    expect(result.current.snapshot).toBe(completed)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500)
    })
    expect(gets).toBe(2)
    expect(result.current.snapshot).toBe(proposed)
  })

  it("排队的 act 使用点击时可见版本，不被前一个结果偷换", async () => {
    const id = nextId++
    const initial = snapshot(4)
    const firstResult = snapshot(5)
    let resolveFirst!: (value: TeamSnapshot) => void
    let actionCalls = 0
    call.mockImplementation(
      async (_command: string, args: { request: Request }) => {
        if (args.request.op === "get") return initial
        actionCalls += 1
        if (actionCalls > 1) return initial
        return new Promise<TeamSnapshot>((resolve) => {
          resolveFirst = resolve
        })
      }
    )

    const { result } = renderHook(() => useAgentTeam(id))
    await settle()

    let first!: Promise<TeamSnapshot>
    let second!: Promise<TeamSnapshot>
    await act(async () => {
      first = result.current.act({ op: "pause" })
      second = result.current.act({ op: "resume" })
    })
    await act(async () => {
      resolveFirst(firstResult)
      await Promise.all([first, second])
    })

    const versions = requests()
      .filter((request) => request.op !== "get")
      .map((request) => request.revision)
    expect(versions).toEqual([4, 4])
  })

  it("不同会话互不串状态", async () => {
    const aId = nextId++
    const bId = nextId++
    const aSnapshot = snapshot(1, "A 目标")
    const bSnapshot = snapshot(1, "B 目标")
    call.mockImplementation(
      async (_command: string, args: { request: Request }) => {
        const request = args.request
        if (request.op === "get") {
          return request.conversationId === aId ? aSnapshot : bSnapshot
        }
        return request.conversationId === aId
          ? snapshot(2, "A 目标")
          : bSnapshot
      }
    )

    const a = renderHook(() => useAgentTeam(aId))
    const b = renderHook(() => useAgentTeam(bId))
    await settle()
    expect(a.result.current.snapshot).toBe(aSnapshot)
    expect(b.result.current.snapshot).toBe(bSnapshot)

    await act(async () => {
      await a.result.current.act({ op: "pause" })
    })
    expect(b.result.current.snapshot).toBe(bSnapshot)
    expect(requests()[2].conversationId).toBe(aId)
  })
})

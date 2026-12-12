import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  StaticConnectionStoreProvider,
  type ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import {
  StaticDelegationProvider,
  type DelegationContextValue,
} from "@/contexts/delegation-context"
import enMessages from "@/i18n/messages/en.json"
import { EMPTY_ATTENTION_INDEX } from "@/lib/conversation-attention"
import type {
  ClaudeSubagentTranscript,
  ClaudeWorkflowAgent,
  ClaudeWorkflowRun,
} from "@/lib/types"
import {
  ClaudeBackgroundViewer,
  type ClaudeBackgroundRequest,
} from "./claude-background-viewer"
import { LIVE_REFRESH_MS } from "./subagent-session-dialog"

const api = vi.hoisted(() => ({
  getClaudeSubagentTranscript: vi.fn(),
  getClaudeWorkflowRun: vi.fn(),
}))

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}))

const t = enMessages.ClaudeBackgroundViewer

const STORE: ConnectionStoreApi = {
  getConnection: () => undefined,
  getConnectPending: () => undefined,
  getConnectError: () => undefined,
  getActiveKey: () => null,
  subscribeKey: () => () => {},
  subscribeActiveKey: () => () => {},
  getAttention: () => EMPTY_ATTENTION_INDEX,
  subscribeAttention: () => () => {},
}
const DELEGATION: DelegationContextValue = {
  findByParentToolUseId: () => undefined,
  findByChildConversationId: () => undefined,
  findByTaskId: () => undefined,
  bindingsForParent: () => [],
}

function renderViewer(request: ClaudeBackgroundRequest) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StaticConnectionStoreProvider store={STORE}>
        <StaticDelegationProvider value={DELEGATION}>
          <ClaudeBackgroundViewer
            open
            onOpenChange={() => {}}
            request={request}
          />
        </StaticDelegationProvider>
      </StaticConnectionStoreProvider>
    </NextIntlClientProvider>
  )
}

const AGENT_REQUEST: ClaudeBackgroundRequest = {
  kind: "claudeBackground",
  mode: "agent",
  conversationId: "c1",
  agentId: "a1",
  runId: null,
  title: "Scan repo",
}

const WORKFLOW_REQUEST: ClaudeBackgroundRequest = {
  kind: "claudeBackground",
  mode: "workflow",
  conversationId: "c1",
  workflowId: "w1",
  title: "Release flow",
}

function transcript(
  over: Partial<ClaudeSubagentTranscript> = {}
): ClaudeSubagentTranscript {
  return {
    agent_id: "a1",
    run_id: null,
    description: "scan repo",
    agent_type: "explore",
    model: "sonnet",
    tool_use_id: null,
    finished: true,
    total: 1,
    offset: 0,
    limit: 200,
    tool_calls: [],
    timeline: [{ type: "text", text: "Reading files" }],
    mtime_ms: 1,
    size: 10,
    ...over,
  }
}

function wfAgent(
  id: string,
  over: Partial<ClaudeWorkflowAgent> = {}
): ClaudeWorkflowAgent {
  return {
    agent_id: id,
    label: id,
    phase: null,
    model: null,
    status: "completed",
    result_summary: null,
    ...over,
  }
}

function workflow(over: Partial<ClaudeWorkflowRun> = {}): ClaudeWorkflowRun {
  return {
    run_id: "run-1",
    task_id: null,
    tool_use_id: null,
    workflow_name: "release",
    summary: null,
    phases: [],
    agents: [],
    total_agents: 0,
    offset: 0,
    limit: 50,
    finished: true,
    output_file: null,
    result: null,
    result_truncated: false,
    mtime_ms: 1,
    ...over,
  }
}

function bodyText() {
  return document.body.textContent ?? ""
}

afterEach(() => {
  vi.useRealTimers()
  api.getClaudeSubagentTranscript.mockReset()
  api.getClaudeWorkflowRun.mockReset()
})

describe("ClaudeBackgroundViewer · agent", () => {
  it("渲染 agent 的时间线，默认请求最后一页", async () => {
    api.getClaudeSubagentTranscript.mockResolvedValue(transcript())
    renderViewer(AGENT_REQUEST)

    await waitFor(() => expect(bodyText()).toContain("Reading files"))
    const params = api.getClaudeSubagentTranscript.mock.calls[0]![0]
    expect(params).toMatchObject({ conversationId: "c1", agentId: "a1" })
    expect(params.offset).toBeUndefined()
    expect(screen.queryByTestId("claude-background-live")).toBeNull()
  })

  it("「加载更早」用更小的 offset 请求并拼在前面", async () => {
    api.getClaudeSubagentTranscript.mockImplementation(
      async (params: { offset?: number }) =>
        params.offset === 0
          ? transcript({
              offset: 0,
              total: 300,
              timeline: [{ type: "text", text: "Earlier step" }],
            })
          : transcript({
              offset: 200,
              total: 300,
              timeline: [{ type: "text", text: "Later step" }],
            })
    )
    renderViewer(AGENT_REQUEST)

    fireEvent.click(await screen.findByRole("button", { name: t.loadEarlier }))
    await waitFor(() => expect(bodyText()).toContain("Earlier step"))

    expect(api.getClaudeSubagentTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ offset: 0, limit: 200 })
    )
    expect(bodyText().indexOf("Earlier step")).toBeLessThan(
      bodyText().indexOf("Later step")
    )
    expect(screen.queryByRole("button", { name: t.loadEarlier })).toBeNull()
  })

  it("运行中每 2 秒轮询，finished 后停止", async () => {
    vi.useFakeTimers()
    api.getClaudeSubagentTranscript
      .mockResolvedValueOnce(transcript({ finished: false, mtime_ms: 1 }))
      .mockResolvedValue(transcript({ finished: true, mtime_ms: 2, size: 20 }))
    renderViewer(AGENT_REQUEST)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(api.getClaudeSubagentTranscript).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("claude-background-live")).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(api.getClaudeSubagentTranscript).toHaveBeenCalledTimes(2)
    expect(screen.queryByTestId("claude-background-live")).toBeNull()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 5)
    })
    expect(api.getClaudeSubagentTranscript).toHaveBeenCalledTimes(2)
  })

  it("请求失败显示错误文案，点重试后恢复", async () => {
    api.getClaudeSubagentTranscript
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue(transcript())
    renderViewer(AGENT_REQUEST)

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain(t.loadFailed)
    expect(alert.textContent).toContain("boom")

    fireEvent.click(screen.getByRole("button", { name: t.retry }))
    await waitFor(() => expect(bodyText()).toContain("Reading files"))
    expect(screen.queryByRole("alert")).toBeNull()
  })
})

describe("ClaudeBackgroundViewer · workflow", () => {
  const planner = wfAgent("p1", {
    label: "Planner",
    phase: "Plan",
    model: "opus",
    result_summary: "Plan done",
  })
  const builder = wfAgent("b1", {
    label: "Builder",
    phase: "Build",
    model: "sonnet",
    status: "running",
  })

  it("按阶段分组，选中 agent 后以 runId 请求它的转录", async () => {
    api.getClaudeWorkflowRun.mockResolvedValue(
      workflow({
        phases: ["Plan", "Build"],
        agents: [planner, builder],
        total_agents: 2,
        finished: false,
      })
    )
    api.getClaudeSubagentTranscript.mockResolvedValue(
      transcript({ agent_id: "b1", run_id: "run-1" })
    )
    renderViewer(WORKFLOW_REQUEST)

    expect(await screen.findByText("Plan")).toBeInTheDocument()
    expect(screen.getByText("Build")).toBeInTheDocument()
    expect(screen.getByText("Planner")).toBeInTheDocument()
    expect(screen.getByText("Plan done")).toBeInTheDocument()
    expect(screen.getByText(t.selectAgent)).toBeInTheDocument()
    // 没选中之前不请求任何转录。
    expect(api.getClaudeSubagentTranscript).not.toHaveBeenCalled()

    fireEvent.click(screen.getByText("Builder"))
    await waitFor(() => expect(bodyText()).toContain("Reading files"))
    expect(api.getClaudeSubagentTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: "c1",
        agentId: "b1",
        runId: "run-1",
      })
    )
  })

  it("agents 超过一页时「加载更多」按已加载数量作 offset 追加", async () => {
    api.getClaudeWorkflowRun.mockImplementation(
      async (params: { offset?: number }) =>
        params.offset === 2
          ? workflow({ agents: [wfAgent("g1", { label: "Gamma" })], offset: 2 })
          : workflow({
              agents: [
                wfAgent("a", { label: "Alpha" }),
                wfAgent("b", { label: "Beta" }),
              ],
              total_agents: 3,
            })
    )
    renderViewer(WORKFLOW_REQUEST)

    fireEvent.click(await screen.findByRole("button", { name: t.loadMore }))
    expect(await screen.findByText("Gamma")).toBeInTheDocument()
    expect(api.getClaudeWorkflowRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "w1", offset: 2 })
    )
    expect(screen.getByText("Alpha")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: t.loadMore })).toBeNull()
  })

  it("finished 后多一个「结果」页签，保留换行并提示截断", async () => {
    api.getClaudeWorkflowRun.mockResolvedValue(
      workflow({
        phases: ["Plan"],
        agents: [planner],
        total_agents: 1,
        finished: true,
        result: "line1\nline2",
        result_truncated: true,
      })
    )
    renderViewer(WORKFLOW_REQUEST)

    // Radix 的页签在 mousedown 时切换。
    fireEvent.mouseDown(await screen.findByRole("tab", { name: t.tabResult }))
    await waitFor(() => expect(bodyText()).toContain("line1\nline2"))
    expect(screen.getByText(t.resultTruncated)).toBeInTheDocument()
  })

  it("未结束时没有「结果」页签；运行中轮询、finished 后停止", async () => {
    vi.useFakeTimers()
    api.getClaudeWorkflowRun
      .mockResolvedValueOnce(
        workflow({ agents: [builder], total_agents: 1, finished: false })
      )
      .mockResolvedValue(
        workflow({
          agents: [{ ...builder, status: "completed" }],
          total_agents: 1,
          finished: true,
          mtime_ms: 2,
        })
      )
    renderViewer(WORKFLOW_REQUEST)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen.queryByRole("tab", { name: t.tabResult })).toBeNull()
    expect(api.getClaudeWorkflowRun).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS)
    })
    expect(api.getClaudeWorkflowRun).toHaveBeenCalledTimes(2)
    expect(screen.getByRole("tab", { name: t.tabResult })).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(LIVE_REFRESH_MS * 5)
    })
    expect(api.getClaudeWorkflowRun).toHaveBeenCalledTimes(2)
  })

  it("加载失败显示重试", async () => {
    api.getClaudeWorkflowRun
      .mockRejectedValueOnce(new Error("nope"))
      .mockResolvedValue(
        workflow({ agents: [planner], phases: ["Plan"], total_agents: 1 })
      )
    renderViewer(WORKFLOW_REQUEST)

    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toContain("nope")
    fireEvent.click(screen.getByRole("button", { name: t.retry }))
    expect(await screen.findByText("Planner")).toBeInTheDocument()
  })
})

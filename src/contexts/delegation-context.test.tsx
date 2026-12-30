import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReactNode } from "react"

import type { AcpEventDelivery } from "@/contexts/acp-connections-context"
import {
  DelegationProvider,
  useDelegation,
} from "@/contexts/delegation-context"
import { buildDelegationSeedEnvelopes } from "@/lib/delegation-seed"
import type { EventEnvelope } from "@/lib/types"

// Capture the envelope handler the provider registers via `useAcpEvent` so
// each test can drive the provider with synthetic acp://event envelopes.
// `useAcpEvent` runs during render, so the handler is captured synchronously
// on mount.
type CapturedHandler = (
  envelope: EventEnvelope,
  delivery?: AcpEventDelivery
) => void
let capturedHandler: CapturedHandler | null = null

const mockAttach = vi.fn()
const mockDetach = vi.fn()
// Each binding's release, by the key and conversation it bound.
const mockUnbinds = new Map<string, ReturnType<typeof vi.fn>>()
const mockBind = vi.fn((contextKey: string, conversationId: number) => {
  const unbind = vi.fn()
  mockUnbinds.set(`${contextKey}:${conversationId}`, unbind)
  return unbind
})

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    attachDelegationChild: mockAttach,
    detachDelegationChild: mockDetach,
    bindTranscriptView: mockBind,
  }),
  useAcpEvent: (handler: CapturedHandler) => {
    capturedHandler = handler
  },
}))

/** Render-side probe that exposes the binding lookup as text so tests can
 *  read the binding state by `data-testid="status"` without depending on
 *  any UI component. */
function BindingProbe({ parentToolUseId }: { parentToolUseId: string }) {
  const { findByParentToolUseId } = useDelegation()
  const binding = findByParentToolUseId(parentToolUseId)
  if (!binding) return <div data-testid="status">none</div>
  return (
    <div>
      <div data-testid="status">{binding.status}</div>
      <div data-testid="error-code">{binding.errorCode ?? "-"}</div>
      <div data-testid="agent">{binding.agentType}</div>
      <div data-testid="assistant">
        {binding.assistantId ?? "-"}:{binding.assistantName ?? "-"}
      </div>
    </div>
  )
}

/** Same idea for the task-id lookup a resumed delegation row depends on. */
function TaskIdProbe({ taskId }: { taskId: string }) {
  const { findByTaskId } = useDelegation()
  const binding = findByTaskId(taskId)
  return (
    <div>
      <div data-testid="by-task-id">{binding?.parentToolUseId ?? "none"}</div>
      <div data-testid="by-task-id-status">{binding?.status ?? "-"}</div>
    </div>
  )
}

/**
 * 远程委派绑定的探针：远程信息、本机 child* 是否为空、以及按远程会话 id 查本机
 * 绑定是否会误命中。
 */
function RemoteProbe({
  parentToolUseId,
  taskId,
  remoteConversationId,
}: {
  parentToolUseId: string
  taskId: string
  remoteConversationId: number
}) {
  const { findByParentToolUseId, findByTaskId, findByChildConversationId } =
    useDelegation()
  const binding = findByParentToolUseId(parentToolUseId)
  return (
    <div>
      <div data-testid="binding-status">{binding?.status ?? "-"}</div>
      <div data-testid="remote-status">{binding?.remote?.status ?? "-"}</div>
      <div data-testid="remote-name">
        {binding?.remote?.connectionName ?? "-"}
      </div>
      <div data-testid="remote-conversation">
        {binding?.remote?.conversationId ?? "-"}
      </div>
      <div data-testid="remote-result">
        {binding?.remote?.resultPreview ?? "-"}
      </div>
      <div data-testid="remote-blocked">
        {binding?.remote?.blockedOn ?? "-"}
      </div>
      <div data-testid="remote-error">{binding?.remote?.errorCode ?? "-"}</div>
      <div data-testid="child-conversation">
        {String(binding?.childConversationId)}
      </div>
      <div data-testid="child-connection">
        {String(binding?.childConnectionId)}
      </div>
      <div data-testid="by-child">
        {findByChildConversationId(remoteConversationId) ? "hit" : "none"}
      </div>
      <div data-testid="by-task">
        {findByTaskId(taskId)?.parentToolUseId ?? "none"}
      </div>
    </div>
  )
}

function renderProvider(children: ReactNode = null) {
  return render(
    <DelegationProvider>
      <BindingProbe parentToolUseId="pt-1" />
      {children}
    </DelegationProvider>
  )
}

/** Wait until the provider has registered its `useAcpEvent` handler. The
 *  capture is synchronous on mount, so this resolves on the first check; it
 *  stays a waitFor for resilience and must run with REAL timers. */
async function awaitHandlerCaptured() {
  await waitFor(() => expect(capturedHandler).not.toBeNull())
}

/** Drive a synthetic envelope through the provider's captured handler.
 *  Assumes `awaitHandlerCaptured` has already run. Works with fake
 *  timers because it's a synchronous dispatch. */
function dispatch(envelope: EventEnvelope) {
  if (!capturedHandler) {
    throw new Error(
      "capturedHandler not set — call awaitHandlerCaptured() with real timers first"
    )
  }
  act(() => {
    capturedHandler!(envelope)
  })
}

describe("DelegationProvider", () => {
  beforeEach(() => {
    // Fake timers are activated PER-TEST after the provider's async
    // subscribe-handler capture has resolved. Doing it in beforeEach
    // breaks waitFor (which polls via setTimeout) and stalls every test.
    capturedHandler = null
    mockAttach.mockReset()
    mockDetach.mockReset()
    mockBind.mockClear()
    mockUnbinds.clear()
  })

  afterEach(() => {
    // Defensive: clear any test-local fake-timer install. Real timers
    // are the harness default; useRealTimers is a no-op if no fakes
    // are active.
    vi.useRealTimers()
  })

  it("settles a confirmed close without an event and leaves a newer run alone", () => {
    const { result } = renderHook(useDelegation, {
      wrapper: DelegationProvider,
    })
    const started: EventEnvelope = {
      type: "delegation_started",
      seq: 1,
      connection_id: "p1",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      task_id: "close-task",
    }
    const target = {
      parentToolUseId: "pt-1",
      taskId: "close-task",
      childConversationId: 99,
      childConnectionId: "c1",
    }
    dispatch(started)
    const pendingClose = result.current.findByTaskId("close-task")
    dispatch({ ...started, seq: 2 })

    vi.useFakeTimers()
    act(() => {
      result.current.recordLocalEnd?.(target, pendingClose, { status: "ok" })
      vi.advanceTimersByTime(2_000)
    })
    expect(result.current.findByTaskId("close-task")?.status).toBe("running")
    expect(mockDetach).not.toHaveBeenCalled()

    const current = result.current.findByTaskId("close-task")
    act(() => {
      result.current.recordLocalEnd?.(target, current, {
        status: "err",
        errorCode: "canceled",
      })
    })
    expect(result.current.findByTaskId("close-task")).toMatchObject({
      status: "err",
      errorCode: "canceled",
    })
    act(() => vi.advanceTimersByTime(2_000))
    expect(mockDetach).toHaveBeenCalledExactlyOnceWith("c1")
  })

  it("keeps the same run across reconnect and ignores a snapshot older than a close", () => {
    const { result } = renderHook(useDelegation, {
      wrapper: DelegationProvider,
    })
    const started: EventEnvelope = {
      type: "delegation_started",
      seq: 1,
      connection_id: "p1",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      task_id: "close-task",
    }
    dispatch(started)
    const binding = result.current.findByTaskId("close-task")!
    const [snapshotStart] = buildDelegationSeedEnvelopes(
      "p1",
      [
        {
          parent_tool_use_id: "pt-1",
          child_connection_id: "c1",
          child_conversation_id: 99,
          agent_type: "codex",
          task_id: "close-task",
          started_seq: 1,
        },
      ],
      10
    )
    const replay = () =>
      capturedHandler!(snapshotStart, { seededFromSnapshot: true })
    act(replay)
    expect(result.current.findByTaskId("close-task")).toBe(binding)

    vi.useFakeTimers()
    act(() =>
      result.current.recordLocalEnd?.(binding, binding, { status: "ok" })
    )
    act(replay)
    expect(result.current.findByTaskId("close-task")?.status).toBe("ok")
    act(() => vi.advanceTimersByTime(2_000))
    expect(mockDetach).toHaveBeenCalledExactlyOnceWith("c1")
  })

  it("replaces the provisional history binding when a resumed task starts under its live key", () => {
    const { result } = renderHook(useDelegation, {
      wrapper: DelegationProvider,
    })
    const historical = {
      parentToolUseId: "call_history",
      taskId: "close-task",
      childConversationId: 99,
      childConnectionId: "c2",
    }
    vi.useFakeTimers()
    act(() =>
      result.current.recordLocalEnd?.(historical, undefined, { status: "err" })
    )
    expect(result.current.findByTaskId("close-task")?.status).toBe("err")
    dispatch({
      type: "delegation_started",
      seq: 10,
      connection_id: "p1",
      parent_connection_id: "p1",
      parent_tool_use_id: "exec-live",
      child_connection_id: "c2",
      child_conversation_id: 99,
      agent_type: "codex",
      task_id: "close-task",
      initial_run: false,
    })
    expect(result.current.findByParentToolUseId("call_history")).toBeUndefined()
    expect(result.current.findByTaskId("close-task")).toMatchObject({
      status: "running",
      parentToolUseId: "exec-live",
      childConnectionId: "c2",
    })
    act(() => vi.advanceTimersByTime(2_000))
    expect(mockDetach).not.toHaveBeenCalled()
  })

  it.each(["snapshot first", "response first"])(
    "settles a run closed from history with %s",
    (order) => {
      const { result } = renderHook(useDelegation, {
        wrapper: DelegationProvider,
      })
      const target = {
        parentToolUseId: "call_history",
        taskId: "close-task",
        childConnectionId: null,
        childConversationId: 99,
      }
      const [snapshotStart] = buildDelegationSeedEnvelopes(
        "p1",
        [
          {
            parent_tool_use_id: "exec-live",
            child_connection_id: "c1",
            child_conversation_id: 99,
            agent_type: "codex",
            task_id: "close-task",
            started_seq: 1,
            initial_run: true,
          },
        ],
        10
      )
      const replay = () =>
        act(() => capturedHandler!(snapshotStart, { seededFromSnapshot: true }))
      const close = () =>
        act(() =>
          result.current.recordLocalEnd?.(target, undefined, { status: "ok" })
        )
      vi.useFakeTimers()
      if (order === "snapshot first") replay()
      close()
      if (order === "response first") replay()
      expect(result.current.findByTaskId("close-task")).toMatchObject({
        parentToolUseId: "exec-live",
        childConnectionId: "c1",
        status: "ok",
      })
      act(() => vi.advanceTimersByTime(2_000))
      expect(mockDetach).toHaveBeenCalledExactlyOnceWith("c1")
    }
  )

  it("flips binding to err when delegation_completed arrives with kind=err and schedules a detach", async () => {
    // Regression for the termination-cascade gap
    // (.docs/issues/2026-05-24-delegation-termination-cascade.md): every
    // broker terminal path now emits DelegationCompleted, so the context's
    // existing `delegation_completed` branch has to flip the binding to
    // err — not stay at "running" — and the detach grace timer has to
    // fire on err as well as ok.
    renderProvider()
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("status")).toHaveTextContent("running")
    expect(mockAttach).toHaveBeenCalledTimes(1)

    // Install fake timers BEFORE the completed event so the setTimeout
    // scheduled by `cancelDetachTimer + setTimeout` registers as a fake
    // timer we can advance below.
    vi.useFakeTimers()
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      result: { kind: "err", error_code: "canceled" },
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("status")).toHaveTextContent("err")
    expect(screen.getByTestId("error-code")).toHaveTextContent("canceled")

    // Detach is delayed by CHILD_DETACH_GRACE_MS (2_000ms). Before the
    // timer fires the detach has been *scheduled* but not yet *called*.
    expect(mockDetach).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(mockDetach).toHaveBeenCalledWith("c1")
  })

  it("flips binding to ok and detaches when delegation_completed arrives with kind=ok", async () => {
    // Cover the happy-path detach so the err and ok paths share coverage.
    // Previously only the ok branch was exercised end-to-end (via the
    // broker happy-path → lifecycle.forward_turn_complete_to_broker emit).
    renderProvider()
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)

    vi.useFakeTimers()
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      result: { kind: "ok", duration_ms: 1234 },
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("status")).toHaveTextContent("ok")

    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(mockDetach).toHaveBeenCalledWith("c1")
  })

  it("synthesizes a minimal binding when delegation_completed arrives without a prior delegation_started", async () => {
    // Context-mount-after-start path (e.g. user switched tabs mid-delegation).
    // The completed event has to still update the binding so the parent UI
    // shows the terminal state instead of dropping the event silently.
    renderProvider()
    await awaitHandlerCaptured()

    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      result: { kind: "err", error_code: "timeout" },
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("status")).toHaveTextContent("err")
    expect(screen.getByTestId("error-code")).toHaveTextContent("timeout")
    // Regression lock (Medium): with no prior delegation_started, the binding
    // must take the agent_type the completion now carries — not a hardcoded
    // default — so the card shows the correct agent icon/label.
    expect(screen.getByTestId("agent")).toHaveTextContent("codex")
  })

  it("carries the assistant a delegation runs as, from either event", async () => {
    renderProvider()
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      assistant_id: 3,
      assistant_name: "Reviewer",
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("assistant")).toHaveTextContent("3:Reviewer")

    // A completion that arrives without its start still names the assistant.
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-2",
      child_connection_id: "c2",
      child_conversation_id: 100,
      agent_type: "codex",
      assistant_id: 4,
      assistant_name: "Planner",
      result: { kind: "ok" },
    } as unknown as EventEnvelope)
    // The probe watches pt-1; a plain agent delegation names none.
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("assistant")).toHaveTextContent("-:-")
  })

  it("cancels a pending detach when delegation_started replays for the same parent_tool_use_id", async () => {
    // Defensive: a reconnect / replay can re-emit delegation_started for
    // an entry currently mid-grace-period. The detach timer must be
    // canceled so the synthetic child state isn't torn down right as it
    // returns.
    renderProvider()
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)
    vi.useFakeTimers()
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      result: { kind: "ok", duration_ms: 100 },
    } as unknown as EventEnvelope)
    // Re-emit started before grace period expires
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    // Detach was canceled by the re-arriving start event.
    expect(mockDetach).not.toHaveBeenCalled()
  })

  // `resume_delegation` re-binds the child to the ORIGINAL delegate call's
  // tool_use_id, so the resume card's own id matches no binding. The broker
  // task id — which the resumed run deliberately keeps — is its only handle.
  it("finds a binding by the broker task id", async () => {
    render(
      <DelegationProvider>
        <TaskIdProbe taskId="task-abc" />
      </DelegationProvider>
    )
    await awaitHandlerCaptured()
    expect(screen.getByTestId("by-task-id")).toHaveTextContent("none")

    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-original",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      task_id: "task-abc",
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("by-task-id")).toHaveTextContent("pt-original")

    // The task id survives the child's completion, so the resumed card keeps
    // tracking it to its terminal status.
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-original",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      result: { kind: "ok", duration_ms: 100 },
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("by-task-id-status")).toHaveTextContent("ok")
  })

  it("lists a parent's bindings in start order, finished ones included", async () => {
    function ParentProbe({ parent }: { parent: string }) {
      const { bindingsForParent } = useDelegation()
      return (
        <div data-testid={`bindings-${parent}`}>
          {bindingsForParent(parent)
            .map((b) => `${b.childConnectionId}:${b.status}`)
            .join(",")}
        </div>
      )
    }
    render(
      <DelegationProvider>
        <ParentProbe parent="p1" />
        <ParentProbe parent="p2" />
      </DelegationProvider>
    )
    await awaitHandlerCaptured()
    const started = (parent: string, toolUseId: string, child: string) =>
      ({
        type: "delegation_started",
        parent_connection_id: parent,
        parent_tool_use_id: toolUseId,
        child_connection_id: child,
        child_conversation_id: 1,
        agent_type: "codex",
      }) as unknown as EventEnvelope
    dispatch(started("p1", "pt-a", "c-a"))
    dispatch(started("p2", "pt-x", "c-x"))
    dispatch(started("p1", "pt-b", "c-b"))
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-a",
      child_connection_id: "c-a",
      child_conversation_id: 1,
      agent_type: "codex",
      result: { kind: "ok", duration_ms: 1 },
    } as unknown as EventEnvelope)
    // Which still RUN is the parent's own `delegatedChildren`; the list only
    // says who each child is.
    expect(screen.getByTestId("bindings-p1")).toHaveTextContent(
      "c-a:ok,c-b:running"
    )
    expect(screen.getByTestId("bindings-p2")).toHaveTextContent("c-x:running")
  })

  it("does not match a different task id, or an empty one", async () => {
    render(
      <DelegationProvider>
        <TaskIdProbe taskId="task-other" />
        <TaskIdProbe taskId="" />
      </DelegationProvider>
    )
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-original",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      task_id: "task-abc",
    } as unknown as EventEnvelope)
    for (const probe of screen.getAllByTestId("by-task-id")) {
      expect(probe).toHaveTextContent("none")
    }
  })

  // A live `delegation_started` arrives before the child's first event, so its
  // attach needs no snapshot. A binding re-seeded from the parent's snapshot
  // names a child that is already mid-turn — maybe parked on a permission it
  // raised before this client attached, which on the desktop firehose nothing
  // else would ever deliver (#973) — so that attach hydrates.
  it("hydrates a child re-seeded from a snapshot, and only that one", async () => {
    renderProvider()
    await awaitHandlerCaptured()
    const started = (parentToolUseId: string, child: string) =>
      ({
        type: "delegation_started",
        parent_connection_id: "p1",
        parent_tool_use_id: parentToolUseId,
        child_connection_id: child,
        child_conversation_id: 99,
        agent_type: "codex",
      }) as unknown as EventEnvelope

    dispatch(started("pt-live", "c-live"))
    act(() => {
      capturedHandler!(started("pt-seeded", "c-seeded"), {
        seededFromSnapshot: true,
      })
    })

    expect(mockAttach).toHaveBeenCalledTimes(2)
    expect(mockAttach.mock.calls[0][0]).toMatchObject({
      connectionId: "c-live",
      hydrate: false,
    })
    expect(mockAttach.mock.calls[1][0]).toMatchObject({
      connectionId: "c-seeded",
      hydrate: true,
    })
  })

  // A child's open requests live in its transcript, which loads only into a
  // conversation bound to its connection. Bound by the provider itself, so a
  // child parked on a request reaches the delegation rows with no view of
  // its conversation mounted.
  it("binds a started child's transcript to its conversation before attaching it", async () => {
    renderProvider()
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)
    // Under the child's own connection id, its context key.
    expect(mockBind).toHaveBeenCalledWith("c1", 99)
    expect(mockBind.mock.invocationCallOrder[0]).toBeLessThan(
      mockAttach.mock.invocationCallOrder[0]
    )
  })

  it("releases the binding when the child is detached, not before", async () => {
    renderProvider()
    await awaitHandlerCaptured()
    dispatch({
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope)
    vi.useFakeTimers()
    dispatch({
      type: "delegation_completed",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
      result: { kind: "ok", duration_ms: 100 },
    } as unknown as EventEnvelope)
    const unbind = mockUnbinds.get("c1:99")!
    expect(unbind).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(2_000)
    })
    expect(unbind).toHaveBeenCalledTimes(1)
    expect(mockDetach).toHaveBeenCalledWith("c1")
  })

  it("rebinds once on a replayed start, and releases every binding on unmount", async () => {
    const view = renderProvider()
    await awaitHandlerCaptured()
    const started = {
      type: "delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      child_connection_id: "c1",
      child_conversation_id: 99,
      agent_type: "codex",
    } as unknown as EventEnvelope
    dispatch(started)
    const first = mockUnbinds.get("c1:99")!
    dispatch(started)
    // The earlier binding went before the new one was made.
    expect(first).toHaveBeenCalledTimes(1)
    expect(mockBind).toHaveBeenCalledTimes(2)
    const second = mockUnbinds.get("c1:99")!
    view.unmount()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

describe("DelegationProvider · 远程委派", () => {
  const REMOTE = {
    connection_id: 7,
    connection_name: "办公室 Mac mini",
    run_id: "run-abcdef123456",
    conversation_id: 512,
    link: "codeg://session/512",
    worktree: { path: "/repo/.worktrees/x", branch: "wt/x" },
  }

  const started = (overrides: Record<string, unknown> = {}) =>
    ({
      type: "remote_delegation_started",
      parent_connection_id: "p1",
      parent_tool_use_id: "pt-1",
      task_id: "task-1",
      remote: REMOTE,
      task_preview: "在远端跑 pnpm build",
      ...overrides,
    }) as unknown as EventEnvelope

  function renderRemote() {
    return renderProvider(
      <RemoteProbe
        parentToolUseId="pt-1"
        taskId="task-1"
        remoteConversationId={512}
      />
    )
  }

  beforeEach(() => {
    capturedHandler = null
    mockAttach.mockReset()
    mockDetach.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("binds a remote task with no local child, and never matches its remote conversation id", async () => {
    renderRemote()
    await awaitHandlerCaptured()
    dispatch(started())

    expect(screen.getByTestId("binding-status")).toHaveTextContent("running")
    expect(screen.getByTestId("remote-status")).toHaveTextContent("running")
    expect(screen.getByTestId("remote-name")).toHaveTextContent(
      "办公室 Mac mini"
    )
    expect(screen.getByTestId("remote-conversation")).toHaveTextContent("512")
    // 远程任务没有本机子连接/子会话：不去 attach 子连接，也绝不把远程会话 id
    // 当成本机会话 id 命中。
    expect(screen.getByTestId("child-conversation")).toHaveTextContent("null")
    expect(screen.getByTestId("child-connection")).toHaveTextContent("null")
    expect(mockAttach).not.toHaveBeenCalled()
    expect(screen.getByTestId("by-child")).toHaveTextContent("none")
    // task id 仍是找回绑定的把手（updated/completed 只带 task id）。
    expect(screen.getByTestId("by-task")).toHaveTextContent("pt-1")
  })

  it("applies updated (blocked) and completed (result preview) by task id", async () => {
    renderRemote()
    await awaitHandlerCaptured()
    dispatch(started())

    dispatch({
      type: "remote_delegation_updated",
      task_id: "task-1",
      status: "blocked",
      blocked_on: "permission",
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("remote-status")).toHaveTextContent("blocked")
    expect(screen.getByTestId("remote-blocked")).toHaveTextContent("permission")
    // 远程在等权限时任务仍在进行（不是本机三态里的失败）。
    expect(screen.getByTestId("binding-status")).toHaveTextContent("running")

    dispatch({
      type: "remote_delegation_completed",
      task_id: "task-1",
      status: "completed",
      result_preview: "构建通过",
      duration_ms: 4321,
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("remote-status")).toHaveTextContent("completed")
    expect(screen.getByTestId("remote-result")).toHaveTextContent("构建通过")
    expect(screen.getByTestId("binding-status")).toHaveTextContent("ok")
    // 终态后不再挂着「等权限」。
    expect(screen.getByTestId("remote-blocked")).toHaveTextContent("-")
  })

  it("keeps a failed remote task's error code", async () => {
    renderRemote()
    await awaitHandlerCaptured()
    dispatch(started())
    dispatch({
      type: "remote_delegation_completed",
      task_id: "task-1",
      status: "failed",
      error_code: "remote_run_lost",
    } as unknown as EventEnvelope)

    expect(screen.getByTestId("binding-status")).toHaveTextContent("err")
    expect(screen.getByTestId("remote-error")).toHaveTextContent(
      "remote_run_lost"
    )
  })

  it("does not regress to running when a started replay arrives after the terminal state", async () => {
    renderRemote()
    await awaitHandlerCaptured()
    dispatch(started())
    dispatch({
      type: "remote_delegation_completed",
      task_id: "task-1",
      status: "completed",
      result_preview: "构建通过",
    } as unknown as EventEnvelope)
    // 快照重放/重连会再发一遍 started：终态不能被它抹平。
    dispatch(started())

    expect(screen.getByTestId("remote-status")).toHaveTextContent("completed")
    expect(screen.getByTestId("binding-status")).toHaveTextContent("ok")
    expect(screen.getByTestId("remote-result")).toHaveTextContent("构建通过")
  })

  it("carries a status that arrived before the binding was established", async () => {
    renderRemote()
    await awaitHandlerCaptured()
    // 乱序：updated 先到（绑定还不知道 task 属于哪个工具调用）。
    dispatch({
      type: "remote_delegation_updated",
      task_id: "task-1",
      status: "unreachable",
    } as unknown as EventEnvelope)
    expect(screen.getByTestId("binding-status")).toHaveTextContent("-")

    dispatch(started())
    expect(screen.getByTestId("remote-status")).toHaveTextContent("unreachable")
    expect(screen.getByTestId("binding-status")).toHaveTextContent("running")
  })
})

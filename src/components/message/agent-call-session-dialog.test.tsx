import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  StaticConnectionStoreProvider,
  type ConnectionStoreApi,
} from "@/contexts/acp-connections-context"
import {
  StaticDelegationProvider,
  type DelegationContextValue,
} from "@/contexts/delegation-context"
import type { AdaptedToolCallPart } from "@/lib/adapters/ai-elements-adapter"
import { EMPTY_ATTENTION_INDEX } from "@/lib/conversation-attention"
import { AgentCallSessionDialog } from "./agent-call-session-dialog"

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

function renderDialog(part: AdaptedToolCallPart) {
  const ui = (p: AdaptedToolCallPart) => (
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StaticConnectionStoreProvider store={STORE}>
        <StaticDelegationProvider value={DELEGATION}>
          <AgentCallSessionDialog open onOpenChange={() => {}} part={p} />
        </StaticDelegationProvider>
      </StaticConnectionStoreProvider>
    </NextIntlClientProvider>
  )
  const result = render(ui(part))
  return {
    ...result,
    update: (p: AdaptedToolCallPart) => result.rerender(ui(p)),
  }
}

const input = JSON.stringify({
  subagent_type: "explore",
  description: "map repo",
  prompt: "List every module",
})

describe("AgentCallSessionDialog", () => {
  it("运行中显示任务、子智能体的过程和运行标记，并随卡片更新", () => {
    const { update } = renderDialog({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "Task",
      input,
      state: "input-available",
      agentTranscript: [{ type: "text", text: "Reading the src folder" }],
    })
    expect(screen.getByText("explore")).toBeInTheDocument()
    expect(screen.getByText("List every module")).toBeInTheDocument()
    // 流式正文会按词拆成多个元素，按整段文本核对。
    expect(document.body.textContent).toContain("Reading the src folder")
    expect(screen.getByTestId("agent-call-session-live")).toBeInTheDocument()

    // 父会话流带来新内容并结束：抽屉显示新内容和结果，运行标记消失。
    update({
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "Task",
      input,
      state: "output-available",
      output: "Found 12 modules",
      agentTranscript: [
        { type: "text", text: "Reading the src folder" },
        { type: "text", text: "Counting modules now" },
      ],
    })
    expect(document.body.textContent).toContain("Counting modules now")
    expect(document.body.textContent).toContain("Found 12 modules")
    expect(
      screen.queryByTestId("agent-call-session-live")
    ).not.toBeInTheDocument()
  })

  it("还没有任何内容时显示空状态", () => {
    renderDialog({
      type: "tool-call",
      toolCallId: "call-2",
      toolName: "Task",
      input,
      state: "input-available",
    })
    expect(
      screen.getByText(enMessages.Folder.chat.contentParts.agentSessionEmpty)
    ).toBeInTheDocument()
  })
})

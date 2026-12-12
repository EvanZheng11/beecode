import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import {
  SessionViewerHostContext,
  type SessionViewerHostValue,
} from "@/components/message/session-viewer-host-context"
import {
  useConversationRuntimeStore,
  type ConversationRuntimeSession,
} from "@/stores/conversation-runtime-store"
import { ContentPartsRenderer } from "../../content-parts-renderer"

/**
 * The "View details" link on a Claude Code `Workflow` tool card: it opens the
 * run in the transcript's viewer host, and only where that can work.
 */

const RUNTIME_KEY = 41
const t = enMessages.ClaudeBackgroundViewer

function seed(agentType: string, externalId: string | null) {
  const session = {
    conversationId: RUNTIME_KEY,
    externalId,
    detail: { summary: { agent_type: agentType } },
  } as unknown as ConversationRuntimeSession
  useConversationRuntimeStore.setState({
    byConversationId: new Map([[RUNTIME_KEY, session]]),
  })
}

function renderCard(
  host: SessionViewerHostValue | null,
  toolName = "Workflow"
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <SessionViewerHostContext.Provider value={host}>
        <ContentPartsRenderer
          parts={[
            {
              type: "tool-call",
              toolCallId: "toolu_wf1",
              toolName,
              input: JSON.stringify({ workflow: "release-check" }),
              output: null,
              state: "input-available",
            },
          ]}
          role="assistant"
        />
      </SessionViewerHostContext.Provider>
    </NextIntlClientProvider>
  )
}

afterEach(() => {
  useConversationRuntimeStore.setState({ byConversationId: new Map() })
})

describe("Workflow tool card details link", () => {
  it("opens the run by its tool call ID on a Claude session", async () => {
    seed("claude_code", "claude-session-1")
    const open = vi.fn()
    renderCard({ open, parentRuntimeKey: RUNTIME_KEY })
    await userEvent.click(screen.getByRole("button", { name: t.viewDetails }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "claudeBackground",
        mode: "workflow",
        conversationId: "claude-session-1",
        workflowId: "toolu_wf1",
      })
    )
  })

  it("is absent without a viewer host", () => {
    seed("claude_code", "claude-session-1")
    renderCard(null)
    expect(screen.queryByRole("button", { name: t.viewDetails })).toBeNull()
  })

  it("is absent on a session that is not Claude's", () => {
    seed("codex", "codex-session-1")
    renderCard({ open: vi.fn(), parentRuntimeKey: RUNTIME_KEY })
    expect(screen.queryByRole("button", { name: t.viewDetails })).toBeNull()
  })

  it("is absent before the Claude session ID is known", () => {
    seed("claude_code", null)
    renderCard({ open: vi.fn(), parentRuntimeKey: RUNTIME_KEY })
    expect(screen.queryByRole("button", { name: t.viewDetails })).toBeNull()
  })

  it("is not added to other tool calls", () => {
    seed("claude_code", "claude-session-1")
    renderCard({ open: vi.fn(), parentRuntimeKey: RUNTIME_KEY }, "Skill")
    expect(screen.queryByRole("button", { name: t.viewDetails })).toBeNull()
  })
})

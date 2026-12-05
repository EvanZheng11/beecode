import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { expect, it, vi } from "vitest"

import { CloseDelegationButton } from "./close-delegation-button"
import { SessionViewerHostContext } from "./session-viewer-host-context"
import type { DelegationCardModel } from "@/hooks/use-delegation-card-model"
import messages from "@/i18n/messages/en.json"

const { closeLocalDelegation, refetchDetail } = vi.hoisted(() => ({
  closeLocalDelegation: vi.fn(),
  refetchDetail: vi.fn(),
}))
vi.mock("@/lib/api", () => ({ closeLocalDelegation }))
vi.mock("@/stores/conversation-runtime-store", () => ({
  useConversationRuntimeActions: () => ({ refetchDetail }),
}))

const model: DelegationCardModel = {
  agentType: "pi",
  identity: {
    agentType: "pi",
    assistantId: null,
    assistantName: null,
    botUid: null,
  },
  task: "Review",
  taskId: "task-historical",
  status: "running",
  errorCode: undefined,
  childConversationId: 20,
  childConnectionId: null,
  remote: null,
  hasModel: true,
}

it("records the server's result for a historical task and refreshes its parent", async () => {
  const recordClosed = vi.fn()
  closeLocalDelegation.mockResolvedValue({ status: "canceled" })
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <SessionViewerHostContext.Provider
        value={{
          parentConversationId: 10,
          parentRuntimeKey: -10,
          open: vi.fn(),
        }}
      >
        <CloseDelegationButton model={{ ...model, recordClosed }} />
      </SessionViewerHostContext.Provider>
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button", { name: "End subtask" }))
  expect(closeLocalDelegation).not.toHaveBeenCalled()
  expect(screen.getByRole("alertdialog")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "End subtask" }))
  await waitFor(() =>
    expect(refetchDetail).toHaveBeenCalledWith(-10, { preserveLive: true })
  )
  expect(closeLocalDelegation).toHaveBeenCalledExactlyOnceWith({
    parent_conversation_id: 10,
    child_conversation_id: 20,
    task_id: "task-historical",
    child_connection_id: null,
  })
  expect(recordClosed).toHaveBeenCalledExactlyOnceWith("err", "canceled")
})

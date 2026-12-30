import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"

import { QuestionDialog } from "./question-dialog"
import enMessages from "@/i18n/messages/en.json"
import type { RequestAnswer } from "@/lib/agent-contract"
import type { QuestionRequest } from "@/lib/permission-request"
import { decorPartOf } from "@/lib/theme-decor/test-parts"

vi.mock("@/stores/conversation-runtime/store", () => ({
  useConversationRuntimeStore: (select: (state: unknown) => unknown) =>
    select({}),
}))
vi.mock("@/stores/conversation-runtime/selectors", () => ({
  selectTranscriptItem: () => null,
}))

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

function question(requestId: string, text: string): QuestionRequest {
  return {
    request_id: requestId,
    response_route: "live",
    type: "question",
    questions: [
      {
        id: `${requestId}-q`,
        question: text,
        header: "",
        multi_select: false,
        options: [],
      },
    ],
  }
}

describe("QuestionDialog", () => {
  it("returns nothing without a request", () => {
    const { container } = renderWithIntl(
      <QuestionDialog request={null} onRespond={() => {}} />
    )
    expect(container.firstChild).toBeNull()
  })

  it("超时恢复完整多题表单，保留多选和说明并作为新消息提交", async () => {
    const onAnswer = vi.fn()
    const questions = [
      {
        id: "recovered-0",
        header: "方式",
        question: "如何修复？",
        multi_select: false,
        options: [
          { label: "增量", description: "保留原实现" },
          { label: "重写", description: "重新实现" },
        ],
      },
      {
        id: "recovered-1",
        header: "范围",
        question: "修改哪些模块？",
        multi_select: true,
        options: [
          { label: "前端", description: "表单交互" },
          { label: "后端", description: "计时重提" },
        ],
      },
    ]
    renderWithIntl(
      <QuestionDialog
        request={null}
        onRespond={() => {}}
        recoveredQuestion={{
          tool_call_id: "expired-call",
          question: "如何修复？",
          questions,
        }}
        onAnswerRecovered={onAnswer}
      />
    )
    expect(
      screen.getByText(enMessages.Folder.chat.questionDialog.recoveredHint)
    ).toBeInTheDocument()
    expect(
      screen.queryByPlaceholderText("Type your answer...")
    ).not.toBeInTheDocument()
    expect(screen.getByText("保留原实现")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("radio", { name: /增量/ }))
    fireEvent.click(screen.getByRole("checkbox", { name: /前端/ }))
    fireEvent.click(screen.getByRole("checkbox", { name: /后端/ }))
    fireEvent.click(screen.getByRole("button", { name: /Submit/ }))
    await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(1))
    const sent = onAnswer.mock.calls[0][0] as string
    const payload = JSON.parse(sent.slice(sent.indexOf("\n") + 1))
    expect(payload).toEqual({
      questions,
      answers: [
        { questionId: "recovered-0", labels: ["增量"] },
        { questionId: "recovered-1", labels: ["前端", "后端"] },
      ],
      declined: false,
    })
  })

  it("renders the title plus the question text", () => {
    renderWithIntl(
      <QuestionDialog
        request={question("r-1", "Which file should I edit?")}
        onRespond={() => {}}
      />
    )
    const title = screen.getByText("Agent is asking a question")
    expect(decorPartOf(title, "notice")).not.toBeNull()
    expect(screen.getByText("Which file should I edit?")).toBeInTheDocument()
  })

  it.each(["未接收", "发送失败", "拒绝回答失败"])(
    "恢复卡%s时保留选择并允许重试",
    async (failure) => {
      const onAnswer = vi.fn()
      if (failure === "未接收") onAnswer.mockResolvedValueOnce(false)
      else onAnswer.mockRejectedValueOnce(new Error("连接断开"))
      onAnswer.mockResolvedValueOnce(true)
      renderWithIntl(
        <QuestionDialog
          request={null}
          onRespond={() => {}}
          recoveredQuestion={{
            tool_call_id: "retry-question",
            question: "选择实现",
            questions: [
              {
                id: "recovered-0",
                question: "选择实现",
                header: "实现",
                multi_select: false,
                options: [{ label: "增量", description: "保留已有代码" }],
              },
            ],
          }}
          onAnswerRecovered={onAnswer}
        />
      )
      const choice = screen.getByRole("radio", { name: /增量/ })
      fireEvent.click(choice)
      const command = failure === "拒绝回答失败" ? /Skip/ : /Submit/
      fireEvent.click(screen.getByRole("button", { name: command }))
      await waitFor(() =>
        expect(screen.getByRole("button", { name: command })).toBeEnabled()
      )
      expect(choice).toHaveAttribute("aria-checked", "true")
      fireEvent.click(screen.getByRole("button", { name: command }))
      await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2))
      expect(onAnswer.mock.calls[1][0]).toBe(onAnswer.mock.calls[0][0])
      expect(screen.getByRole("button", { name: command })).toBeDisabled()
    }
  )

  it("恢复卡等待发送 Promise 确认后才保持成功状态", async () => {
    let finish!: (accepted: boolean) => void
    const onAnswer = vi.fn(
      () => new Promise<boolean>((resolve) => (finish = resolve))
    )
    renderWithIntl(
      <QuestionDialog
        request={null}
        onRespond={() => {}}
        recoveredQuestion={{
          tool_call_id: "pending-send",
          question: "选择实现",
          questions: [
            {
              id: "recovered-0",
              question: "选择实现",
              header: "实现",
              multi_select: false,
              options: [{ label: "增量", description: "保留已有代码" }],
            },
          ],
        }}
        onAnswerRecovered={onAnswer}
      />
    )
    fireEvent.click(screen.getByRole("radio", { name: /增量/ }))
    fireEvent.click(screen.getByRole("button", { name: /Submit/ }))
    expect(screen.getByRole("button", { name: /Submit/ })).toBeDisabled()
    finish(false)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Submit/ })).toBeEnabled()
    )
  })

  it("disables Send until the answer has non-whitespace content", () => {
    renderWithIntl(
      <QuestionDialog request={question("r-2", "?")} onRespond={() => {}} />
    )
    const sendBtn = screen.getByRole("button", { name: /Send/i })
    expect(sendBtn).toBeDisabled()

    const textarea = screen.getByPlaceholderText("Type your answer...")
    fireEvent.change(textarea, { target: { value: "   " } })
    expect(sendBtn).toBeDisabled()

    fireEvent.change(textarea, { target: { value: "yes" } })
    expect(sendBtn).not.toBeDisabled()
  })

  it("answers the question with the trimmed text", () => {
    const onRespond = vi.fn()
    renderWithIntl(
      <QuestionDialog request={question("r-3", "?")} onRespond={onRespond} />
    )
    const textarea = screen.getByPlaceholderText("Type your answer...")
    fireEvent.change(textarea, { target: { value: "   hello world   " } })
    fireEvent.click(screen.getByRole("button", { name: /Send/i }))
    expect(onRespond).toHaveBeenCalledTimes(1)
    expect(onRespond).toHaveBeenCalledWith({
      type: "answers",
      answers: [{ question_id: "r-3-q", labels: ["hello world"] }],
    })
  })

  it("declines when the user skips", () => {
    const onRespond = vi.fn()
    renderWithIntl(
      <QuestionDialog request={question("r-4", "?")} onRespond={onRespond} />
    )
    fireEvent.click(screen.getByRole("button", { name: "Skip" }))
    expect(onRespond).toHaveBeenCalledWith({ type: "decline" })
  })

  it("locks while the answer is out and keeps the text when it fails", async () => {
    let reject: (reason: unknown) => void = () => {}
    const onRespond = vi.fn<(answer: RequestAnswer) => Promise<unknown>>(
      () =>
        new Promise((_res, rej) => {
          reject = rej
        })
    )
    renderWithIntl(
      <QuestionDialog request={question("r-5", "?")} onRespond={onRespond} />
    )
    const textarea = screen.getByPlaceholderText(
      "Type your answer..."
    ) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "draft" } })
    fireEvent.click(screen.getByRole("button", { name: /Send/i }))
    expect(screen.getByRole("button", { name: "Skip" })).toBeDisabled()
    expect(textarea.readOnly).toBe(true)

    await act(async () => reject(new Error("offline")))
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(textarea.value).toBe("draft")
    expect(screen.getByRole("button", { name: "Skip" })).not.toBeDisabled()
  })

  it("resets the answer when another request takes its place", () => {
    // A stale draft must not bleed into the next question.
    const { rerender } = renderWithIntl(
      <QuestionDialog
        request={question("r-a", "First?")}
        onRespond={() => {}}
      />
    )
    const textarea = screen.getByPlaceholderText(
      "Type your answer..."
    ) as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: "draft answer" } })
    expect(textarea.value).toBe("draft answer")

    rerender(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <QuestionDialog
          request={question("r-b", "Second?")}
          onRespond={() => {}}
        />
      </NextIntlClientProvider>
    )
    const refreshed = screen.getByPlaceholderText(
      "Type your answer..."
    ) as HTMLTextAreaElement
    expect(refreshed.value).toBe("")
  })
})

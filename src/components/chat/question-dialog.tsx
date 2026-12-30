"use client"

import { useState, useRef, useEffect, useCallback } from "react"
import { useTranslations } from "next-intl"
import { MessageCircleQuestion, SendHorizonal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { AskQuestionCard } from "@/components/chat/ask-question-card"
import {
  BlockingCardCollapseButton,
  firstNonEmptyLine,
  isPromiseLike,
  useBlockingCardCollapse,
  useBlockingCardResponse,
} from "@/components/chat/blocking-card-collapse"
import {
  useRequestAnswer,
  type RequestResponder,
} from "@/components/chat/permission-dialog"
import { matchShortcutEvent } from "@/lib/keyboard-shortcuts"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { useImeGuard } from "@/hooks/use-ime-guard"
import {
  declineAnswer,
  freeTextAnswer,
  type QuestionRequest,
} from "@/lib/permission-request"
import { cn } from "@/lib/utils"
import type { PendingQuestion } from "@/contexts/acp-connections-context"

interface QuestionDialogProps {
  /**
   * An open question request asking one free-text question (see
   * `isFreeTextQuestion`); `null` renders nothing. A multiple-choice set
   * renders as `QuestionRequestCard` instead.
   */
  request: QuestionRequest | null
  /**
   * Send the answer. While the returned promise is out the answer stays in
   * the box and the card is locked; once it resolves the card stays locked
   * until the request is resolved or withdrawn and the card goes; a rejection
   * shows inline with the box editable again.
   */
  onRespond: RequestResponder
  /** 恢复提问的提交入口：原 MCP 调用已结束，回答作为新消息发送；
   *  多选表单交给 `AskQuestionCard`，没有实时开放请求时单独渲染。 */
  recoveredQuestion?: PendingQuestion | null
  onAnswerRecovered?: (
    answer: string
  ) => void | boolean | Promise<void | boolean>
}

export function QuestionDialog({
  request,
  onRespond,
  recoveredQuestion,
  onAnswerRecovered,
}: QuestionDialogProps) {
  const t = useTranslations("Folder.chat.questionDialog")
  const tAsk = useTranslations("Folder.chat.askQuestion")
  const ime = useImeGuard()
  const { shortcuts } = useShortcutSettings()
  const [answer, setAnswer] = useState("")
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prevRequestIdRef = useRef<string | null>(null)
  // 恢复提问的发送状态，与实时请求的 `useRequestAnswer` 分开。
  const recoveredId = recoveredQuestion?.tool_call_id ?? null
  const recoveredResponse = useBlockingCardResponse(recoveredId)
  const currentRecoveredIdRef = useRef(recoveredId)
  useEffect(() => {
    currentRecoveredIdRef.current = recoveredId
  }, [recoveredId])

  const requestId = request?.request_id ?? null
  if (requestId !== prevRequestIdRef.current) {
    prevRequestIdRef.current = requestId
    if (requestId && answer !== "") {
      setAnswer("")
    }
  }
  const response = useRequestAnswer(requestId, onRespond)
  const { sending, send } = response
  const recoveredSending = recoveredResponse.state === "sending"
  const collapse = useBlockingCardCollapse(requestId, {
    locked: recoveredQuestion ? recoveredSending : sending,
  })

  useEffect(() => {
    if (requestId || recoveredId) {
      textareaRef.current?.focus()
    }
  }, [requestId, recoveredId])

  const handleRecoveredSubmit = useCallback(
    (declined = false) => {
      const trimmed = answer.trim()
      if (!recoveredQuestion || !onAnswerRecovered || (!trimmed && !declined))
        return
      if (recoveredResponse.state === "sending") return
      const id = recoveredId
      const result = onAnswerRecovered(trimmed)
      if (!isPromiseLike(result)) {
        if (result === false) recoveredResponse.record(id, "failed")
        else {
          setAnswer("")
          recoveredResponse.record(id, "idle")
        }
        return
      }
      recoveredResponse.record(id, "sending")
      // 换题后的迟到结算不能污染新题的锁定与错误状态。
      result.then(
        (accepted) => {
          if (currentRecoveredIdRef.current !== id) return
          if (accepted === false) {
            recoveredResponse.record(id, "failed")
            return
          }
          setAnswer("")
          recoveredResponse.record(id, "idle")
        },
        () => {
          if (currentRecoveredIdRef.current !== id) return
          recoveredResponse.record(id, "failed")
        }
      )
    },
    [
      answer,
      recoveredQuestion,
      onAnswerRecovered,
      recoveredResponse,
      recoveredId,
    ]
  )
  const handleSubmit = useCallback(() => {
    const trimmed = answer.trim()
    if (!request || !trimmed || sending) return
    send(freeTextAnswer(request, trimmed))
  }, [answer, request, send, sending])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // The Enter that confirms a CJK candidate must reach the IME, not send.
      if (ime.isComposing(e)) return
      if (matchShortcutEvent(e, shortcuts.send_message)) {
        e.preventDefault()
        if (recoveredQuestion) handleRecoveredSubmit(false)
        else handleSubmit()
      }
    },
    [ime, handleSubmit, handleRecoveredSubmit, recoveredQuestion, shortcuts]
  )

  if (recoveredQuestion?.questions?.length) {
    return (
      <AskQuestionCard
        key={recoveredQuestion.tool_call_id}
        lockAfterSubmit
        question={{
          question_id: recoveredQuestion.tool_call_id,
          questions: recoveredQuestion.questions,
          created_at: "",
        }}
        subtitle={t("recoveredHint")}
        onAnswer={async (_questionId, answer) => {
          const accepted = await onAnswerRecovered?.(
            `${t("recoveredHint")}\n${JSON.stringify({
              questions: recoveredQuestion.questions,
              answers: answer.answers,
              declined: answer.declined,
            })}`
          )
          if (accepted === false) {
            console.warn(
              "[QuestionDialog] 恢复提问的回答未发送，保留选择供重试"
            )
            throw new Error("恢复提问的回答未发送")
          }
        }}
      />
    )
  }

  // 超时恢复的自由文本提问没有实时开放请求：直接渲染恢复卡片，
  // 与开放请求共用同一套锁定与失败重试状态。
  const isRecovered = Boolean(recoveredQuestion)
  if (!request && !isRecovered) return null
  const question = request?.questions[0]?.question ?? recoveredQuestion?.question ?? ""
  const firstLine = firstNonEmptyLine(question)
  const submitFailed = isRecovered
    ? recoveredResponse.state === "failed"
    : response.state === "failed"

  return (
    <div
      role="group"
      aria-label={t("title")}
      data-decor-part="notice"
      className="mx-4 mb-3 rounded-xl border border-primary/30 bg-card/95 p-3 shadow-sm"
    >
      <div className="flex items-center gap-1.5 text-sm font-medium">
        <MessageCircleQuestion className="h-4 w-4 shrink-0 text-primary-text" />
        <span className="shrink-0">{t("title")}</span>
        {collapse.collapsed && firstLine ? (
          <span className="min-w-0 truncate font-normal text-muted-foreground">
            <span aria-hidden> · </span>
            {firstLine}
          </span>
        ) : null}
        <BlockingCardCollapseButton collapse={collapse} className="ms-auto" />
      </div>

      {/* Folded, hidden rather than unmounted: what is typed stays. */}
      <div id={collapse.bodyId} hidden={collapse.collapsed}>
        <p className="mt-2 text-sm text-foreground/90 whitespace-pre-wrap">
          {question}
        </p>

        <div className="mt-3 flex gap-2">
          <textarea
            ref={textareaRef}
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            {...ime.props}
            onKeyDown={handleKeyDown}
            placeholder={t("placeholder")}
            rows={2}
            readOnly={isRecovered ? recoveredSending : sending}
            className={cn(
              "flex-1 resize-none rounded-md border border-border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              (isRecovered ? recoveredSending : sending) && "opacity-70"
            )}
          />
          <div className="flex flex-col justify-end gap-1.5">
            {isRecovered ? (
              <Button
                variant="ghost"
                size="sm"
                disabled={recoveredSending}
                onClick={() => handleRecoveredSubmit(true)}
              >
                {tAsk("skip")}
              </Button>
            ) : (
              /* Every live card can be declined. */
              <Button
                variant="ghost"
                size="sm"
                disabled={sending}
                onClick={() => send(declineAnswer())}
              >
                {tAsk("skip")}
              </Button>
            )}
            <Button
              size="sm"
              disabled={
                !answer.trim() || (isRecovered ? recoveredSending : sending)
              }
              onClick={
                isRecovered
                  ? () => handleRecoveredSubmit()
                  : handleSubmit
              }
            >
              <SendHorizonal className="mr-1.5 h-3.5 w-3.5" />
              {t("send")}
            </Button>
          </div>
        </div>
        {submitFailed && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {t("sendFailed")}
          </p>
        )}
      </div>
    </div>
  )
}

"use client"

import { useState, useRef, useEffect, useCallback } from "react"
import { useTranslations } from "next-intl"
import { MessageCircleQuestion, SendHorizonal } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  BlockingCardCollapseButton,
  firstNonEmptyLine,
  isPromiseLike,
  useBlockingCardCollapse,
  useBlockingCardResponse,
} from "@/components/chat/blocking-card-collapse"
import { matchShortcutEvent } from "@/lib/keyboard-shortcuts"
import { useShortcutSettings } from "@/hooks/use-shortcut-settings"
import { useImeGuard } from "@/hooks/use-ime-guard"
import { cn } from "@/lib/utils"
import type { PendingQuestion } from "@/contexts/acp-connections-context"
import { AskQuestionCard } from "@/components/chat/ask-question-card"

interface QuestionDialogProps {
  question: PendingQuestion | null
  onAnswer: (answer: string) => void | boolean | Promise<void | boolean>
}

export function QuestionDialog({ question, onAnswer }: QuestionDialogProps) {
  const t = useTranslations("Folder.chat.questionDialog")
  const ime = useImeGuard()
  const { shortcuts } = useShortcutSettings()
  const [answer, setAnswer] = useState("")
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const prevQuestionIdRef = useRef<string | null>(null)

  const questionId = question?.tool_call_id ?? null
  // The answer on its way, and how the last one went — both for the question
  // they were sent for only (see the settlement in `handleSubmit`).
  const { state: submitState, record: recordSubmit } =
    useBlockingCardResponse(questionId)
  if (questionId !== prevQuestionIdRef.current) {
    prevQuestionIdRef.current = questionId
    if (questionId && answer !== "") {
      setAnswer("")
    }
  }
  const sending = submitState === "sending"
  const collapse = useBlockingCardCollapse(questionId, { locked: sending })

  // The question on the card now, read by a settlement that comes back later.
  const currentIdRef = useRef(questionId)
  useEffect(() => {
    currentIdRef.current = questionId
  }, [questionId])

  useEffect(() => {
    if (question) {
      textareaRef.current?.focus()
    }
  }, [question])

  const handleSubmit = useCallback(() => {
    const trimmed = answer.trim()
    if (!trimmed || sending) return
    const id = questionId
    const result = onAnswer(trimmed)
    if (!isPromiseLike(result)) {
      if (result === false) recordSubmit(id, "failed")
      else setAnswer("")
      return
    }
    recordSubmit(id, "sending")
    // A settlement for a question no longer on the card is dropped: the new
    // one's answer, lock and error are its own.
    result.then(
      (accepted) => {
        if (currentIdRef.current !== id) return
        if (accepted === false) {
          recordSubmit(id, "failed")
          return
        }
        setAnswer("")
        recordSubmit(id, "idle")
      },
      () => {
        if (currentIdRef.current !== id) return
        recordSubmit(id, "failed")
      }
    )
  }, [answer, onAnswer, questionId, sending, recordSubmit])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // The Enter that confirms a CJK candidate must reach the IME, not send.
      if (ime.isComposing(e)) return
      if (matchShortcutEvent(e, shortcuts.send_message)) {
        e.preventDefault()
        handleSubmit()
      }
    },
    [ime, handleSubmit, shortcuts]
  )

  if (!question) return null

  if (question.questions?.length) {
    return (
      <AskQuestionCard
        key={question.tool_call_id}
        lockAfterSubmit
        question={{
          question_id: question.tool_call_id,
          questions: question.questions,
          created_at: "",
        }}
        subtitle={t("recoveredHint")}
        onAnswer={async (_questionId, answer) => {
          const accepted = await onAnswer(
            `${t("recoveredHint")}\n${JSON.stringify({
              questions: question.questions,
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

  const firstLine = firstNonEmptyLine(question.question)

  return (
    <div
      role="group"
      aria-label={t("title")}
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
          {question.question}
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
            readOnly={sending}
            className={cn(
              "flex-1 resize-none rounded-md border border-border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              sending && "opacity-70"
            )}
          />
          <Button
            size="sm"
            disabled={!answer.trim() || sending}
            onClick={handleSubmit}
            className="self-end"
          >
            <SendHorizonal className="mr-1.5 h-3.5 w-3.5" />
            {t("send")}
          </Button>
        </div>
        {submitState === "failed" && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {t("sendFailed")}
          </p>
        )}
      </div>
    </div>
  )
}

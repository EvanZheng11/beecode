"use client"

import { useState } from "react"
import { LoaderCircleIcon, SquareIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useSessionViewerHost } from "@/components/message/session-viewer-host-context"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import type { DelegationCardModel } from "@/hooks/use-delegation-card-model"
import { closeLocalDelegation } from "@/lib/api"
import { toErrorMessage } from "@/lib/app-error"
import { useConversationRuntimeActions } from "@/stores/conversation-runtime-store"

export function CloseDelegationButton({
  model,
}: {
  model: DelegationCardModel
}) {
  const t = useTranslations("Folder.chat.delegation")
  const viewerHost = useSessionViewerHost()
  const parentId = viewerHost?.parentConversationId
  const { refetchDetail } = useConversationRuntimeActions()
  const [pending, setPending] = useState(false)
  const {
    taskId,
    childConversationId,
    closeConnectionId,
    closeStartedSeq,
    status,
    remote,
    recordClosed,
  } = model
  const run = `${taskId}:${closeConnectionId ?? ""}:${closeStartedSeq ?? ""}`
  if (
    remote ||
    parentId == null ||
    parentId <= 0 ||
    childConversationId == null ||
    !taskId ||
    !recordClosed ||
    (status !== "running" && status !== "waiting")
  ) {
    return null
  }

  async function close(params: Parameters<typeof closeLocalDelegation>[0]) {
    if (pending) return
    setPending(true)
    try {
      const result = await closeLocalDelegation(params)
      if (!["completed", "canceled", "failed"].includes(result.status)) {
        throw new Error(t("closeLocalFailed"))
      }
      recordClosed?.(
        result.status === "completed" ? "ok" : "err",
        result.error_code ??
          (result.status === "canceled" ? "canceled" : undefined)
      )
      void refetchDetail(
        viewerHost?.parentRuntimeKey ?? params.parent_conversation_id,
        { preserveLive: true }
      )
    } catch (error) {
      toast.error(t("closeLocalFailed"), { description: toErrorMessage(error) })
    } finally {
      setPending(false)
    }
  }

  return (
    <AlertDialog key={run}>
      <AlertDialogTrigger asChild>
        <Button type="button" size="xs" variant="ghost" disabled={pending}>
          {pending ? (
            <LoaderCircleIcon className="animate-spin" />
          ) : (
            <SquareIcon />
          )}
          {t("closeLocal")}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("closeLocalTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("closeLocalDescription")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("closeLocalBack")}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() =>
              void close({
                parent_conversation_id: parentId,
                child_conversation_id: childConversationId,
                task_id: taskId,
                child_connection_id: closeConnectionId ?? null,
              })
            }
          >
            {t("closeLocal")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

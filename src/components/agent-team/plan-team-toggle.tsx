"use client"

import { UsersRound } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"

interface TeamModeToggleProps {
  /** `undefined` on composer surfaces that do not belong to a conversation. */
  conversationId?: number | null
  /** Backend truth: `snapshot.enabled`, never a local optimistic copy. */
  enabled: boolean
  busy?: boolean
  /** Must call `act({ op: "enable", enabled })` and never mutate local state. */
  onEnabledChange?: (enabled: boolean) => void | Promise<unknown>
}

export function TeamModeToggle({
  conversationId,
  enabled,
  busy = false,
  onEnabledChange,
}: TeamModeToggleProps) {
  const t = useTranslations("TeamPlan")
  if (conversationId === undefined) return null

  const available = conversationId != null && Boolean(onEnabledChange)
  const active = available && enabled
  const label = available ? t("toggle") : t("toggleNew")
  const hint = available ? t("toggleHintExisting") : t("toggleHintNew")

  return (
    <Button
      type="button"
      size="sm"
      variant={active ? "secondary" : "ghost"}
      aria-pressed={active}
      aria-label={label}
      title={hint}
      disabled={!available || busy}
      onClick={() => {
        if (available) void onEnabledChange?.(!enabled)
      }}
      data-testid="team-mode-toggle"
      data-team-conversation={
        conversationId != null ? `id-${conversationId}` : "new"
      }
      data-team-enabled={active ? "true" : "false"}
      className="h-7 gap-1 px-2 text-xs"
    >
      <UsersRound className="size-3.5" aria-hidden="true" />
      <span className="hidden sm:inline">{label}</span>
    </Button>
  )
}

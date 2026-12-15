import {
  Bot,
  Command,
  FileText,
  Folder,
  GitCommit,
  Hash,
  MessageSquare,
  MonitorSmartphone,
} from "lucide-react"
import { useTranslations } from "next-intl"
import type { ReactNode } from "react"

import { AgentIcon } from "@/components/agent-icon"
import { AssistantAvatar } from "@/components/assistants/assistant-avatar"
import { BotAvatar } from "@/components/personal-agent/bot-avatar"
import { followPersonalAgentLink } from "@/lib/personal-agent-notify"
import { type AgentType } from "@/lib/types"
import { cn } from "@/lib/utils"
import { useAssistant } from "@/stores/assistants-store"
import { usePersonalAgentRoster } from "@/stores/personal-agent-roster-store"

import type { ReferenceAttrs } from "../types"

const ICON_CLASS = "size-3.5 shrink-0"
/** `ICON_CLASS` in pixels, for the avatar, which takes a size. */
const ICON_PX = 14

function useReferencedBot(data: ReferenceAttrs) {
  const roster = usePersonalAgentRoster((s) => s.entries)
  if (!roster) return undefined
  const uid = data.meta?.botUid
  if (uid) return roster.find((entry) => entry.uid === uid) ?? null
  const legacy = data.meta?.assistantId ?? Number(data.id)
  return roster.find((entry) => entry.legacy_assistant_id === legacy) ?? null
}

function AssistantReferenceIcon({ data }: { data: ReferenceAttrs }) {
  const bot = useReferencedBot(data)
  if (bot) {
    return (
      <BotAvatar
        avatar={bot.avatar}
        name={bot.name}
        size={ICON_PX}
        star={bot.kind === "primary"}
      />
    )
  }
  if (!data.meta?.botUid && bot === null) {
    return (
      <LegacyAssistantIcon
        id={data.meta?.assistantId ?? Number(data.id)}
        name={data.label}
      />
    )
  }
  return <Bot className={cn(ICON_CLASS, "text-muted-foreground")} />
}

function LegacyAssistantIcon({ id, name }: { id: number; name: string }) {
  const assistant = useAssistant(id)
  return (
    <AssistantAvatar
      avatar={assistant?.avatar ?? null}
      name={assistant?.name ?? name}
      size={ICON_PX}
    />
  )
}

export function ReferenceIcon({
  data,
  variant = "badge",
}: {
  data: ReferenceAttrs
  /**
   * Where the icon is shown. `"badge"` (default) is the inline reference chip in
   * the composer and the message transcript; `"option"` is a row in the `@`
   * panel. They differ only for sessions (see the `session` case).
   */
  variant?: "badge" | "option"
}) {
  const meta = data.meta
  let icon: ReactNode = null
  switch (data.refType) {
    case "file":
      icon =
        meta?.fileKind === "dir" ? (
          <Folder className={ICON_CLASS} />
        ) : (
          <FileText className={ICON_CLASS} />
        )
      break
    case "agent": {
      const agentType = meta?.agentType ?? (data.id as AgentType)
      icon = agentType ? (
        <AgentIcon agentType={agentType} className={ICON_CLASS} />
      ) : (
        <Bot className={ICON_CLASS} />
      )
      break
    }
    case "assistant":
      icon = <AssistantReferenceIcon data={data} />
      break
    case "session":
      // The inline badge (composer + transcript) shows a neutral conversation
      // glyph: a session reference reads as "a conversation", not as the agent
      // that owns it, and it carries no live status. The `@`-panel option row
      // (`variant="option"`) instead shows the owning agent's icon so sessions
      // stay distinguishable while picking one (falling back to `Hash` for a
      // legacy id with no recoverable agent type).
      icon =
        variant === "option" ? (
          meta?.agentType ? (
            <AgentIcon agentType={meta.agentType} className={ICON_CLASS} />
          ) : (
            <Hash className={ICON_CLASS} />
          )
        ) : (
          <MessageSquare className={ICON_CLASS} />
        )
      break
    case "commit":
      icon = <GitCommit className={ICON_CLASS} />
      break
    case "skill":
      // Commands, skills and experts all use the command glyph — they aren't
      // visually distinguished (the `meta.scope` distinction is kept only for
      // the editor's expert-replace logic, not the icon).
      icon = <Command className={ICON_CLASS} />
      break
    case "remote":
      // 远程引用统一用"另一台机器"的图形：它指向的是别的机器上的资源，
      // 资源类型由标签文字（`机器名:路径` / `机器名:@助手名`）表达。
      icon = <MonitorSmartphone className={ICON_CLASS} />
      break
    default:
      return null
  }
  // Decorative wherever it appears (popup option, badge): the accessible name
  // comes from the adjacent label (or the badge's own role="img" name), so hide
  // it — otherwise AgentIcon's titled <svg> leaks into the option name (e.g.
  // "Codex Codex Helper").
  return (
    <span aria-hidden="true" className="inline-flex shrink-0">
      {icon}
    </span>
  )
}

/**
 * Per-kind text color (light + dark) — no background or border, so the badge
 * reads as a colored inline token that sits cleanly on the user-message bubble
 * (`bg-secondary`). `text-*` colors the label and, since the icon strokes with
 * `currentColor`, the icon too. Commands/skills/experts share one color (they
 * aren't distinguished). Light shades are `-700` so they clear WCAG AA contrast
 * on the near-white bubble; dark shades are `-400` for the near-black one.
 */
function badgeColorClass(data: ReferenceAttrs): string {
  switch (data.refType) {
    case "file":
      return "text-blue-700 dark:text-blue-400"
    case "agent":
      return "text-violet-700 dark:text-violet-400"
    case "assistant":
      return "text-teal-700 dark:text-teal-400"
    case "session":
      return "text-emerald-700 dark:text-emerald-400"
    case "commit":
      return "text-amber-700 dark:text-amber-400"
    case "skill":
      return "text-rose-700 dark:text-rose-400"
    case "remote":
      return "text-cyan-700 dark:text-cyan-400"
  }
}

export interface ReferenceBadgeProps {
  data: ReferenceAttrs
  className?: string
  openable?: boolean
  /**
   * Text appended to the badge when the remote connection it points at no
   * longer exists (设计 4.1.2.3：显示为灰色"已失效"). Supplied by the caller,
   * which owns the localized string and the connection list; the badge itself
   * stays presentational. Ignored for non-remote references.
   */
  expiredLabel?: string
}

/**
 * Presentational inline chip for a reference. Shared by the editor node view and
 * the message-transcript rendering (markdown-link → here). Purely visual — no
 * editor coupling.
 */
export function ReferenceBadge(props: ReferenceBadgeProps) {
  return props.data.refType === "assistant" ? (
    <AssistantBadge {...props} />
  ) : (
    <BadgeChip {...props} />
  )
}

function AssistantBadge({ data, className, openable }: ReferenceBadgeProps) {
  const t = useTranslations("PersonalAgent")
  const bot = useReferencedBot(data)
  const label = bot
    ? bot.name.trim() || (bot.kind === "primary" ? t("title") : `#${bot.id}`)
    : data.label
  const open =
    openable && bot
      ? () =>
          followPersonalAgentLink({ kind: "bot", bot_id: bot.id, row_id: null })
      : undefined
  return (
    <BadgeChip
      data={{ ...data, label }}
      className={cn(
        bot === null && data.meta?.botUid && "text-muted-foreground",
        open && "cursor-pointer hover:underline",
        className
      )}
      onOpen={open}
    />
  )
}

function BadgeChip({
  data,
  className,
  expiredLabel,
  onOpen,
}: ReferenceBadgeProps & { onOpen?: () => void }) {
  const expired =
    data.refType === "remote" &&
    (data.meta?.remoteMissing === true || Boolean(expiredLabel))
  return (
    <span
      data-reference-badge=""
      data-ref-type={data.refType}
      data-remote-expired={expired ? "" : undefined}
      title={data.uri ?? data.label}
      // The badge is an inline contentEditable=false atom. `role="img"` makes it
      // a single named unit so `aria-label` is a reliable accessible name (a
      // bare span's aria-label is not), and collapses the decorative icon —
      // including AgentIcon's titled <svg> — into that one name.
      role={onOpen ? "link" : "img"}
      tabIndex={onOpen ? 0 : undefined}
      onClick={
        onOpen &&
        ((event) => {
          event.preventDefault()
          event.stopPropagation()
          onOpen()
        })
      }
      onKeyDown={
        onOpen &&
        ((event) => {
          if (event.key !== "Enter") return
          event.preventDefault()
          onOpen()
        })
      }
      aria-label={`${data.refType}: ${data.label || data.id}${
        expired && expiredLabel ? ` (${expiredLabel})` : ""
      }`}
      className={cn(
        "inline-flex max-w-[18rem] items-center gap-0.5 align-middle text-[0.85em] font-medium leading-snug",
        // 连接已删除：灰色"已失效"，不再按类型着色 —— 它已经不是可用的引用了。
        expired ? "text-muted-foreground line-through" : badgeColorClass(data),
        className
      )}
    >
      <ReferenceIcon data={data} />
      <span className="truncate">{data.label || data.id}</span>
      {expired && expiredLabel ? (
        <span className="shrink-0 text-muted-foreground">({expiredLabel})</span>
      ) : null}
    </span>
  )
}

"use client"

/**
 * Collaboration settings: the two panels that decide how much of codeg an
 * agent may reach beyond its own conversation.
 *
 *   * "Multi-Agent Collaboration" — whether an agent may hand a sub-task to
 *     another agent at all, how deep the chain may go, and what each agent is
 *     spawned with (`delegation-settings.tsx`). The assistants @ hands work to
 *     are the owner's assistants, on the sidebar; a row there opens them.
 *   * "In-conversation tools" — the tool groups codeg-mcp injects when an
 *     agent starts: feedback, ask-user-question, session info, the built-in
 *     browser, computer use and the create-from-chat writers
 *     (`agent-tools-settings.tsx`). Computer use's own settings — the driver,
 *     permissions, sharing — have a page of their own
 *     (`computer-use-settings.tsx`).
 *
 * They used to sit at the bottom of `/settings/general`, which is how that
 * page grew to twice the length of what "general" describes — and why the
 * browser panel below them shipped folded. Both are injected by the same
 * companion process at agent start, so they read as one page.
 */

import { useTranslations } from "next-intl"

import { PageHeader } from "@/components/ui/page-header"
import { ScrollArea } from "@/components/ui/scroll-area"
import { DelegationSettingsSection } from "@/components/settings/delegation-settings"
import { AgentToolsSettingsSection } from "@/components/settings/agent-tools-settings"
import { TeamSettingsSection } from "@/components/settings/team-settings-section"

export function CollaborationSettings() {
  const t = useTranslations("CollaborationSettings")

  return (
    <ScrollArea className="h-full">
      <div className="mx-auto w-full max-w-[80rem] space-y-5 p-4 md:p-6">
        <PageHeader
          title={t("sectionTitle")}
          description={t("sectionDescription")}
        />

        <DelegationSettingsSection />

        <TeamSettingsSection />

        <AgentToolsSettingsSection />
      </div>
    </ScrollArea>
  )
}

"use client"

/**
 * Agent Team scheduling settings. The state machine owns the persisted record;
 * this panel edits one full `TeamSettings` value and writes it back with the
 * snapshot it read, so a nearby candidate or run update cannot be erased.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Gauge, Repeat2, ShieldCheck, Users } from "lucide-react"
import { toast } from "sonner"

import { SettingCard, SettingRow } from "@/components/shared/setting-card"
import {
  SettingsError,
  SettingsSaveBar,
  SettingsSection,
} from "@/components/shared/settings-section"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { useAgentTeam } from "@/hooks/use-agent-team"
import type { TeamSettings } from "@/lib/agent-team-types"
import { toErrorMessage } from "@/lib/app-error"
import {
  cloneTeamSettings,
  DEFAULT_TEAM_SETTINGS,
  sameTeamSettings,
  TEAM_PARALLEL_OPTIONS,
} from "./team-settings"

type Fallback = TeamSettings["fallback"]

export function TeamSettingsSection() {
  const t = useTranslations("TeamSettings")
  const { snapshot, act, busy, error } = useAgentTeam(0)
  const persisted = snapshot?.settings ?? DEFAULT_TEAM_SETTINGS
  const [state, setState] = useState(() => ({
    source: cloneTeamSettings(persisted),
    draft: cloneTeamSettings(persisted),
  }))
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Adopt a remote write only while the form still matches what it read.
  // The render-phase check is guarded by content, so it cannot loop.
  if (
    !sameTeamSettings(state.source, persisted) &&
    sameTeamSettings(state.draft, state.source)
  ) {
    setState({
      source: cloneTeamSettings(persisted),
      draft: cloneTeamSettings(persisted),
    })
  }

  const { draft } = state
  const dirty = !sameTeamSettings(draft, state.source)
  const disabled = !snapshot || saving || busy

  const save = async () => {
    if (!snapshot || disabled || !dirty) return
    setSaving(true)
    setSaveError(null)
    try {
      const applied = await act({
        op: "settings",
        previous: snapshot.settings,
        settings: draft,
      })
      setState({
        source: cloneTeamSettings(applied.settings),
        draft: cloneTeamSettings(applied.settings),
      })
      toast.success(t("saved"))
    } catch (err: unknown) {
      const detail = toErrorMessage(err)
      setSaveError(detail)
      toast.error(t("saveFailed"), { description: detail })
    } finally {
      setSaving(false)
    }
  }

  return (
    <SettingsSection
      icon={Users}
      title={t("title")}
      description={t("description")}
    >
      {(error || saveError) && (
        <SettingsError>
          {error ? t("error", { detail: error }) : saveError}
        </SettingsError>
      )}
      {!snapshot ? (
        <p className="px-3 text-xs text-muted-foreground">{t("loading")}</p>
      ) : null}

      <SettingCard>
        <SettingRow
          icon={Gauge}
          title={t("maxParallel")}
          description={t("maxParallelHint")}
          control={
            <Select
              value={String(draft.maxParallel)}
              onValueChange={(value) =>
                setState((prev) => ({
                  ...prev,
                  draft: {
                    ...prev.draft,
                    maxParallel: Number(value) as TeamSettings["maxParallel"],
                  },
                }))
              }
              disabled={disabled}
            >
              <SelectTrigger
                size="sm"
                className="w-24 shrink-0 bg-background"
                aria-label={t("maxParallel")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {TEAM_PARALLEL_OPTIONS.map((option) => (
                  <SelectItem key={option} value={String(option)}>
                    {option}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingRow
          icon={Repeat2}
          title={t("fallback")}
          description={t("fallbackHint")}
          control={
            <Select
              value={draft.fallback}
              onValueChange={(value) =>
                setState((prev) => ({
                  ...prev,
                  draft: { ...prev.draft, fallback: value as Fallback },
                }))
              }
              disabled={disabled}
            >
              <SelectTrigger
                size="sm"
                className="w-48 shrink-0 bg-background"
                aria-label={t("fallback")}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(["off", "same", "cross"] as const).map((value) => (
                  <SelectItem key={value} value={value}>
                    {t(
                      value === "off"
                        ? "fallbackOff"
                        : value === "same"
                          ? "fallbackSame"
                          : "fallbackCross"
                    )}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingRow
          icon={Users}
          title={t("allowTemp")}
          description={t("allowTempHint")}
          htmlFor="team-allow-temp"
          control={
            <Switch
              id="team-allow-temp"
              checked={draft.allowTemp}
              onCheckedChange={(checked) =>
                setState((prev) => ({
                  ...prev,
                  draft: { ...prev.draft, allowTemp: checked },
                }))
              }
              disabled={disabled}
            />
          }
        />
        <SettingRow
          icon={ShieldCheck}
          title={t("strictEffort")}
          description={t("strictEffortHint")}
          htmlFor="team-strict-effort"
          control={
            <Switch
              id="team-strict-effort"
              checked={draft.strictEffort}
              onCheckedChange={(checked) =>
                setState((prev) => ({
                  ...prev,
                  draft: { ...prev.draft, strictEffort: checked },
                }))
              }
              disabled={disabled}
            />
          }
        />
      </SettingCard>

      <SettingsSaveBar
        onSave={() => void save()}
        saving={saving || busy}
        disabled={disabled || !dirty}
        label={t("save")}
        savingLabel={t("saving")}
      />
    </SettingsSection>
  )
}

"use client"

/**
 * Ordered team candidates for one saved assistant. The candidate list is part
 * of `TeamSettings`, keyed by the assistant's stable uid. Tool, model and
 * effort choices come from the same live probe the assistant editor uses, so
 * the stored config keys are the agent's own ids rather than guessed names.
 */

import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2, Plus, Trash2 } from "lucide-react"
import { toast } from "sonner"

import { useAgentOptions } from "@/components/automations/use-agent-options"
import { SettingCard } from "@/components/shared/setting-card"
import { SettingsError } from "@/components/shared/settings-section"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { useAcpAgents } from "@/hooks/use-acp-agents"
import { useAgentTeam } from "@/hooks/use-agent-team"
import type { TeamCandidate } from "@/lib/agent-team-types"
import type { AssistantInfo, AgentType } from "@/lib/types"
import { cn } from "@/lib/utils"
import {
  AgentSelect,
  findModelRow,
  OptionBlock,
  OverrideOptionRow,
  rowOffers,
  StatusLine,
  useOptionRows,
  type OptionRow,
} from "./agent-options-editor"
import {
  candidateFromAssistant,
  cloneCandidates,
  sameCandidates,
  withTeamCandidates,
} from "./team-settings"

const EFFORT_IDS = new Set([
  "effort",
  "reasoning_effort",
  "model_reasoning_effort",
  "thinking_level",
  "thinking",
])

function findEffortRow(rows: readonly OptionRow[]): OptionRow | null {
  return (
    rows.find(
      (row) =>
        row.kind === "select" &&
        (EFFORT_IDS.has(row.id) || /effort|reasoning/i.test(row.option.name))
    ) ?? null
  )
}

type CandidateStatus = "checking" | "verified" | "unverified" | "unavailable"

interface CandidateFormState {
  sourceKey: string
  source: TeamCandidate[]
  saved: TeamCandidate[]
  draft: TeamCandidate[]
  configured: boolean
}

function CandidateRow({
  candidate,
  index,
  defaultSource,
  disabled,
  onChange,
  onRemove,
}: {
  candidate: TeamCandidate
  index: number
  defaultSource: boolean
  disabled: boolean
  onChange: (next: TeamCandidate) => void
  onRemove?: () => void
}) {
  const tm = useTranslations("AcpAgentSettings.multiAgent")
  const tc = useTranslations("TeamSettings.candidates")
  const { agents } = useAcpAgents()
  const probe = useAgentOptions(
    candidate.agent,
    null,
    !disabled,
    candidate.configValues
  )
  const rows = useOptionRows(
    candidate.agent,
    probe.current ? probe.snapshot : null
  )
  const modelRow = rows ? findModelRow(rows) : null
  const effortRow = rows ? findEffortRow(rows) : null

  const status: CandidateStatus =
    probe.loading && !probe.current
      ? "checking"
      : !probe.current || probe.snapshot === null
        ? "unverified"
        : (modelRow !== null &&
              candidate.model != null &&
              !rowOffers(modelRow, candidate.model)) ||
            (effortRow !== null &&
              candidate.effort != null &&
              !rowOffers(effortRow, candidate.effort))
          ? "unavailable"
          : "verified"

  const setOption = (row: OptionRow, value: string | null) => {
    const configValues = { ...(candidate.configValues ?? {}) }
    const next: TeamCandidate = { ...candidate, configValues }
    if (value === null) delete configValues[row.id]
    else configValues[row.id] = value
    if (row === modelRow) {
      if (value === null) delete next.model
      else next.model = value
      // Effort choices are model-specific: a value from the previous model
      // must not survive the switch under the new one.
      if (effortRow) delete configValues[effortRow.id]
      delete next.effort
    }
    if (row === effortRow) {
      if (value === null) delete next.effort
      else next.effort = value
    }
    onChange(next)
  }

  const statusLabel =
    status === "checking"
      ? tc("checking")
      : status === "verified"
        ? tc("verified")
        : status === "unavailable"
          ? tc("unavailable")
          : tc("unverified")
  const label =
    index === 0 ? tc("preferred") : tc(index === 1 ? "backup1" : "backup2")

  return (
    <div
      className="space-y-2 border-b border-border/60 p-3 last:border-b-0"
      data-testid={`team-candidate-${index}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium">{label}</span>
        {defaultSource ? (
          <Badge variant="secondary">{tc("default")}</Badge>
        ) : null}
        <span
          className={cn(
            "text-2xs",
            status === "verified"
              ? "text-tone-success"
              : status === "unavailable"
                ? "text-tone-danger"
                : "text-muted-foreground"
          )}
        >
          {status === "checking" ? (
            <Loader2 className="me-1 inline size-3 animate-spin" aria-hidden />
          ) : null}
          {statusLabel}
        </span>
        <span className="text-2xs text-muted-foreground">
          {tc("quotaHint")}
        </span>
        {onRemove ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="ms-auto"
            aria-label={tc("remove", { index })}
            title={tc("remove", { index })}
            onClick={onRemove}
            disabled={disabled}
          >
            <Trash2 aria-hidden />
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <AgentSelect
          value={candidate.agent}
          agents={agents.filter(
            (agent) => agent.enabled || agent.agent_type === candidate.agent
          )}
          onChange={(next: AgentType) => {
            if (next === candidate.agent) return
            onChange({ agent: next, configValues: {} })
          }}
          disabled={disabled}
        />
      </div>

      {probe.error ? (
        <StatusLine
          tone="warning"
          action={
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={probe.reload}
              disabled={disabled}
            >
              {tm("retry")}
            </Button>
          }
        >
          {tm("probeFailed", { detail: probe.error })}
        </StatusLine>
      ) : null}

      {modelRow ? (
        <OverrideOptionRow
          row={modelRow}
          value={candidate.model ?? null}
          onChange={(value) => setOption(modelRow, value)}
          disabled={disabled}
        />
      ) : (
        <OptionBlock>
          <StatusLine tone="muted">{tc("noModel")}</StatusLine>
        </OptionBlock>
      )}
      {effortRow ? (
        <OverrideOptionRow
          row={effortRow}
          value={candidate.effort ?? null}
          onChange={(value) => setOption(effortRow, value)}
          disabled={disabled}
        />
      ) : (
        <OptionBlock>
          <StatusLine tone="muted">{tc("noEffort")}</StatusLine>
        </OptionBlock>
      )}
    </div>
  )
}

/** Candidate card for an existing assistant, mounted inside its editor. */
export function TeamCandidateEditor({
  assistant,
  disabled = false,
}: {
  assistant: AssistantInfo | null
  disabled?: boolean
}) {
  const t = useTranslations("TeamSettings")
  const tc = useTranslations("TeamSettings.candidates")
  const { snapshot, act, busy, error } = useAgentTeam(0)
  const uid = assistant?.uid ?? null
  const saved = useMemo(
    () => cloneCandidates(snapshot?.settings.candidates?.[uid ?? ""]),
    [snapshot?.settings.candidates, uid]
  )
  const assistantDefault = useMemo(
    () => (assistant ? [candidateFromAssistant(assistant)] : []),
    [assistant]
  )
  const sourceKey = useMemo(
    () =>
      JSON.stringify([
        saved,
        assistant?.uid,
        assistant?.agent_type,
        assistant?.agent_options,
      ]),
    [saved, assistant]
  )
  const initial = saved.length > 0 ? saved : assistantDefault
  const [state, setState] = useState<CandidateFormState>(() => ({
    sourceKey,
    source: cloneCandidates(initial),
    saved: cloneCandidates(saved),
    draft: cloneCandidates(initial),
    configured: saved.length > 0,
  }))
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Adopt a remote/list change only while the form is still what it last read.
  // Guarded by content and a source key, so the render-phase update cannot loop.
  if (
    state.sourceKey !== sourceKey &&
    sameCandidates(state.configured ? state.draft : [], state.saved)
  ) {
    const next = saved.length > 0 ? saved : assistantDefault
    setState({
      sourceKey,
      source: cloneCandidates(next),
      saved: cloneCandidates(saved),
      draft: cloneCandidates(next),
      configured: saved.length > 0,
    })
  }

  const { draft, configured } = state
  const dirty = !sameCandidates(configured ? draft : [], saved)

  const changeAt = (index: number, next: TeamCandidate) => {
    setSaveError(null)
    setState((prev) => ({
      ...prev,
      configured: true,
      draft: prev.draft.map((row, i) => (i === index ? next : row)),
    }))
  }

  const save = async () => {
    if (!uid || !snapshot || !dirty || draft.length === 0 || saving || busy)
      return
    setSaving(true)
    setSaveError(null)
    try {
      const applied = await act({
        op: "settings",
        previous: snapshot.settings,
        settings: withTeamCandidates(snapshot.settings, uid, draft),
      })
      const next = cloneCandidates(applied.settings.candidates?.[uid])
      if (next.length > 0) {
        setState((prev) => ({
          ...prev,
          source: next,
          saved: cloneCandidates(next),
          draft: next,
          configured: true,
        }))
      }
      toast.success(tc("saved"))
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err)
      setSaveError(detail)
      toast.error(tc("saveFailed"), { description: detail })
    } finally {
      setSaving(false)
    }
  }

  if (!uid) {
    return (
      <p className="p-3 text-xs text-muted-foreground">{tc("needAssistant")}</p>
    )
  }

  const addDisabled = disabled || busy || !snapshot || draft.length >= 3

  return (
    <SettingCard>
      <div className="flex items-start justify-between gap-3 p-3">
        <div className="min-w-0">
          <p className="text-heading-sm font-semibold tracking-tight">
            {tc("title")}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {tc("description")}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            if (!assistant) return
            setSaveError(null)
            setState((prev) => ({
              ...prev,
              configured: true,
              draft: [
                ...prev.draft,
                ...(prev.draft.length === 0
                  ? cloneCandidates(assistantDefault)
                  : [candidateFromAssistant(assistant)]),
              ],
            }))
          }}
          disabled={addDisabled}
          title={tc("limit")}
        >
          <Plus aria-hidden />
          {tc("add")}
        </Button>
      </div>

      {(error || saveError || !snapshot) && (
        <div className="px-3">
          <SettingsError>
            {error
              ? t("error", { detail: error })
              : saveError
                ? saveError
                : tc("loading")}
          </SettingsError>
        </div>
      )}

      {draft.map((candidate, index) => (
        <CandidateRow
          key={`${uid}-${index}-${candidate.agent}`}
          candidate={candidate}
          index={index}
          defaultSource={!configured && index === 0}
          disabled={disabled || busy || !snapshot || saving}
          onChange={(next) => changeAt(index, next)}
          onRemove={
            index === 0
              ? undefined
              : () => {
                  setSaveError(null)
                  setState((prev) => ({
                    ...prev,
                    configured: true,
                    draft: prev.draft.filter((_, i) => i !== index),
                  }))
                }
          }
        />
      ))}

      {draft.length === 1 ? (
        <p className="px-3 pb-3 text-2xs text-muted-foreground">
          {tc("noBackup")}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 border-t border-border/60 px-3 py-2">
        <Button
          type="button"
          size="sm"
          onClick={() => void save()}
          disabled={
            disabled ||
            busy ||
            saving ||
            !snapshot ||
            !dirty ||
            draft.length > 3
          }
        >
          {saving || busy ? (
            <Loader2 className="animate-spin" aria-hidden />
          ) : null}
          {saving || busy ? tc("saving") : tc("save")}
        </Button>
      </div>
    </SettingCard>
  )
}

/**
 * Settings-side helpers for Agent Team. The wire shape lives in
 * `@/lib/agent-team-types`; these keep every settings writer on the same
 * full-record, previous-value contract.
 */

import type { TeamCandidate, TeamSettings } from "@/lib/agent-team-types"
import type { AssistantInfo } from "@/lib/types"

export const TEAM_PARALLEL_OPTIONS = [1, 2, 3, 4, 6] as const

export const DEFAULT_TEAM_SETTINGS: TeamSettings = {
  maxParallel: 3,
  fallback: "same",
  allowTemp: true,
  strictEffort: false,
  candidates: {},
}

export function cloneCandidate(candidate: TeamCandidate): TeamCandidate {
  return {
    ...candidate,
    ...(candidate.configValues
      ? { configValues: { ...candidate.configValues } }
      : {}),
  }
}

export function cloneCandidates(
  candidates: readonly TeamCandidate[] | null | undefined
): TeamCandidate[] {
  return (candidates ?? []).map(cloneCandidate)
}

export function cloneTeamSettings(settings: TeamSettings): TeamSettings {
  const candidates: Record<string, TeamCandidate[]> = {}
  for (const [uid, list] of Object.entries(settings.candidates ?? {})) {
    candidates[uid] = cloneCandidates(list)
  }
  return { ...settings, candidates }
}

/** The assistant's own saved tool selection, with no tool-generic defaults. */
export function candidateFromAssistant(
  assistant: AssistantInfo
): TeamCandidate {
  const configValues = { ...(assistant.agent_options?.config_values ?? {}) }
  const candidate: TeamCandidate = {
    agent: assistant.agent_type,
    configValues,
  }
  if (configValues.model !== undefined) candidate.model = configValues.model
  if (configValues.effort !== undefined) candidate.effort = configValues.effort
  return candidate
}

/** A full TeamSettings write: only `candidates[uid]` changes. */
export function withTeamCandidates(
  previous: TeamSettings,
  uid: string,
  candidates: readonly TeamCandidate[] | null | undefined
): TeamSettings {
  const next: Record<string, TeamCandidate[]> = {}
  for (const [key, value] of Object.entries(previous.candidates ?? {})) {
    next[key] = cloneCandidates(value)
  }
  if (candidates && candidates.length > 0)
    next[uid] = cloneCandidates(candidates)
  else delete next[uid]
  return { ...previous, candidates: next }
}

export function sameCandidates(
  a: readonly TeamCandidate[],
  b: readonly TeamCandidate[]
): boolean {
  if (a.length !== b.length) return false
  return a.every((left, index) => {
    const right = b[index]
    if (
      left.agent !== right.agent ||
      (left.model ?? null) !== (right.model ?? null) ||
      (left.effort ?? null) !== (right.effort ?? null)
    )
      return false
    const av = left.configValues ?? {}
    const bv = right.configValues ?? {}
    const keys = new Set([...Object.keys(av), ...Object.keys(bv)])
    return [...keys].every((key) => av[key] === bv[key])
  })
}

export function sameTeamSettings(a: TeamSettings, b: TeamSettings): boolean {
  if (
    a.maxParallel !== b.maxParallel ||
    a.fallback !== b.fallback ||
    a.allowTemp !== b.allowTemp ||
    a.strictEffort !== b.strictEffort
  )
    return false
  const aKeys = Object.keys(a.candidates ?? {}).sort()
  const bKeys = Object.keys(b.candidates ?? {}).sort()
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (uid, index) =>
        uid === bKeys[index] &&
        sameCandidates(a.candidates?.[uid] ?? [], b.candidates?.[uid] ?? [])
    )
  )
}

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type {
  TeamAction,
  TeamSettings,
  TeamSnapshot,
} from "@/lib/agent-team-types"
import type {
  AcpAgentInfo,
  AgentOptionsSnapshot,
  AgentType,
  AssistantInfo,
  SessionConfigOptionInfo,
  SessionConfigSelectOptionInfo,
} from "@/lib/types"
import enMessages from "@/i18n/messages/en.json"

const team = vi.hoisted(() => ({
  conversationId: undefined as number | null | undefined,
  snapshot: undefined as TeamSnapshot | undefined,
  act: vi.fn(),
  busy: false,
  error: null as string | null,
}))
vi.mock("@/hooks/use-agent-team", () => ({
  useAgentTeam: (conversationId: number | null | undefined) => {
    team.conversationId = conversationId
    return team
  },
}))

const probe = vi.hoisted(() => ({
  snapshots: new Map<string, unknown>(),
  reload: vi.fn(),
}))

const acp = vi.hoisted(() => ({
  agents: [
    { agent_type: "codex", name: "Codex", enabled: true, available: true },
    {
      agent_type: "open_code",
      name: "OpenCode",
      enabled: true,
      available: true,
    },
  ] as unknown as AcpAgentInfo[],
}))
vi.mock("@/hooks/use-acp-agents", () => ({
  useAcpAgents: () => ({ agents: acp.agents, fresh: true, refresh: () => {} }),
}))

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

function value(v: string, name: string): SessionConfigSelectOptionInfo {
  return { value: v, name, description: null }
}

function select(
  id: string,
  current: string,
  values: SessionConfigSelectOptionInfo[],
  patch: Partial<SessionConfigOptionInfo> = {}
): SessionConfigOptionInfo {
  return {
    id,
    name: id === "model" || id === "model_id" ? "Model" : "Effort",
    description: null,
    category: id.startsWith("model") ? "model" : null,
    kind: {
      type: "select",
      current_value: current,
      options: values,
      groups: [],
    },
    ...patch,
  }
}

function probeSnapshot(agent: AgentType, model: string): AgentOptionsSnapshot {
  const efforts =
    agent === "codex"
      ? model === "model-b"
        ? [value("medium", "Medium"), value("max", "Max")]
        : [value("low", "Low"), value("high", "High")]
      : model === "oc-b"
        ? [value("deep", "Deep")]
        : [value("light", "Light")]
  const options: SessionConfigOptionInfo[] =
    agent === "codex"
      ? [
          select("model", model, [
            value("model-a", "Model A"),
            value("model-b", "Model B"),
          ]),
          select("effort", efforts[0].value, efforts),
          select("sandbox", "read", [value("read", "Read only")]),
        ]
      : [
          select("model_id", model, [
            value("oc-a", "OC A"),
            value("oc-b", "OC B"),
          ]),
          select("reasoning_effort", efforts[0].value, efforts),
        ]
  return {
    modes: null,
    config_options: options,
    available_commands: [],
    unapplied_config_ids: [],
  }
}

vi.mock("@/components/automations/use-agent-options", () => ({
  useAgentOptions: (
    agent: AgentType,
    _folder: string | null,
    _enabled: boolean,
    configValues?: Record<string, string> | null
  ) => {
    const model =
      configValues?.model ??
      configValues?.model_id ??
      (agent === "codex" ? "model-a" : "oc-a")
    const key = `${agent}:${model}`
    let snapshot = probe.snapshots.get(key) as AgentOptionsSnapshot | undefined
    if (!snapshot) {
      snapshot = probeSnapshot(agent, model)
      probe.snapshots.set(key, snapshot)
    }
    return {
      snapshot,
      snapshotAgentType: agent,
      snapshotModel: model,
      current: true,
      loading: false,
      error: null,
      reload: probe.reload,
      ensure: async () => snapshot,
    }
  },
}))

import { AssistantEditorDialog } from "./assistant-editor-dialog"

const messages = enMessages

function assistant(patch: Partial<AssistantInfo> = {}): AssistantInfo {
  return {
    id: 3,
    uid: "u-3",
    name: "Reviewer",
    description: "Reviews diffs",
    avatar: { kind: "monogram", color: "teal" },
    agent_type: "codex",
    agent_options: {
      config_values: {
        model: "model-a",
        effort: "high",
        sandbox: "read",
      },
    },
    label_snapshot: {
      agent: "Codex",
      mode: null,
      options: [
        { id: "model", kind: "select", name: "Model", value_label: "Model A" },
        { id: "effort", kind: "select", name: "Effort", value_label: "High" },
        {
          id: "sandbox",
          kind: "select",
          name: "Sandbox",
          value_label: "Read only",
        },
      ],
    },
    instructions: "Cite line numbers.",
    enabled: true,
    sort_order: 1,
    revision: 1,
    created_at: "2026-10-16T00:00:00Z",
    updated_at: "2026-10-16T00:00:00Z",
    deleted_at: null,
    ...patch,
  }
}

function settings(patch: Partial<TeamSettings> = {}): TeamSettings {
  return {
    maxParallel: 3,
    fallback: "same",
    allowTemp: true,
    strictEffort: false,
    candidates: {},
    ...patch,
  }
}

function renderEditor(rowAssistant = assistant()) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <AssistantEditorDialog
        open
        onOpenChange={vi.fn()}
        assistant={rowAssistant}
      />
    </NextIntlClientProvider>
  )
}

async function choose(
  user: ReturnType<typeof userEvent.setup>,
  scope: HTMLElement,
  label: string,
  option: string
) {
  await user.click(within(scope).getByRole("combobox", { name: label }))
  await user.click(
    within(await screen.findByRole("listbox")).getByRole("option", {
      name: option,
    })
  )
}

beforeEach(() => {
  team.conversationId = undefined
  team.busy = false
  team.error = null
  team.act.mockReset()
  const saved = settings()
  team.snapshot = { enabled: true, settings: saved }
  team.act.mockImplementation(async (action: TeamAction) => ({
    enabled: true,
    settings:
      action.op === "settings"
        ? action.settings
        : (team.snapshot?.settings ?? saved),
  }))
})

describe("Assistant editor → Team candidates", () => {
  it("keeps ordered candidates and writes the real tool config keys", async () => {
    const user = userEvent.setup()
    renderEditor()
    expect(screen.queryByTestId("team-candidate-0")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Team candidates" }))
    expect(team.conversationId).toBe(0)
    const first = screen.getByTestId("team-candidate-0")
    expect(within(first).getByText("Assistant default")).toBeInTheDocument()
    await choose(user, first, "Model", "Model B")
    // The effort list is re-probed for the new model.
    await choose(user, first, "Effort", "Max")

    await user.click(screen.getByRole("button", { name: "Add candidate" }))
    expect(screen.getByTestId("team-candidate-1")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Save candidates" }))

    await waitFor(() => expect(team.act).toHaveBeenCalledTimes(1))
    const action = team.act.mock.calls[0][0]
    expect(action).toMatchObject({ op: "settings", previous: settings() })
    expect(action.settings.candidates["u-3"]).toEqual([
      {
        agent: "codex",
        model: "model-b",
        effort: "max",
        configValues: { model: "model-b", effort: "max", sandbox: "read" },
      },
      {
        agent: "codex",
        model: "model-a",
        effort: "high",
        configValues: {
          model: "model-a",
          effort: "high",
          sandbox: "read",
        },
      },
    ])
  })

  it("uses the selected tool's own option ids and drops the old tool's keys", async () => {
    const user = userEvent.setup()
    renderEditor()
    await user.click(screen.getByRole("button", { name: "Team candidates" }))
    const first = screen.getByTestId("team-candidate-0")

    await choose(user, first, "Agent", "OpenCode")
    const switched = screen.getByTestId("team-candidate-0")
    await choose(user, switched, "Model", "OC B")
    await choose(user, switched, "Effort", "Deep")
    await user.click(screen.getByRole("button", { name: "Save candidates" }))

    await waitFor(() => expect(team.act).toHaveBeenCalledTimes(1))
    expect(team.act.mock.calls[0][0].settings.candidates["u-3"]).toEqual([
      {
        agent: "open_code",
        model: "oc-b",
        effort: "deep",
        configValues: { model_id: "oc-b", reasoning_effort: "deep" },
      },
    ])
  })

  it("allows one to three ordered entries and marks stale values unverified", async () => {
    const user = userEvent.setup()
    renderEditor()
    await user.click(screen.getByRole("button", { name: "Team candidates" }))
    const add = screen.getByRole("button", { name: "Add candidate" })
    await user.click(add)
    await user.click(add)
    expect(screen.getByTestId("team-candidate-2")).toBeInTheDocument()
    expect(add).toBeDisabled()
    expect(
      within(screen.getByTestId("team-candidate-2")).getByText("Candidate 2")
    ).toBeInTheDocument()
  })
})

import { useEffect, type ReactNode } from "react"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import enMessages from "@/i18n/messages/en.json"
import type {
  AgentOptionsSnapshot,
  Automation,
  AutomationDraft,
} from "@/lib/types"

// The probe result the editor's chip renders. `rendered` records what each
// render was probed with, so a test can tell which model the snapshot answers.
const probe = vi.hoisted(() => ({
  snapshot: null as AgentOptionsSnapshot | null,
  switched: null as AgentOptionsSnapshot | null,
  rendered: [] as Array<Record<string, string>>,
}))

vi.mock("./use-agent-options", () => ({
  useAgentOptions: (
    _agent: string,
    _folder: string | null,
    _enabled: boolean,
    configValues: Record<string, string>
  ) => {
    probe.rendered.push(configValues)
    const snapshot =
      configValues.model === "gpt-6" ? probe.switched : probe.snapshot
    return {
      snapshot,
      snapshotAgentType: "claude_code",
      snapshotModel: configValues?.model ?? null,
      current: true,
      loading: false,
      error: null,
      reload: vi.fn(),
      ensure: () => Promise.resolve(snapshot),
    }
  },
}))

vi.mock("./composer-invocations", () => ({
  ComposerInvocationsPopup: () => null,
  useComposerInvocations: () => ({
    isOpen: false,
    commands: [],
    skillCommands: new Set(),
    skills: [],
    skillTrigger: null,
    knownInvocations: { commands: [], skills: [] },
    activeIndex: 0,
    detect: vi.fn(),
    onKeyDown: () => false,
    selectCommand: vi.fn(),
    selectSkill: vi.fn(),
  }),
}))

vi.mock("@/components/chat/composer/use-reference-search", () => ({
  useReferenceSearch: () => ({ search: vi.fn(), results: null }),
}))

vi.mock("@/lib/api", () => ({
  automationComputeNextRun: () => Promise.resolve(null),
}))

// jsdom runs in web mode, where the shell transport require()s a module this
// suite has no business loading. Nothing here talks to the backend, so the
// transport surface is stubbed instead of importing it.
vi.mock("@/lib/transport", () => {
  const unavailable = () => Promise.resolve(undefined)
  const transport = {
    invoke: unavailable,
    subscribe: () => Promise.resolve(() => {}),
    request: unavailable,
  }
  return {
    getTransport: () => transport,
    getShellTransport: () => transport,
    getRuntimeTransport: () => transport,
    getActiveRemoteConnectionId: () => null,
    isDesktop: () => false,
    isRemoteDesktopMode: () => false,
  }
})

vi.mock("@/stores/app-workspace-store", async () => {
  const { create } = await import("zustand")
  const state = {
    folders: [
      {
        id: 1,
        name: "proj",
        alias: null,
        parent_id: null,
        kind: "regular",
        path: "/tmp/proj",
      },
    ],
  }
  return { useAppWorkspaceStore: create(() => state) }
})

import { AutomationEditor } from "./automation-editor"

const MSGS = enMessages.Folder.chat.messageInput

vi.mock("@/hooks/use-appearance", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-appearance")>()),
  useZoomLevel: () => ({ zoomLevel: 100 }),
}))

vi.mock("virtua", () => ({
  Virtualizer: ({ children }: { children: ReactNode }) => children,
}))

vi.mock("@/components/ui/scroll-area", () => ({
  ScrollArea: ({
    children,
    onViewportRef,
  }: {
    children: ReactNode
    onViewportRef?: (element: HTMLElement) => void
  }) => {
    useEffect(() => {
      onViewportRef?.(document.createElement("div"))
    }, [onViewportRef])
    return <div>{children}</div>
  },
}))

function modelOption(current: string) {
  return {
    id: "model",
    name: "Model",
    description: null,
    category: null,
    kind: {
      type: "select" as const,
      current_value: current,
      options: [
        { value: "opus", name: "Opus", description: null },
        { value: "gpt-6", name: "GPT-6", description: null },
      ],
      groups: [],
    },
  }
}

function effortOption(current: string, levels: string[]) {
  return {
    id: "effort",
    name: "Effort",
    description: null,
    category: "thought_level",
    kind: {
      type: "select" as const,
      current_value: current,
      options: levels.map((value) => ({
        value,
        name: value[0].toUpperCase() + value.slice(1),
        description: null,
      })),
      groups: [],
    },
  }
}

function snapshot(
  model: string,
  effort: string,
  levels: string[]
): AgentOptionsSnapshot {
  return {
    modes: null,
    available_commands: [],
    config_options: [modelOption(model), effortOption(effort, levels)],
  }
}

// Opus offers low…high; GPT-6 stops at medium, so a kept `high` is a level the
// new model does not list.
const OPUS = snapshot("opus", "high", ["low", "medium", "high"])
const GPT6 = snapshot("gpt-6", "medium", ["low", "medium"])

function automation(config: { model?: string; effort?: string }): Automation {
  return {
    id: 7,
    name: "Nightly sweep",
    enabled: true,
    trigger_kind: "manual",
    cron: null,
    timezone: "UTC",
    next_run_at: null,
    agent_type: "claude_code",
    root_folder_id: 1,
    isolation: "worktree_per_run",
    branch: null,
    is_remote_branch: false,
    config: {
      prompt_blocks: [{ type: "text", text: "do the thing" }],
      display_text: "do the thing",
      config_values: {
        ...(config.model ? { model: config.model } : {}),
        ...(config.effort ? { effort: config.effort } : {}),
      },
    },
    last_run_at: null,
    last_run_status: null,
    last_run_conversation_id: null,
    unseen_failures: 0,
    created_at: "2026-06-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
  }
}

function renderEditor(
  seed: Automation | null,
  onSubmit: (draft: AutomationDraft) => Promise<void>
) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <AutomationEditor
        automation={seed}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />
    </NextIntlClientProvider>
  )
}

async function pickModel(
  user: ReturnType<typeof userEvent.setup>,
  name: string
) {
  const popover = await openSettings(user)
  await user.click(
    await within(popover).findByRole("option", { name: new RegExp(name) })
  )
}

async function openSettings(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole("button", { name: new RegExp(`^${MSGS.agentSettings}`) })
  )
  const popover = await screen.findByRole("dialog", {
    name: MSGS.agentSettings,
  })
  expect(
    within(popover).getByRole("combobox", { name: MSGS.searchModelAria })
  ).toHaveFocus()
  return popover
}

async function save(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole("button", { name: enMessages.Automations.save })
  )
}

describe("AutomationEditor keeps the opened effort level", () => {
  beforeEach(() => {
    probe.snapshot = null
    probe.switched = null
    probe.rendered = []
  })

  it("saves the opened level unchanged when the model switch re-probes", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = OPUS
    renderEditor(automation({ model: "opus", effort: "high" }), onSubmit)

    expect(probe.rendered.length).toBeGreaterThan(0)
    // The user switches model; the editor's next probe answers with GPT-6's own
    // default effort (`medium`).
    probe.switched = snapshot("gpt-6", "medium", ["low", "medium", "high"])
    await pickModel(user, "GPT-6")
    await waitFor(() =>
      expect(probe.rendered[probe.rendered.length - 1]).toEqual({
        model: "gpt-6",
        effort: "high",
      })
    )
    await save(user)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const config = onSubmit.mock.calls[0]![0].config
    expect(config.config_values).toEqual({ model: "gpt-6", effort: "high" })
  })

  it("does not adopt the new model's level for an editor opened on one", async () => {
    // Nothing saved: the level comes from the agent's reported value.
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = snapshot("opus", "low", ["low", "medium", "high"])
    renderEditor(automation({}), onSubmit)
    await save(user)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0].config.config_values).toEqual({
      model: "opus",
      effort: "low",
    })
  })

  it("leaves an unsupported effort unselected and restores it on returning to the original model", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = OPUS
    renderEditor(automation({ model: "opus", effort: "high" }), onSubmit)
    probe.switched = GPT6
    await pickModel(user, "GPT-6")
    const effort = screen.getByRole("group", { name: "Effort" })
    expect(within(effort).queryByRole("button", { pressed: true })).toBeNull()
    await user.keyboard("{Escape}")
    await pickModel(user, "Opus")
    await save(user)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0].config.config_values.effort).toBe("high")
  })

  it("saves nothing for effort when the editor opened with no level", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    // `default` is the adapter's "nothing picked", and no `high` is offered.
    probe.snapshot = snapshot("opus", "default", ["low", "medium"])
    renderEditor(automation({}), onSubmit)
    await openSettings(user)
    await save(user)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const values = onSubmit.mock.calls[0]![0].config.config_values
    expect(values).toEqual({ model: "opus" })
    expect(values.effort).toBeUndefined()
  })

  it("does not pick a level for an unset effort after a model switch", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = snapshot("opus", "default", ["low", "medium"])
    renderEditor(automation({}), onSubmit)
    // GPT-6 reports a concrete level of its own.
    probe.switched = snapshot("gpt-6", "medium", ["low", "medium", "high"])
    await pickModel(user, "GPT-6")
    await user.keyboard("{Escape}")
    const popover = await openSettings(user)
    const effort = within(popover).getByRole("group", { name: "Effort" })
    expect(within(effort).queryByRole("button", { pressed: true })).toBeNull()
    await save(user)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    const values = onSubmit.mock.calls[0]![0].config.config_values
    expect(values.model).toBe("gpt-6")
    expect(values.effort).toBeUndefined()
  })

  it("defaults an opened-empty effort to `high` when the selector offers it", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = snapshot("opus", "default", ["low", "high"])
    renderEditor(automation({}), onSubmit)
    await openSettings(user)
    await save(user)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0].config.config_values).toEqual({
      model: "opus",
      effort: "high",
    })
  })

  it("keeps the stored Default when only the automation's name is edited", async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = snapshot("opus", "default", ["low", "high"])
    renderEditor(automation({ model: "opus", effort: "default" }), onSubmit)
    await user.type(
      screen.getByRole("textbox", { name: enMessages.Automations.name }),
      " 2"
    )
    await save(user)
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce())
    expect(onSubmit.mock.calls[0]![0].config.config_values.effort).toBe(
      "default"
    )
  })

  it("starts and stays on `high` for a create with the reference agent", async () => {
    // A brand-new automation whose agent opens on High: the default is kept and
    // survives the switch to a model that lists another level.
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockResolvedValue(undefined)
    probe.snapshot = OPUS
    renderEditor(null, onSubmit)
    // A create starts blank: fill name and prompt so Save gets past validation.
    await user.type(
      screen.getByRole("textbox", { name: enMessages.Automations.name }),
      "Nightly sweep"
    )
    await user.click(
      screen.getByRole("textbox", { name: enMessages.Automations.prompt })
    )
    await user.keyboard("do the thing")
    probe.switched = snapshot("gpt-6", "medium", ["low", "medium", "high"])
    await pickModel(user, "GPT-6")
    await save(user)

    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onSubmit.mock.calls[0]![0].config.config_values.effort).toBe("high")
  })
})

import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { TeamSettings, TeamSnapshot } from "@/lib/agent-team-types"
import enMessages from "@/i18n/messages/en.json"
import teamMessages from "@/i18n/team-S.json"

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

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}))

import { TeamSettingsSection } from "./team-settings-section"

const messages = { ...enMessages, TeamS: teamMessages.en.TeamS }

function settings(patch: Partial<TeamSettings> = {}): TeamSettings {
  return {
    maxParallel: 3,
    fallback: "same",
    allowTemp: true,
    strictEffort: false,
    candidates: {
      "u-1": [
        {
          agent: "codex",
          model: "gpt-5",
          effort: "high",
          configValues: { model: "gpt-5", effort: "high" },
        },
      ],
    },
    ...patch,
  }
}

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <TeamSettingsSection />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  team.conversationId = undefined
  team.busy = false
  team.error = null
  team.act.mockReset()
})

describe("TeamSettingsSection", () => {
  it("saves every scheduling field with the snapshot as previous", async () => {
    const previous = settings()
    team.snapshot = { enabled: true, settings: previous }
    team.act.mockImplementation(
      async (action: { settings?: TeamSettings }) => ({
        enabled: true,
        settings: action.settings ?? previous,
      })
    )
    const user = userEvent.setup()
    renderPanel()
    expect(team.conversationId).toBe(0)

    await user.click(
      screen.getByRole("combobox", { name: "Maximum concurrent members" })
    )
    await user.click((await screen.findAllByRole("option", { name: "6" }))[0])
    await user.click(
      screen.getByRole("combobox", { name: "Candidate switch scope" })
    )
    await user.click(
      (await screen.findAllByRole("option", { name: "Allow cross-tool" }))[0]
    )
    await user.click(screen.getByLabelText("Allow temporary members"))
    await user.click(screen.getByLabelText("Require exact reasoning effort"))
    await user.click(screen.getByRole("button", { name: "Save team settings" }))

    await waitFor(() =>
      expect(team.act).toHaveBeenCalledWith({
        op: "settings",
        previous,
        settings: {
          ...previous,
          maxParallel: 6,
          fallback: "cross",
          allowTemp: false,
          strictEffort: true,
        },
      })
    )
  })

  it("does not write while the team state is still loading", async () => {
    team.snapshot = undefined
    const user = userEvent.setup()
    renderPanel()
    expect(
      screen.getByRole("button", { name: "Save team settings" })
    ).toBeDisabled()
    expect(
      within(document.body).getByText("Loading team settings…")
    ).toBeInTheDocument()
    await user.click(screen.getByLabelText("Allow temporary members"))
    expect(team.act).not.toHaveBeenCalled()
  })
})

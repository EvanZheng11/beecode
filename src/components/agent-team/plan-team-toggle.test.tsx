import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

import { TeamModeToggle } from "./plan-team-toggle"

afterEach(cleanup)

describe("TeamModeToggle", () => {
  it("distinguishes a draft from an existing conversation and explains why drafts are disabled", () => {
    const onEnabledChange = vi.fn()
    const { rerender } = render(
      <TeamModeToggle
        conversationId={null}
        enabled={false}
        onEnabledChange={onEnabledChange}
      />
    )
    const draft = screen.getByTestId("team-mode-toggle")
    expect(draft).toBeDisabled()
    expect(draft.dataset.teamConversation).toBe("new")
    expect(draft.getAttribute("aria-label")).toBe("toggleNew")
    expect(draft.getAttribute("title")).toBe("toggleHintNew")

    rerender(
      <TeamModeToggle
        conversationId={921}
        enabled={false}
        onEnabledChange={onEnabledChange}
      />
    )
    expect(draft).toBeEnabled()
    expect(draft.dataset.teamConversation).toBe("id-921")
    expect(draft.getAttribute("aria-label")).toBe("toggle")
    expect(draft.getAttribute("title")).toBe("toggleHintExisting")
  })

  it("reports the requested switch but only shows backend-confirmed state", () => {
    const onEnabledChange = vi.fn()
    const { rerender } = render(
      <TeamModeToggle
        conversationId={922}
        enabled={false}
        onEnabledChange={onEnabledChange}
      />
    )
    const toggle = screen.getByTestId("team-mode-toggle")
    fireEvent.click(toggle)

    expect(onEnabledChange).toHaveBeenCalledWith(true)
    expect(toggle.getAttribute("aria-pressed")).toBe("false")

    rerender(
      <TeamModeToggle
        conversationId={922}
        enabled
        busy
        onEnabledChange={onEnabledChange}
      />
    )
    expect(toggle.getAttribute("aria-pressed")).toBe("true")
    expect(toggle).toBeDisabled()
  })
})

import { describe, expect, it } from "vitest"
import { familyOfRenderName } from "@/lib/tool-call-normalization"

import {
  extractQuestionText,
  extractTimedOutQuestions,
} from "@/contexts/acp-connections-context"
describe("ask_user_question 超时恢复", () => {
  it("does not trigger the legacy free-text dialog", () => {
    expect(familyOfRenderName("ask_user_question")).toBe("question")
    const rawInput = JSON.stringify({
      questions: [
        {
          question: "Which approach?",
          header: "Approach",
          multiSelect: false,
          options: [
            { label: "A", description: "" },
            { label: "B", description: "" },
          ],
        },
      ],
    })
    expect(extractQuestionText(rawInput)).toBeNull()
    const timeout = "MCP error -32001: Request timed out"
    expect(extractQuestionText(rawInput, timeout)).toBeNull()
    expect(extractTimedOutQuestions(rawInput, timeout)).toMatchObject([
      {
        header: "Approach",
        multi_select: false,
        options: [
          { label: "A", description: "" },
          { label: "B", description: "" },
        ],
      },
    ])
    expect(extractTimedOutQuestions(rawInput, "answered")).toEqual([])
    expect(
      extractTimedOutQuestions(
        JSON.stringify({ arguments: JSON.parse(rawInput) }),
        timeout
      )
    ).toHaveLength(1)
  })

  it("still extracts a singular `question` string (legacy tools unaffected)", () => {
    expect(extractQuestionText(JSON.stringify({ question: "What now?" }))).toBe(
      "What now?"
    )
    expect(extractQuestionText(null)).toBeNull()
  })
})

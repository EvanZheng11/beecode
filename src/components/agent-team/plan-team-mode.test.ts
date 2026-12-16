import { describe, expect, it } from "vitest"
import {
  TEAM_COLLABORATION_INSTRUCTION,
  withTeamCollaborationInstruction,
} from "./plan-team-mode"

describe("Agent Team composer instruction", () => {
  it("names every required main-agent operation and forbids self-approval", () => {
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("agent_team")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain(
      "op=propose(plan:TeamPlan)"
    )
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("delegate_to_agent")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("op=status")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("op=inbox")
    expect(TEAM_COLLABORATION_INSTRUCTION).not.toContain("op=get")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("op=send")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain(
      "accept(taskId,runId,revision,attemptId,operationId)"
    )
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("只在原样重试时复用")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("重新读状态并审阅证据")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("dispute(taskId,a,b)")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain(
      "decide(disputeId,decision)"
    )
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("recall(messageId)")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain('access:"read"')
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain('access:"write"')
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("独占 worktree/分支")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("claude_code")
    expect(TEAM_COLLABORATION_INSTRUCTION).toContain("不能自批")
  })

  it("prepends the instruction to prompt blocks without changing displayed text", () => {
    const draft = {
      blocks: [{ type: "text" as const, text: "定位停更问题" }],
      displayText: "定位停更问题",
    }
    const next = withTeamCollaborationInstruction(draft)
    expect(next.displayText).toBe("定位停更问题")
    expect(next.blocks[0]).toEqual({
      type: "text",
      text: TEAM_COLLABORATION_INSTRUCTION,
    })
    expect(next.blocks[1]).toEqual(draft.blocks[0])
    expect(withTeamCollaborationInstruction(next).blocks).toHaveLength(2)
  })
})

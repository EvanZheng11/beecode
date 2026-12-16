import type { PromptDraft } from "@/lib/types"

/**
 * Internal instruction for the main agent only. Operation names and fields
 * follow `src-tauri/apps/codeg-mcp/src/tool_schema.json`.
 */
export const TEAM_COLLABORATION_INSTRUCTION = [
  "内部协作指令（不要复述给用户）：本会话已开启 Agent Team。",
  "只使用 agent_team 的 op：propose、status、inbox、send、recall、accept、dispute、decide；不要调用 delegate_to_agent。",
  "先用 agent_team op=propose(plan:TeamPlan) 提交方案，等待用户核准/拒绝/调整；核准前不得派发任务。",
  "TeamPlan.members[].candidates[].agent 必须是本地真实工具 slug（如 codex、claude_code、open_code）；bot 引用已有助手 UID 时 candidates 可为 []，临时成员至少一组候选。",
  '每项任务写明 id、memberId、title、prompt、dependsOn、access；access:"read" 仅调查固定基线，access:"write" 只允许 prompt 明确列出的路径/资源，写任务使用独占 worktree/分支或串行资源；依赖任务必须先验收，越界前请求用户授权。',
  "用 agent_team op=status 查询真实运行状态，用 agent_team op=inbox 读取收件箱；队友沟通用 agent_team op=send(to,body)，to 只能是成员 ID、lead、user 或 all；未投递消息可 recall(messageId)。",
  "主智能体验收时调用 accept(taskId,runId,revision,attemptId,operationId)。从审阅证据时的同一份 status 取 runId、revision 和该任务最新已完成执行的 attempts[].id；只在原样重试时复用 operationId。被拒为过期时重新读状态并审阅证据，不能直接换编号重发。",
  "互斥结论用 dispute(taskId,a,b) 记录双方主张及各自证据；裁决由用户调用 decide(disputeId,decision)，主智能体不能自批。decision 必须写明采纳依据；证据不足时交用户决定。",
].join("\n")

/** Keep `displayText` untouched: the instruction is for the agent, not a new
 *  user bubble in the transcript. */
export function withTeamCollaborationInstruction(
  draft: PromptDraft
): PromptDraft {
  if (
    draft.blocks.some(
      (block) =>
        block.type === "text" && block.text === TEAM_COLLABORATION_INSTRUCTION
    )
  ) {
    return draft
  }
  return {
    ...draft,
    blocks: [
      { type: "text", text: TEAM_COLLABORATION_INSTRUCTION },
      ...draft.blocks,
    ],
  }
}

import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const panelSource = readFileSync(
  resolve(
    process.cwd(),
    "src/components/conversations/conversation-detail-panel.tsx"
  ),
  "utf8"
)
const messageInputSource = readFileSync(
  resolve(process.cwd(), "src/components/chat/message-input.tsx"),
  "utf8"
)

describe("ConversationDetailPanel Agent Team integration", () => {
  it("mounts the viewer host on the conversation detail page with a numeric id", () => {
    expect(panelSource).toContain(
      'import { TeamViewerHost } from "@/components/agent-team/viewer"'
    )
    expect(panelSource).toContain(
      "<TeamViewerHost conversationId={dbConversationId} />"
    )
  })

  it("uses backend snapshot.enabled as the only team switch source", () => {
    expect(panelSource).toContain("useAgentTeam(dbConversationId)")
    expect(panelSource).toContain("teamSnapshot?.enabled === true")
    expect(panelSource).toContain('op: "enable", enabled')
    expect(panelSource).not.toContain("previousTeamModeRef")
    expect(panelSource).toContain("onAction={actTeam}")
    expect(panelSource).toContain(
      "{teamSnapshot?.enabled === true && dbConversationId != null && ("
    )
  })

  it("blocks the internal instruction until enable succeeds and is not busy", () => {
    expect(panelSource).toContain(
      "dbConversationId != null && teamSnapshot?.enabled === true && !teamBusy"
    )
    expect(panelSource).toContain("withTeamCollaborationInstruction(draft)")
    expect(panelSource.match(/onSend=\{handleTeamSend\}/g)).toHaveLength(2)
    // Queue/steer/edit paths keep the original send handler.
    expect(panelSource).toContain("handleSendRef.current = handleSend")
  })

  it("threads the backend-backed toggle through both composer instances", () => {
    expect(
      panelSource.match(/onTeamEnabledChange=\{handleTeamModeChange\}/g)
    ).toHaveLength(2)
    expect(
      panelSource.match(/teamEnabled=\{teamSnapshot\?\.enabled \?\? false\}/g)
    ).toHaveLength(2)
    expect(messageInputSource).toContain(
      'import { TeamModeToggle } from "@/components/agent-team/plan-team-toggle"'
    )
    expect(messageInputSource).toContain("enabled={teamEnabled}")
    expect(messageInputSource).toContain("busy={teamBusy}")
    expect(messageInputSource).toContain(
      "onEnabledChange={onTeamEnabledChange}"
    )
  })
})

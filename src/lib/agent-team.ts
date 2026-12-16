import { getTransport } from "@/lib/transport"
import type { TeamRequest, TeamSnapshot } from "@/lib/agent-team-types"

/** The single desktop/web request surface for Agent Team state changes. */
export async function teamRequest(request: TeamRequest): Promise<TeamSnapshot> {
  return getTransport().call<TeamSnapshot>("agent_team", { request })
}

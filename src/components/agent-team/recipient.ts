import type { TeamMember } from "@/lib/agent-team-types"

export function resolveRecipient(
  members: TeamMember[],
  selected: string,
  body: string
) {
  const targets = new Set<string>()
  for (const match of body.matchAll(/(?:^|\s)@([^\s@#，。；、,:：]+)/gu)) {
    const mention = match[1]
    const choices = members.filter(
      (m) => m.id === mention || m.name.toLowerCase() === mention.toLowerCase()
    )
    if (choices.length !== 1) return { error: "unknownMember" } as const
    targets.add(choices[0].id)
  }
  const [target] = targets
  if (targets.size > 1 || (target && selected !== "all" && target !== selected))
    return { error: "ambiguousRecipient" } as const
  return { to: target ?? selected } as const
}

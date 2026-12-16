export interface TeamCandidate {
  agent: string
  model?: string
  effort?: string
  configValues?: Record<string, string>
}

export interface TeamSettings {
  maxParallel: number
  fallback: "off" | "same" | "cross"
  allowTemp: boolean
  strictEffort: boolean
  // 以助手 uid 为键，首项即首选。没有配置时沿用助手本身。
  candidates: Record<string, TeamCandidate[]>
}

export interface TeamMember {
  id: string
  name: string
  bot?: string
  candidates: TeamCandidate[]
}

export interface TeamWork {
  id: string
  memberId: string
  title: string
  prompt: string
  dependsOn: string[]
  access: "read" | "write"
}

export interface TeamPlan {
  goal: string
  members: TeamMember[]
  tasks: TeamWork[]
}

export interface TeamAttempt {
  id: string
  taskId: string
  memberId: string
  candidate: number
  delegationId?: string
  childConversationId?: number
  status:
    | "starting"
    | "running"
    | "completed"
    | "failed"
    | "uncertain"
    | "canceled"
  result?: string
  workingDir?: string
  actual?: TeamCandidate
}

export interface TeamMessage {
  id: string
  from: string
  to: string
  body: string
  replyTo?: string
  disputeId?: string
  at: number
  receipts: Record<
    string,
    "queued" | "delivered" | "recalled" | "replied" | "failed"
  >
}

export interface TeamDispute {
  id: string
  taskId: string
  a: string
  b: string
  verification?: string
  decision?: string
}

export interface TeamRun {
  id: string
  revision: number
  status:
    | "pending"
    | "running"
    | "paused"
    | "pausing"
    | "canceled"
    | "completed"
  plan: TeamPlan
  settings: TeamSettings
  proposed?: TeamPlan
  tasks: Record<
    string,
    "waiting" | "running" | "review" | "accepted" | "blocked" | "held"
  >
  attempts: TeamAttempt[]
  messages: TeamMessage[]
  disputes: TeamDispute[]
  events: { seq: number; at: number; text: string; taskId?: string }[]
}

export interface TeamSnapshot {
  enabled: boolean
  run?: TeamRun
  settings: TeamSettings
}

// lead 主智能体，user 用户，all 广播；收件人按成员 id 解析。
export type TeamAction =
  | { op: "get" }
  | { op: "enable"; enabled: boolean }
  | { op: "settings"; settings: TeamSettings; previous: TeamSettings }
  | { op: "approve" | "reject" | "pause" | "resume" | "cancel" }
  | { op: "amend"; plan: TeamPlan }
  | { op: "accept" | "confirmStopped"; taskId: string; attemptId: string }
  | { op: "hold" | "release" | "retry"; taskId: string }
  | { op: "switch"; taskId: string; candidate: number; confirmCross?: boolean }
  | {
      op: "send"
      to: string
      body: string
      replyTo?: string
      disputeId?: string
    }
  | { op: "recall"; messageId: string }
  | { op: "verify"; disputeId: string; memberId: string }
  | { op: "decide"; disputeId: string; decision: string }

export type TeamRequest = TeamAction & {
  conversationId: number
  runId?: string
  revision?: number
  operationId?: string
}

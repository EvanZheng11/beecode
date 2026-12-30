// The live ACP connections context, split by area under `contexts/acp/`.

export type {
  PendingUserMessage,
  ClaudeApiRetryState,
  ConnectionState,
} from "@/contexts/acp/types"
export {
  STREAM_FLUSH_FRAME_MS,
  STREAM_FLUSH_MAX_MS,
  streamFlushDelayMs,
} from "@/contexts/acp/intake"
export {
  modeOptionsPointedAt,
  modesFollowingModeOption,
} from "@/contexts/acp/session-selectors"
export {
  useConnectionStore,
  StaticConnectionStoreProvider,
  useOptionalConnectionStore,
} from "@/contexts/acp/store-context"
export type {
  ConnectPendingInfo,
  ConnectErrorInfo,
  ConnectionStoreApi,
} from "@/contexts/acp/store-context"
export { useAcpActions } from "@/contexts/acp/actions-context"
export type { AcpActionsValue } from "@/contexts/acp/actions-context"
export { useAcpEvent } from "@/contexts/acp/event-subscribers"
export type { AcpEventDelivery } from "@/contexts/acp/event-subscribers"
export { AcpConnectionsProvider } from "@/contexts/acp/provider"

// BeeCode 自有：可视化提问超时回落与实时流刷新的辅助导出。
export {
  extractQuestionText,
  extractTimedOutQuestions,
  extractPermissionToolCallId,
  dropEchoedFailureText,
  getCachedSelectors,
  liveRerenderChars,
} from "@/contexts/acp-legacy-helpers"
export type {
  ToolCallMeta,
  ToolCallImage,
  ToolCallInfo,
  PendingPermission,
  PendingQuestion,
  LiveContentBlock,
  LiveMessage,
  CancelledTurnReports,
  LiveMessageSink,
} from "@/contexts/acp-legacy-helpers"

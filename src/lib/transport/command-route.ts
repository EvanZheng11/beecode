// 除了这里列出的 REST 路由，命令仍走原有 POST 协议。
const REST_ROUTES: Record<string, { path: string; method: string }> = {
  acp_antigravity_account_info: {
    path: "acp/antigravity/account-info",
    method: "GET",
  },
  get_resource_monitor_settings: {
    path: "resource-monitor/settings",
    method: "GET",
  },
  set_resource_monitor_enabled: {
    path: "resource-monitor/settings",
    method: "PUT",
  },
  get_resource_monitor_snapshot: {
    path: "resource-monitor/snapshot",
    method: "GET",
  },
  resource_monitor_process_action: {
    path: "resource-monitor/action",
    method: "POST",
  },
  // 一键优化与监控开关无关，无参数，POST 空对象。
  resource_monitor_optimize: {
    path: "resource-monitor/optimize",
    method: "POST",
  },
}

export function commandRoute(command: string) {
  return REST_ROUTES[command] ?? { path: command, method: "POST" }
}

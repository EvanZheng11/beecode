//! Agent Team 的双端入口。业务状态机由 `acp::delegation::team` 实现，这里只做
//! 桌面命令 / HTTP 路由共用的参数转发和错误映射。

use std::collections::BTreeMap;

#[cfg(feature = "tauri-runtime")]
use std::sync::Arc;

use serde_json::Value;

use crate::acp::delegation::broker::DelegationBroker;
use crate::app_error::AppCommandError;

/// 后端只返回字符串原因；补上前端可本地化的键，避免双端各写一套提示文案。
pub fn team_request_error(message: impl Into<String>) -> AppCommandError {
    let mut params = BTreeMap::new();
    params.insert("error".to_string(), message.into());
    AppCommandError::task_execution_failed("Team request failed").with_i18n("requestFailed", params)
}

pub async fn agent_team_core(
    broker: &DelegationBroker,
    request: Value,
) -> Result<Value, AppCommandError> {
    crate::acp::delegation::team::user(broker, request)
        .await
        .map_err(team_request_error)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn agent_team(
    #[cfg(feature = "tauri-runtime")] broker: tauri::State<'_, Arc<DelegationBroker>>,
    request: Value,
) -> Result<Value, AppCommandError> {
    #[cfg(feature = "tauri-runtime")]
    {
        agent_team_core(broker.inner(), request).await
    }
    #[cfg(not(feature = "tauri-runtime"))]
    {
        let _ = request;
        Err(AppCommandError::configuration_invalid("tauri-only command"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_error_keeps_reason_for_localized_ui() {
        let error = team_request_error("计划版本已过期");
        assert_eq!(error.message, "Team request failed");
        assert_eq!(error.i18n_key.as_deref(), Some("requestFailed"));
        assert_eq!(
            error
                .i18n_params
                .and_then(|p| p.get("error").cloned())
                .as_deref(),
            Some("计划版本已过期")
        );
    }
}

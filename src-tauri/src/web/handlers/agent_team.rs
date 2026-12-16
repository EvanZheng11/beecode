//! Agent Team 的 HTTP 入口，与 `commands::agent_team` 共用同一套转发与错误映射。

use axum::{extract::Extension, Json};
use serde::Deserialize;
use serde_json::Value;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::agent_team::agent_team_core;

#[derive(Deserialize)]
pub struct AgentTeamParams {
    pub request: Value,
}

pub async fn agent_team(
    Extension(state): Extension<std::sync::Arc<AppState>>,
    Json(params): Json<AgentTeamParams>,
) -> Result<Json<Value>, AppCommandError> {
    agent_team_core(&state.delegation_broker, params.request)
        .await
        .map(Json)
}

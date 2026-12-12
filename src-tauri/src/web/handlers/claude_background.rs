//! Axum handlers mirroring `commands::claude_background`.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::claude_background as bg_commands;
use crate::commands::claude_background::{ClaudeSubagentTranscript, ClaudeWorkflowRun};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetClaudeSubagentTranscriptParams {
    pub conversation_id: String,
    pub agent_id: String,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub offset: Option<i64>,
    #[serde(default)]
    pub limit: Option<usize>,
}

pub async fn get_claude_subagent_transcript(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetClaudeSubagentTranscriptParams>,
) -> Result<Json<ClaudeSubagentTranscript>, AppCommandError> {
    let result = bg_commands::get_claude_subagent_transcript_core(
        &state.db.conn,
        params.conversation_id,
        params.agent_id,
        params.run_id,
        params.offset,
        params.limit,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetClaudeWorkflowRunParams {
    pub conversation_id: String,
    pub id: String,
    #[serde(default)]
    pub offset: Option<i64>,
    #[serde(default)]
    pub limit: Option<usize>,
}

pub async fn get_claude_workflow_run(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetClaudeWorkflowRunParams>,
) -> Result<Json<ClaudeWorkflowRun>, AppCommandError> {
    let result = bg_commands::get_claude_workflow_run_core(
        &state.db.conn,
        params.conversation_id,
        params.id,
        params.offset,
        params.limit,
    )
    .await?;
    Ok(Json(result))
}

use super::{Candidate, Member};
use crate::acp::delegation::broker::DelegationBroker;
use crate::acp::delegation::spawner::TeamLaunchOptions;
use crate::acp::delegation::types::{DelegationRequest, DelegationTarget, DelegationTaskReport};
use crate::models::AgentType;

#[allow(clippy::too_many_arguments)]
pub(super) async fn launch(
    broker: &DelegationBroker,
    connection: &str,
    conversation_id: i32,
    dir: &str,
    attempt_id: &str,
    member: &Member,
    candidate: &Candidate,
    prompt: String,
    strict: bool,
    read_only: bool,
) -> Result<DelegationTaskReport, String> {
    if attempt_id.trim().is_empty() || dir.trim().is_empty() || prompt.trim().is_empty() {
        return Err("team_invalid_execution: 执行编号、工作目录和任务正文不能为空".into());
    }
    let agent_type = AgentType::from_wire(&candidate.agent)
        .ok_or_else(|| format!("team_invalid_agent: 未知工具 {}", candidate.agent))?;
    require_supported_access(agent_type, read_only)?;
    let assistant = if let Some(uid) = &member.bot {
        let (original_agent, mut assistant) = broker
            .resolve_bot(uid)
            .await
            .ok_or_else(|| format!("team_assistant_not_found: 找不到助手 {uid}"))?;
        if agent_type != original_agent {
            check_assistant_tool_change(&assistant.agent_options)?;
            // 模型和强度 ID 只在原工具内有意义，目标工具使用自身候选。
            assistant.agent_options = Default::default();
        }
        Some(assistant)
    } else {
        None
    };
    let asked = member
        .bot
        .clone()
        .map(DelegationTarget::Bot)
        .unwrap_or(DelegationTarget::Agent(agent_type));
    let req = DelegationRequest {
        parent_connection_id: connection.into(),
        parent_conversation_id: conversation_id,
        parent_tool_use_id: attempt_id.into(),
        agent_type,
        task: prompt,
        working_dir: Some(dir.into()),
        requested_working_dir: Some(dir.into()),
        external_handle: Some(attempt_id.into()),
        assistant,
        remote: None,
        asked: Some(asked),
    };
    let options = TeamLaunchOptions {
        read_only,
        model: candidate.model.clone(),
        effort: candidate.effort.clone(),
        config_values: candidate.config_values.clone().unwrap_or_default(),
        strict_effort: strict,
    };
    Ok(broker.start_team_delegation(req, options).await)
}

fn require_supported_access(agent: AgentType, read_only: bool) -> Result<(), String> {
    if read_only && agent != AgentType::ClaudeCode {
        return Err("team_read_only_unsupported: 当前委派运行时无法强制只读".into());
    }
    Ok(())
}

fn check_assistant_tool_change(
    options: &crate::acp::delegation::types::AgentDelegationDefaults,
) -> Result<(), String> {
    if options.mode_id.is_some()
        || options.config_values.keys().any(|key| {
            !matches!(
                key.as_str(),
                "model" | "effort" | "reasoning_effort" | "thought_level"
            )
        })
    {
        return Err("team_assistant_restrictions: 无法在跨工具执行时保留助手设置".into());
    }
    Ok(())
}

pub(super) async fn actual(broker: &DelegationBroker, conversation_id: i32) -> Option<Candidate> {
    let selected = broker.team_selection(conversation_id).await?;
    Some(Candidate {
        agent: selected.agent.as_wire().into_owned(),
        model: selected.model,
        effort: selected.effort,
        config_values: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::delegation::types::AgentDelegationDefaults;

    #[test]
    fn read_only_requires_a_dedicated_tool_allowlist() {
        assert!(require_supported_access(AgentType::ClaudeCode, true).is_ok());
        assert!(require_supported_access(AgentType::Codex, true)
            .unwrap_err()
            .starts_with("team_read_only_unsupported:"));
        assert!(require_supported_access(AgentType::Codex, false).is_ok());
    }

    #[test]
    fn tool_change_cannot_drop_the_assistants_mode_or_other_settings() {
        let mut options = AgentDelegationDefaults::default();
        options
            .config_values
            .insert("model".into(), "preferred".into());
        assert!(check_assistant_tool_change(&options).is_ok());
        options.mode_id = Some("read-only".into());
        assert!(check_assistant_tool_change(&options).is_err());
        options.mode_id = None;
        options
            .config_values
            .insert("sandbox".into(), "read-only".into());
        assert!(check_assistant_tool_change(&options).is_err());
    }
}

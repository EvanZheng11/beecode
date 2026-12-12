//! Read-only viewer commands for Claude Code's on-disk background Agent and
//! Workflow transcripts.
//!
//! Layout read here (all under the parent session directory `S`, i.e. the
//! parent `<sessionId>.jsonl` without its extension):
//!   - background Agent: `S/subagents/agent-<agentId>.jsonl` + `.meta.json`
//!   - Workflow run:     `S/subagents/workflows/<runId>/journal.jsonl` plus one
//!     `agent-<id>.jsonl` / `.meta.json` pair per workflow agent
//!
//! Nothing here follows a symbolic link: every directory and file on the way
//! is checked with `symlink_metadata` first.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;

use crate::app_error::{AppCommandError, AppErrorCode};
use crate::db::service::agent_setting_service;
use crate::models::*;
use crate::parsers::claude::{
    find_clear_rollover_successor, find_session_file_in, parse_subagent_tool_calls,
    resolve_claude_projects_dir_for_env,
};
use crate::parsers::is_safe_subagent_id;

const TRANSCRIPT_DEFAULT_LIMIT: usize = 200;
const TRANSCRIPT_MAX_LIMIT: usize = 500;
const AGENTS_DEFAULT_LIMIT: usize = 50;
const AGENTS_MAX_LIMIT: usize = 200;
/// A task `.output` file is read at most this far; the rest is cut and flagged.
const OUTPUT_MAX_BYTES: usize = 256 * 1024;
const JOURNAL_MAX_BYTES: u64 = 32 * 1024 * 1024;
const META_MAX_BYTES: u64 = 1024 * 1024;
const RESULT_SUMMARY_CHARS: usize = 300;
const WORKFLOW_RUN_PREFIX: &str = "wf_";
/// Most `/clear` successors followed from the requested session.
const SESSION_CHAIN_LIMIT: usize = 32;

// ─── response models ────────────────────────────────────────────────────

/// One page of a background Agent's (or workflow agent's) transcript.
#[derive(Debug, Clone, Serialize)]
pub struct ClaudeSubagentTranscript {
    pub agent_id: String,
    pub run_id: Option<String>,
    pub description: Option<String>,
    pub agent_type: Option<String>,
    pub model: Option<String>,
    pub tool_use_id: Option<String>,
    pub finished: bool,
    /// Total timeline entries in the whole transcript.
    pub total: usize,
    pub offset: usize,
    pub limit: usize,
    /// Only the calls this page's timeline refers to; the page's `child_index`
    /// values are renumbered into this vec.
    pub tool_calls: Vec<AgentToolCall>,
    pub timeline: Vec<AgentTimelineEntry>,
    pub mtime_ms: Option<i64>,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClaudeWorkflowAgent {
    pub agent_id: String,
    pub label: Option<String>,
    pub phase: Option<String>,
    pub model: Option<String>,
    /// `running` | `completed` | `unknown`
    pub status: String,
    pub result_summary: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ClaudeWorkflowRun {
    pub run_id: String,
    pub task_id: Option<String>,
    pub tool_use_id: Option<String>,
    pub workflow_name: Option<String>,
    pub summary: Option<String>,
    pub phases: Vec<String>,
    pub agents: Vec<ClaudeWorkflowAgent>,
    pub total_agents: usize,
    pub offset: usize,
    pub limit: usize,
    pub finished: bool,
    pub output_file: Option<String>,
    pub result: Option<String>,
    pub result_truncated: bool,
    pub mtime_ms: Option<i64>,
}

// ─── filesystem guards ──────────────────────────────────────────────────

/// `symlink_metadata` that maps a missing path to NotFound and refuses links.
fn checked_metadata(path: &Path, what: &str) -> Result<fs::Metadata, AppCommandError> {
    let meta = fs::symlink_metadata(path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppCommandError::not_found(format!("{what} not found"))
        } else {
            AppCommandError::io_error(format!("{what} is not readable")).with_detail(e.to_string())
        }
    })?;
    if meta.file_type().is_symlink() {
        return Err(AppCommandError::permission_denied(format!(
            "{what} is a symbolic link; refusing to follow it"
        )));
    }
    Ok(meta)
}

fn checked_dir(path: &Path, what: &str) -> Result<(), AppCommandError> {
    if checked_metadata(path, what)?.is_dir() {
        Ok(())
    } else {
        Err(AppCommandError::not_found(format!(
            "{what} is not a directory"
        )))
    }
}

fn checked_file(path: &Path, what: &str) -> Result<fs::Metadata, AppCommandError> {
    let meta = checked_metadata(path, what)?;
    if meta.is_file() {
        Ok(meta)
    } else {
        Err(AppCommandError::not_found(format!("{what} is not a file")))
    }
}

fn mtime_ms(meta: &fs::Metadata) -> Option<i64> {
    let elapsed = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(elapsed.as_millis()).ok()
}

/// Small best-effort JSON read (meta files): a link, a non-file, an oversized
/// or malformed file all read as absent.
fn read_json_file(path: &Path) -> Option<Value> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > META_MAX_BYTES {
        return None;
    }
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn str_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A JSON string or number as a string (task ids are strings today).
fn id_field(value: &Value, key: &str) -> Option<String> {
    match value.get(key)? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

fn validate_run_id(run_id: &str) -> Result<(), AppCommandError> {
    if run_id.len() > WORKFLOW_RUN_PREFIX.len()
        && run_id.starts_with(WORKFLOW_RUN_PREFIX)
        && is_safe_subagent_id(run_id)
    {
        Ok(())
    } else {
        Err(AppCommandError::invalid_input("Invalid workflow run id"))
    }
}

/// The parent session file and its session directory `S`.
fn locate_session(
    projects_dir: &Path,
    conversation_id: &str,
) -> Result<(PathBuf, PathBuf), AppCommandError> {
    if !is_safe_subagent_id(conversation_id) {
        return Err(AppCommandError::invalid_input("Invalid conversation id"));
    }
    let file = find_session_file_in(projects_dir, conversation_id).ok_or_else(|| {
        AppCommandError::not_found(format!("Claude session {conversation_id} not found"))
    })?;
    checked_metadata(&file, "session file")?;
    let dir = file.with_extension("");
    Ok((file, dir))
}

/// `S/subagents` (or `S/subagents/workflows/<runId>`), every step a real dir.
fn descend(session_dir: &Path, run_id: Option<&str>) -> Result<PathBuf, AppCommandError> {
    checked_dir(session_dir, "session directory")?;
    let mut dir = session_dir.join("subagents");
    checked_dir(&dir, "subagents directory")?;
    if let Some(run_id) = run_id {
        dir = dir.join("workflows");
        checked_dir(&dir, "workflows directory")?;
        dir = dir.join(run_id);
        checked_dir(&dir, "workflow run directory")?;
    }
    Ok(dir)
}

/// The requested session followed by every `/clear` successor, oldest first,
/// as `(session file, session dir)`. After `/clear` the CLI writes to a new
/// `<uuid>.jsonl` while the conversation may still carry the old id, so
/// background work can live under any session on this chain.
fn session_chain(
    projects_dir: &Path,
    conversation_id: &str,
) -> Result<Vec<(PathBuf, PathBuf)>, AppCommandError> {
    let (file, dir) = locate_session(projects_dir, conversation_id)?;
    let mut chain = vec![(file, dir)];
    let mut id = conversation_id.to_string();
    for _ in 0..SESSION_CHAIN_LIMIT {
        let Some((next_id, next_file)) = chain
            .last()
            .and_then(|(file, _)| find_clear_rollover_successor(file, &id))
        else {
            break;
        };
        if chain.iter().any(|(file, _)| *file == next_file)
            || checked_metadata(&next_file, "session file").is_err()
        {
            break;
        }
        let next_dir = next_file.with_extension("");
        chain.push((next_file, next_dir));
        id = next_id;
    }
    if chain.len() > 1 {
        tracing::info!(
            "[claude_background] session {conversation_id} followed {} /clear rollover(s) to {id}",
            chain.len() - 1
        );
    }
    Ok(chain)
}

/// `descend` into the newest session on the chain that has the directory and,
/// when `file_name` is given, that entry in it. A miss everywhere falls back
/// to the requested session so it reports the error it always did.
fn descend_chain(
    chain: &[(PathBuf, PathBuf)],
    run_id: Option<&str>,
    file_name: Option<&str>,
) -> Result<PathBuf, AppCommandError> {
    for (_, session_dir) in chain.iter().rev() {
        let Ok(base) = descend(session_dir, run_id) else {
            continue;
        };
        let present = match file_name {
            None => true,
            Some(name) => fs::symlink_metadata(base.join(name)).is_ok(),
        };
        if present {
            return Ok(base);
        }
    }
    descend(&chain[0].1, run_id)
}

/// Resolve `(offset, limit)` for a page. A negative offset always means the
/// last page; a missing one means the last page only when
/// `missing_offset_is_last`, otherwise the first.
fn page_bounds(
    total: usize,
    offset: Option<i64>,
    limit: Option<usize>,
    default_limit: usize,
    max_limit: usize,
    missing_offset_is_last: bool,
) -> (usize, usize) {
    let limit = limit.unwrap_or(default_limit).clamp(1, max_limit);
    let last = total.saturating_sub(limit);
    let offset = match offset {
        Some(o) if o >= 0 => usize::try_from(o).unwrap_or(usize::MAX).min(total),
        Some(_) => last,
        None if missing_offset_is_last => last,
        None => 0,
    };
    (offset, limit)
}

// ─── workflow journal ───────────────────────────────────────────────────

struct StartedAgent {
    agent_id: String,
    label: Option<String>,
    phase: Option<String>,
}

#[derive(Default)]
struct JournalView {
    phases: Vec<String>,
    agents: Vec<StartedAgent>,
    results: HashMap<String, Value>,
}

/// `journal.jsonl` events plus the file's mtime. A missing journal reads as
/// empty; a half-written or malformed line is skipped.
fn read_journal(run_dir: &Path) -> Result<(Vec<Value>, Option<i64>), AppCommandError> {
    let path = run_dir.join("journal.jsonl");
    let meta = match checked_file(&path, "workflow journal") {
        Ok(meta) => meta,
        Err(e) if matches!(e.code, AppErrorCode::NotFound) => return Ok((Vec::new(), None)),
        Err(e) => return Err(e),
    };
    let mut bytes = Vec::new();
    fs::File::open(&path)
        .map_err(AppCommandError::io)?
        .take(JOURNAL_MAX_BYTES)
        .read_to_end(&mut bytes)
        .map_err(AppCommandError::io)?;
    let text = String::from_utf8_lossy(&bytes);
    let events = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(Value::is_object)
        .collect();
    Ok((events, mtime_ms(&meta)))
}

fn analyze_journal(events: &[Value]) -> JournalView {
    let mut view = JournalView::default();
    let mut seen: HashSet<String> = HashSet::new();
    let mut key_to_agent: HashMap<String, String> = HashMap::new();
    for event in events {
        match event.get("type").and_then(Value::as_str) {
            Some("started") => {
                let Some(agent_id) = str_field(event, "agentId") else {
                    continue;
                };
                if let Some(key) = str_field(event, "key") {
                    key_to_agent.insert(key, agent_id.clone());
                }
                let phase = str_field(event, "phase");
                if let Some(p) = &phase {
                    if !view.phases.contains(p) {
                        view.phases.push(p.clone());
                    }
                }
                if seen.insert(agent_id.clone()) {
                    view.agents.push(StartedAgent {
                        agent_id,
                        label: str_field(event, "label"),
                        phase,
                    });
                }
            }
            Some("result") => {
                let agent_id = str_field(event, "agentId").or_else(|| {
                    str_field(event, "key").and_then(|key| key_to_agent.get(&key).cloned())
                });
                let Some(agent_id) = agent_id else {
                    continue;
                };
                if seen.insert(agent_id.clone()) {
                    view.agents.push(StartedAgent {
                        agent_id: agent_id.clone(),
                        label: None,
                        phase: None,
                    });
                }
                view.results.insert(
                    agent_id,
                    event.get("result").cloned().unwrap_or(Value::Null),
                );
            }
            _ => {}
        }
    }
    view
}

/// First 300 characters of a string result, or of an object result's `summary`.
fn result_summary(result: &Value) -> Option<String> {
    let text = match result {
        Value::String(s) => s.as_str(),
        Value::Object(map) => map.get("summary").and_then(Value::as_str)?,
        _ => return None,
    };
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(RESULT_SUMMARY_CHARS).collect())
}

// ─── parent session scan ────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct WorkflowLaunch {
    run_id: String,
    task_id: Option<String>,
    tool_use_id: Option<String>,
    workflow_name: Option<String>,
    summary: Option<String>,
}

#[derive(Debug, Clone)]
struct TaskNotice {
    task_id: String,
    output_file: Option<String>,
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn tag_text(s: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = s.find(&open)? + open.len();
    let end = s[start..].find(&close)? + start;
    let text = xml_unescape(s[start..end].trim());
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

/// One pass over the parent session, collecting every workflow launch receipt
/// (`toolUseResult.runId`) and every task-notification enqueue. Only lines that
/// can hold either are JSON-parsed.
fn scan_parent(
    session_file: &Path,
) -> Result<(Vec<WorkflowLaunch>, Vec<TaskNotice>), AppCommandError> {
    let file = fs::File::open(session_file).map_err(AppCommandError::io)?;
    let mut launches = Vec::new();
    let mut notices = Vec::new();
    for chunk in BufReader::new(file).split(b'\n') {
        let Ok(bytes) = chunk else {
            break;
        };
        let line = String::from_utf8_lossy(&bytes);
        let maybe_launch = line.contains("\"toolUseResult\"") && line.contains("\"runId\"");
        let maybe_notice = line.contains("queue-operation") && line.contains("<task-notification>");
        if !maybe_launch && !maybe_notice {
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if maybe_launch {
            if let Some(launch) = parse_launch(&value) {
                launches.push(launch);
            }
        }
        if maybe_notice {
            if let Some(notice) = parse_notice(&value) {
                notices.push(notice);
            }
        }
    }
    Ok((launches, notices))
}

fn parse_launch(value: &Value) -> Option<WorkflowLaunch> {
    let result = value.get("toolUseResult")?;
    let run_id = str_field(result, "runId")?;
    if !run_id.starts_with(WORKFLOW_RUN_PREFIX) {
        return None;
    }
    let tool_use_id = value
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
        .and_then(|items| {
            items
                .iter()
                .filter(|item| item.get("type").and_then(Value::as_str) == Some("tool_result"))
                .find_map(|item| str_field(item, "tool_use_id"))
        });
    Some(WorkflowLaunch {
        run_id,
        task_id: id_field(result, "taskId"),
        tool_use_id,
        workflow_name: str_field(result, "workflowName"),
        summary: str_field(result, "summary"),
    })
}

fn parse_notice(value: &Value) -> Option<TaskNotice> {
    if value.get("type").and_then(Value::as_str) != Some("queue-operation")
        || value.get("operation").and_then(Value::as_str) != Some("enqueue")
    {
        return None;
    }
    let content = value.get("content").and_then(Value::as_str)?;
    if !content.trim_start().starts_with("<task-notification>") {
        return None;
    }
    Some(TaskNotice {
        task_id: tag_text(content, "task-id")?,
        output_file: tag_text(content, "output-file"),
    })
}

/// Read a task's `.output` file, only when it really is `<taskId>.output`, an
/// absolute path, a regular file (never a link), and then at most 256 KB.
fn read_output_file(path: &str, task_id: &str) -> (Option<String>, bool) {
    let p = Path::new(path);
    let expected = format!("{task_id}.output");
    if !is_safe_subagent_id(task_id)
        || !p.is_absolute()
        || p.file_name().and_then(|n| n.to_str()) != Some(expected.as_str())
    {
        tracing::warn!(
            "[claude_background] task output not read (file name is not {expected} or path is not absolute): {path}"
        );
        return (None, false);
    }
    match fs::symlink_metadata(p) {
        Ok(meta) if meta.is_file() => {}
        _ => {
            tracing::warn!("[claude_background] task output is missing or not a regular file: {path}");
            return (None, false);
        }
    }
    let Ok(file) = fs::File::open(p) else {
        return (None, false);
    };
    let mut bytes = Vec::new();
    if file
        .take(OUTPUT_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return (None, false);
    }
    let truncated = bytes.len() > OUTPUT_MAX_BYTES;
    bytes.truncate(OUTPUT_MAX_BYTES);
    (Some(String::from_utf8_lossy(&bytes).into_owned()), truncated)
}

// ─── sync readers (testable without a database) ─────────────────────────

pub fn read_subagent_transcript(
    projects_dir: &Path,
    conversation_id: &str,
    agent_id: &str,
    run_id: Option<&str>,
    offset: Option<i64>,
    limit: Option<usize>,
) -> Result<ClaudeSubagentTranscript, AppCommandError> {
    if !is_safe_subagent_id(agent_id) {
        return Err(AppCommandError::invalid_input("Invalid agent id"));
    }
    let run_id = run_id.filter(|r| !r.is_empty());
    if let Some(run_id) = run_id {
        validate_run_id(run_id)?;
    }
    let transcript_name = format!("agent-{agent_id}.jsonl");
    let chain = session_chain(projects_dir, conversation_id)?;
    let base = descend_chain(&chain, run_id, Some(&transcript_name))?;

    let transcript_path = base.join(&transcript_name);
    let file_meta = checked_file(&transcript_path, "agent transcript")?;
    let agent_meta = read_json_file(&base.join(format!("agent-{agent_id}.meta.json")));

    let finished = match run_id {
        None => agent_meta
            .as_ref()
            .and_then(|m| m.get("finished"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
        Some(_) => {
            let (events, _) = read_journal(&base)?;
            analyze_journal(&events).results.contains_key(agent_id)
        }
    };

    let (calls, timeline, _, _, _) = parse_subagent_tool_calls(&transcript_path);
    let total = timeline.len();
    let (offset, limit) = page_bounds(
        total,
        offset,
        limit,
        TRANSCRIPT_DEFAULT_LIMIT,
        TRANSCRIPT_MAX_LIMIT,
        true,
    );

    // Keep only the calls this page refers to and renumber `child_index` into
    // that smaller vec (arrival order is preserved).
    let mut page_calls: Vec<AgentToolCall> = Vec::new();
    let page: Vec<AgentTimelineEntry> = timeline
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|mut entry| {
            if entry.entry_type == "tool_call" {
                entry.child_index = entry
                    .child_index
                    .and_then(|old| calls.get(old))
                    .map(|call| {
                        page_calls.push(call.clone());
                        page_calls.len() - 1
                    });
            }
            entry
        })
        .collect();

    let meta_str = |key: &str| agent_meta.as_ref().and_then(|m| str_field(m, key));
    Ok(ClaudeSubagentTranscript {
        agent_id: agent_id.to_string(),
        run_id: run_id.map(str::to_string),
        description: meta_str("description"),
        agent_type: meta_str("agentType"),
        model: meta_str("model"),
        tool_use_id: meta_str("toolUseId"),
        finished,
        total,
        offset,
        limit,
        tool_calls: page_calls,
        timeline: page,
        mtime_ms: mtime_ms(&file_meta),
        size: file_meta.len(),
    })
}

pub fn read_workflow_run(
    projects_dir: &Path,
    conversation_id: &str,
    id: &str,
    offset: Option<i64>,
    limit: Option<usize>,
) -> Result<ClaudeWorkflowRun, AppCommandError> {
    if !is_safe_subagent_id(id) {
        return Err(AppCommandError::invalid_input("Invalid workflow id"));
    }
    // A workflow launched before `/clear` and finished after it has its
    // receipt in the old session file and its notification in the new one.
    let chain = session_chain(projects_dir, conversation_id)?;
    let mut launches = Vec::new();
    let mut notices = Vec::new();
    for (session_file, _) in &chain {
        let (file_launches, file_notices) = scan_parent(session_file)?;
        launches.extend(file_launches);
        notices.extend(file_notices);
    }

    let (run_id, launch) = if id.starts_with(WORKFLOW_RUN_PREFIX) {
        (id.to_string(), launches.iter().find(|l| l.run_id == id))
    } else {
        let launch = launches
            .iter()
            .find(|l| l.task_id.as_deref() == Some(id) || l.tool_use_id.as_deref() == Some(id))
            .ok_or_else(|| {
                AppCommandError::not_found(format!("No workflow run matches id {id}"))
            })?;
        (launch.run_id.clone(), Some(launch))
    };
    validate_run_id(&run_id)?;

    let task_id = launch.and_then(|l| l.task_id.clone());
    let matching: Vec<&TaskNotice> = match &task_id {
        Some(task_id) => notices.iter().filter(|n| &n.task_id == task_id).collect(),
        None => Vec::new(),
    };
    let finished = !matching.is_empty();
    let output_file = matching.iter().rev().find_map(|n| n.output_file.clone());

    let run_dir = descend_chain(&chain, Some(&run_id), None)?;
    let (events, journal_mtime) = read_journal(&run_dir)?;
    let view = analyze_journal(&events);

    let total_agents = view.agents.len();
    let (offset, limit) = page_bounds(
        total_agents,
        offset,
        limit,
        AGENTS_DEFAULT_LIMIT,
        AGENTS_MAX_LIMIT,
        false,
    );
    let agents = view
        .agents
        .iter()
        .skip(offset)
        .take(limit)
        .map(|agent| {
            let result = view.results.get(&agent.agent_id);
            // Started with no result: still running, unless the whole run has
            // already been reported finished (then nothing is running).
            let status = match result {
                Some(_) => "completed",
                None if finished => "unknown",
                None => "running",
            };
            let model = if is_safe_subagent_id(&agent.agent_id) {
                read_json_file(&run_dir.join(format!("agent-{}.meta.json", agent.agent_id)))
                    .and_then(|m| str_field(&m, "model"))
            } else {
                None
            };
            ClaudeWorkflowAgent {
                agent_id: agent.agent_id.clone(),
                label: agent.label.clone(),
                phase: agent.phase.clone(),
                model,
                status: status.to_string(),
                result_summary: result.and_then(result_summary),
            }
        })
        .collect();

    let (result, result_truncated) = match (finished, &output_file, &task_id) {
        (true, Some(path), Some(task_id)) => read_output_file(path, task_id),
        _ => (None, false),
    };

    Ok(ClaudeWorkflowRun {
        run_id,
        task_id,
        tool_use_id: launch.and_then(|l| l.tool_use_id.clone()),
        workflow_name: launch.and_then(|l| l.workflow_name.clone()),
        summary: launch.and_then(|l| l.summary.clone()),
        phases: view.phases,
        agents,
        total_agents,
        offset,
        limit,
        finished,
        output_file,
        result,
        result_truncated,
        mtime_ms: journal_mtime,
    })
}

// ─── core (async, shared by Tauri and Axum) ─────────────────────────────

pub async fn get_claude_subagent_transcript_core(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: String,
    agent_id: String,
    run_id: Option<String>,
    offset: Option<i64>,
    limit: Option<usize>,
) -> Result<ClaudeSubagentTranscript, AppCommandError> {
    tracing::info!(
        "[claude_background] sub-agent transcript requested: conversation={conversation_id} agent={agent_id} run={run_id:?} offset={offset:?} limit={limit:?}"
    );
    let env = agent_setting_service::load_agent_env(conn, AgentType::ClaudeCode).await;
    let projects_dir = resolve_claude_projects_dir_for_env(&env);
    let log_conversation = conversation_id.clone();
    let log_agent = agent_id.clone();
    let result = tokio::task::spawn_blocking(move || {
        read_subagent_transcript(
            &projects_dir,
            &conversation_id,
            &agent_id,
            run_id.as_deref(),
            offset,
            limit,
        )
    })
    .await
    .map_err(|e| {
        tracing::error!("[claude_background] sub-agent transcript task failed: {e}");
        AppCommandError::task_execution_failed("Failed to read Claude sub-agent transcript")
            .with_detail(e.to_string())
    })?;
    match &result {
        Ok(t) => tracing::info!(
            "[claude_background] sub-agent transcript ok: conversation={log_conversation} agent={log_agent} total={} offset={} limit={} finished={}",
            t.total,
            t.offset,
            t.limit,
            t.finished
        ),
        Err(e) => tracing::warn!(
            "[claude_background] sub-agent transcript failed: conversation={log_conversation} agent={log_agent} code={:?} message={} detail={}",
            e.code,
            e.message,
            e.detail.as_deref().unwrap_or("")
        ),
    }
    result
}

pub async fn get_claude_workflow_run_core(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: String,
    id: String,
    offset: Option<i64>,
    limit: Option<usize>,
) -> Result<ClaudeWorkflowRun, AppCommandError> {
    tracing::info!(
        "[claude_background] workflow run requested: conversation={conversation_id} id={id} offset={offset:?} limit={limit:?}"
    );
    let env = agent_setting_service::load_agent_env(conn, AgentType::ClaudeCode).await;
    let projects_dir = resolve_claude_projects_dir_for_env(&env);
    let log_conversation = conversation_id.clone();
    let log_id = id.clone();
    let result = tokio::task::spawn_blocking(move || {
        read_workflow_run(&projects_dir, &conversation_id, &id, offset, limit)
    })
    .await
    .map_err(|e| {
        tracing::error!("[claude_background] workflow run task failed: {e}");
        AppCommandError::task_execution_failed("Failed to read Claude workflow run")
            .with_detail(e.to_string())
    })?;
    match &result {
        Ok(r) => tracing::info!(
            "[claude_background] workflow run ok: conversation={log_conversation} id={log_id} run={} agents={} finished={}",
            r.run_id,
            r.total_agents,
            r.finished
        ),
        Err(e) => tracing::warn!(
            "[claude_background] workflow run failed: conversation={log_conversation} id={log_id} code={:?} message={} detail={}",
            e.code,
            e.message,
            e.detail.as_deref().unwrap_or("")
        ),
    }
    result
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn get_claude_subagent_transcript(
    db: tauri::State<'_, crate::db::AppDatabase>,
    conversation_id: String,
    agent_id: String,
    run_id: Option<String>,
    offset: Option<i64>,
    limit: Option<usize>,
) -> Result<ClaudeSubagentTranscript, AppCommandError> {
    get_claude_subagent_transcript_core(&db.conn, conversation_id, agent_id, run_id, offset, limit)
        .await
}

#[cfg(feature = "tauri-runtime")]
#[tauri::command]
pub async fn get_claude_workflow_run(
    db: tauri::State<'_, crate::db::AppDatabase>,
    conversation_id: String,
    id: String,
    offset: Option<i64>,
    limit: Option<usize>,
) -> Result<ClaudeWorkflowRun, AppCommandError> {
    get_claude_workflow_run_core(&db.conn, conversation_id, id, offset, limit).await
}

#[cfg(test)]
#[path = "claude_background_tests.rs"]
mod tests;

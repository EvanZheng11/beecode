use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::*;

const SESSION: &str = "sess-1";
const RUN: &str = "wf_abcd1234-001";
const TASK: &str = "123456789";
const TOOL_USE: &str = "toolu_wf1";

struct Fx {
    tmp: tempfile::TempDir,
    projects: PathBuf,
    session_dir: PathBuf,
    parent: PathBuf,
}

fn lines(values: &[Value]) -> String {
    let mut out = values
        .iter()
        .map(|v| v.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    out.push('\n');
    out
}

fn fixture() -> Fx {
    let tmp = tempfile::tempdir().expect("tempdir");
    let projects = tmp.path().join("projects");
    let project = projects.join("-proj");
    let session_dir = project.join(SESSION);
    fs::create_dir_all(session_dir.join("subagents")).expect("session dirs");
    let parent = project.join(format!("{SESSION}.jsonl"));
    fs::write(&parent, "").expect("parent");
    Fx {
        tmp,
        projects,
        session_dir,
        parent,
    }
}

fn write_parent(fx: &Fx, values: &[Value]) {
    fs::write(&fx.parent, lines(values)).expect("write parent");
}

fn launch_line() -> Value {
    json!({
        "type": "user",
        "message": {"role": "user", "content": [
            {"type": "tool_result", "tool_use_id": TOOL_USE, "content": "launched"}
        ]},
        "toolUseResult": {
            "status": "async_launched",
            "taskId": TASK,
            "taskType": "local_workflow",
            "workflowName": "review",
            "runId": RUN,
            "summary": "Run the review",
            "transcriptDir": "/x",
            "scriptPath": "/y"
        }
    })
}

fn notice_line(output_file: &Path) -> Value {
    json!({
        "type": "queue-operation",
        "operation": "enqueue",
        "content": format!(
            "<task-notification>\n<task-id>{TASK}</task-id>\n<tool-use-id>{TOOL_USE}</tool-use-id>\n<output-file>{}</output-file>\n<status>completed</status>\n</task-notification>",
            output_file.display()
        )
    })
}

fn run_dir(fx: &Fx) -> PathBuf {
    fx.session_dir
        .join("subagents")
        .join("workflows")
        .join(RUN)
}

fn write_journal(fx: &Fx, text: &str) {
    let dir = run_dir(fx);
    fs::create_dir_all(&dir).expect("run dir");
    fs::write(dir.join("journal.jsonl"), text).expect("journal");
}

fn started(key: &str, agent: &str, label: &str, phase: &str) -> Value {
    json!({"type": "started", "key": key, "agentId": agent, "label": label, "phase": phase})
}

fn result_event(key: &str, agent: &str, result: Value) -> Value {
    json!({"type": "result", "key": key, "agentId": agent, "result": result})
}

fn assistant(n: u32, block: Value) -> Value {
    json!({
        "type": "assistant",
        "timestamp": format!("2026-12-10T10:00:{n:02}.000Z"),
        "message": {"id": format!("m{n}"), "role": "assistant", "content": [block]}
    })
}

/// Timeline: text, tool_call(t1 Bash), text, tool_call(t2 Read), text.
fn transcript_text() -> String {
    lines(&[
        assistant(1, json!({"type": "text", "text": "one"})),
        assistant(
            2,
            json!({"type": "tool_use", "id": "t1", "name": "Bash", "input": {"command": "ls"}}),
        ),
        json!({
            "type": "user",
            "timestamp": "2026-12-10T10:00:03.000Z",
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "t1", "content": "ok"}
            ]}
        }),
        assistant(4, json!({"type": "text", "text": "two"})),
        assistant(
            5,
            json!({"type": "tool_use", "id": "t2", "name": "Read", "input": {"file_path": "/a"}}),
        ),
        assistant(6, json!({"type": "text", "text": "three"})),
    ])
}

fn write_agent(dir: &Path, agent: &str) {
    fs::create_dir_all(dir).expect("agent dir");
    fs::write(dir.join(format!("agent-{agent}.jsonl")), transcript_text()).expect("transcript");
}

fn bg_dir(fx: &Fx) -> PathBuf {
    fx.session_dir.join("subagents")
}

fn workflow(fx: &Fx, id: &str) -> Result<ClaudeWorkflowRun, AppCommandError> {
    read_workflow_run(&fx.projects, SESSION, id, None, None)
}

fn is_code(err: &AppCommandError, code: AppErrorCode) -> bool {
    std::mem::discriminant(&err.code) == std::mem::discriminant(&code)
}

#[test]
fn claude_background_three_ids_resolve_to_the_run() {
    let fx = fixture();
    write_parent(&fx, &[launch_line()]);
    write_journal(&fx, &lines(&[json!({"type": "launched", "runId": RUN})]));
    for id in [RUN, TASK, TOOL_USE] {
        let run = workflow(&fx, id).expect("run");
        assert_eq!(run.run_id, RUN, "id {id}");
        assert_eq!(run.task_id.as_deref(), Some(TASK));
        assert_eq!(run.tool_use_id.as_deref(), Some(TOOL_USE));
        assert_eq!(run.workflow_name.as_deref(), Some("review"));
        assert_eq!(run.summary.as_deref(), Some("Run the review"));
        assert!(!run.finished);
        assert_eq!(run.total_agents, 0);
    }
    let err = workflow(&fx, "toolu_unknown").expect_err("unknown id");
    assert!(is_code(&err, AppErrorCode::NotFound));
}

#[test]
fn claude_background_journal_tracks_running_agents() {
    let fx = fixture();
    write_parent(&fx, &[launch_line()]);
    let long = "x".repeat(400);
    write_journal(
        &fx,
        &lines(&[
            json!({"type": "launched", "runId": RUN}),
            started("k1", "a1", "Lint", "review"),
            started("k2", "a2", "Fix", "fix"),
            started("k3", "a3", "Docs", "review"),
            result_event("k1", "a1", json!({"summary": "all good", "extra": 1})),
            result_event("k3", "a3", json!(long)),
        ]),
    );
    fs::write(
        run_dir(&fx).join("agent-a1.meta.json"),
        json!({"description": "d", "workflowPhase": "review", "model": "haiku"}).to_string(),
    )
    .expect("meta");

    let run = workflow(&fx, RUN).expect("run");
    assert_eq!(run.phases, vec!["review", "fix"]);
    assert_eq!(run.total_agents, 3);
    let statuses: Vec<_> = run.agents.iter().map(|a| a.status.as_str()).collect();
    assert_eq!(statuses, vec!["completed", "running", "completed"]);
    assert_eq!(run.agents[0].label.as_deref(), Some("Lint"));
    assert_eq!(run.agents[0].phase.as_deref(), Some("review"));
    assert_eq!(run.agents[0].model.as_deref(), Some("haiku"));
    assert_eq!(run.agents[0].result_summary.as_deref(), Some("all good"));
    assert_eq!(run.agents[1].result_summary, None);
    assert_eq!(run.agents[2].result_summary.as_deref().map(str::len), Some(300));
    assert!(run.mtime_ms.is_some());
}

#[test]
fn claude_background_half_written_last_journal_line_is_skipped() {
    let fx = fixture();
    write_parent(&fx, &[launch_line()]);
    let mut journal = lines(&[
        started("k1", "a1", "Lint", "review"),
        started("k2", "a2", "Fix", "fix"),
    ]);
    journal.push_str(r#"{"type":"started","key":"k3","agentId":"a3","la"#);
    write_journal(&fx, &journal);
    let run = workflow(&fx, RUN).expect("run");
    assert_eq!(run.total_agents, 2);
}

#[test]
fn claude_background_started_without_result_is_unknown_once_run_finished() {
    let fx = fixture();
    let output = fx.tmp.path().join("tasks").join(format!("{TASK}.output"));
    write_parent(&fx, &[launch_line(), notice_line(&output)]);
    write_journal(&fx, &lines(&[started("k1", "a1", "Lint", "review")]));
    let run = workflow(&fx, RUN).expect("run");
    assert!(run.finished);
    assert_eq!(run.agents[0].status, "unknown");
}

#[test]
fn claude_background_rejects_traversal_and_bad_run_ids() {
    let fx = fixture();
    write_parent(&fx, &[launch_line()]);
    write_agent(&bg_dir(&fx), "a1");

    let err = workflow(&fx, "../etc").expect_err("traversal id");
    assert!(is_code(&err, AppErrorCode::InvalidInput));
    let err = read_workflow_run(&fx.projects, "../x", RUN, None, None).expect_err("conversation");
    assert!(is_code(&err, AppErrorCode::InvalidInput));

    for bad in ["abcd1234-001", "wf_../x", "wf_", "wf_a/b", "wf_a\\b"] {
        let err = read_subagent_transcript(&fx.projects, SESSION, "a1", Some(bad), None, None)
            .expect_err("bad run id");
        assert!(is_code(&err, AppErrorCode::InvalidInput), "run id {bad}");
    }
    for bad in ["a/b", "..", "a:b", ""] {
        let err = read_subagent_transcript(&fx.projects, SESSION, bad, None, None, None)
            .expect_err("bad agent id");
        assert!(is_code(&err, AppErrorCode::InvalidInput), "agent id {bad}");
    }
}

#[cfg(unix)]
#[test]
fn claude_background_symlinks_are_refused() {
    use std::os::unix::fs::symlink;

    let fx = fixture();
    let output = fx.tmp.path().join("tasks").join(format!("{TASK}.output"));
    write_parent(&fx, &[launch_line(), notice_line(&output)]);

    // A real run directory elsewhere, linked in as the run directory.
    let elsewhere = fx.tmp.path().join("elsewhere");
    write_agent(&elsewhere, "a1");
    fs::write(elsewhere.join("journal.jsonl"), "").expect("journal");
    let workflows = bg_dir(&fx).join("workflows");
    fs::create_dir_all(&workflows).expect("workflows");
    symlink(&elsewhere, workflows.join(RUN)).expect("link run dir");
    let err = read_subagent_transcript(&fx.projects, SESSION, "a1", Some(RUN), None, None)
        .expect_err("linked run dir");
    assert!(is_code(&err, AppErrorCode::PermissionDenied));
    let err = workflow(&fx, RUN).expect_err("linked run dir");
    assert!(is_code(&err, AppErrorCode::PermissionDenied));

    // A linked transcript file on the background path.
    symlink(
        elsewhere.join("agent-a1.jsonl"),
        bg_dir(&fx).join("agent-b1.jsonl"),
    )
    .expect("link transcript");
    let err = read_subagent_transcript(&fx.projects, SESSION, "b1", None, None, None)
        .expect_err("linked transcript");
    assert!(is_code(&err, AppErrorCode::PermissionDenied));

    // A linked `.output` file is never read.
    fs::remove_file(workflows.join(RUN)).expect("unlink");
    write_journal(&fx, &lines(&[started("k1", "a1", "Lint", "review")]));
    let outside_file = fx.tmp.path().join("outside.txt");
    fs::write(&outside_file, "outside").expect("outside file");
    fs::create_dir_all(output.parent().expect("tasks dir")).expect("tasks dir");
    symlink(&outside_file, &output).expect("link output");
    let run = workflow(&fx, RUN).expect("run");
    assert!(run.finished);
    assert_eq!(run.result, None);
}

#[test]
fn claude_background_workflow_agent_in_nested_dir() {
    let fx = fixture();
    write_parent(&fx, &[launch_line()]);
    let dir = run_dir(&fx);
    write_agent(&dir, "a1");
    write_agent(&dir, "a2");
    fs::write(
        dir.join("agent-a1.meta.json"),
        json!({"description": "Lint it", "workflowPhase": "review", "model": "haiku"}).to_string(),
    )
    .expect("meta");
    write_journal(
        &fx,
        &lines(&[
            started("k1", "a1", "Lint", "review"),
            started("k2", "a2", "Fix", "fix"),
            result_event("k1", "a1", json!("done")),
        ]),
    );

    let a1 = read_subagent_transcript(&fx.projects, SESSION, "a1", Some(RUN), None, None)
        .expect("a1");
    assert_eq!(a1.run_id.as_deref(), Some(RUN));
    assert_eq!(a1.description.as_deref(), Some("Lint it"));
    assert_eq!(a1.model.as_deref(), Some("haiku"));
    assert_eq!(a1.tool_use_id, None);
    assert!(a1.finished);
    assert_eq!(a1.total, 5);
    assert!(a1.size > 0);

    let a2 = read_subagent_transcript(&fx.projects, SESSION, "a2", Some(RUN), None, None)
        .expect("a2");
    assert!(!a2.finished);

    // The same id on the background path does not exist.
    let err = read_subagent_transcript(&fx.projects, SESSION, "a1", None, None, None)
        .expect_err("background path");
    assert!(is_code(&err, AppErrorCode::NotFound));
}

#[test]
fn claude_background_agent_finished_comes_from_meta() {
    let fx = fixture();
    let dir = bg_dir(&fx);
    for agent in ["b1", "b2", "b3"] {
        write_agent(&dir, agent);
    }
    fs::write(
        dir.join("agent-b1.meta.json"),
        json!({
            "agentType": "general-purpose",
            "description": "Scan",
            "toolUseId": "toolu_a",
            "requestShape": "background",
            "model": "haiku",
            "finished": true
        })
        .to_string(),
    )
    .expect("meta b1");
    fs::write(
        dir.join("agent-b2.meta.json"),
        json!({"description": "Running", "finished": false}).to_string(),
    )
    .expect("meta b2");

    let read = |agent: &str| {
        read_subagent_transcript(&fx.projects, SESSION, agent, None, None, None).expect("read")
    };
    let b1 = read("b1");
    assert!(b1.finished);
    assert_eq!(b1.run_id, None);
    assert_eq!(b1.agent_type.as_deref(), Some("general-purpose"));
    assert_eq!(b1.description.as_deref(), Some("Scan"));
    assert_eq!(b1.tool_use_id.as_deref(), Some("toolu_a"));
    assert_eq!(b1.model.as_deref(), Some("haiku"));
    assert!(!read("b2").finished);
    assert!(!read("b3").finished);

    // An empty run id is the background path too.
    let empty = read_subagent_transcript(&fx.projects, SESSION, "b1", Some(""), None, None)
        .expect("empty run id");
    assert!(empty.finished);

    let err = read_subagent_transcript(&fx.projects, SESSION, "nope", None, None, None)
        .expect_err("missing transcript");
    assert!(is_code(&err, AppErrorCode::NotFound));
}

#[test]
fn claude_background_transcript_paging_renumbers_tool_calls() {
    let fx = fixture();
    write_agent(&bg_dir(&fx), "p1");
    let page = |offset: Option<i64>, limit: Option<usize>| {
        read_subagent_transcript(&fx.projects, SESSION, "p1", None, offset, limit).expect("page")
    };

    // Whole transcript: both calls, original numbering.
    let all = page(Some(0), None);
    assert_eq!(all.total, 5);
    assert_eq!((all.offset, all.limit), (0, 200));
    assert_eq!(all.tool_calls.len(), 2);
    let indexes: Vec<_> = all.timeline.iter().filter_map(|e| e.child_index).collect();
    assert_eq!(indexes, vec![0, 1]);

    // Middle page: [text, tool_call(t2)] -> t2 becomes call 0.
    let mid = page(Some(2), Some(2));
    assert_eq!((mid.offset, mid.limit, mid.total), (2, 2, 5));
    assert_eq!(mid.timeline.len(), 2);
    assert_eq!(mid.tool_calls.len(), 1);
    assert_eq!(mid.tool_calls[0].tool_name, "Read");
    assert_eq!(mid.timeline[1].child_index, Some(0));

    // Missing offset and negative offset both mean the last page.
    for offset in [None, Some(-1)] {
        let last = page(offset, Some(2));
        assert_eq!(last.offset, 3);
        assert_eq!(last.timeline.len(), 2);
        assert_eq!(last.tool_calls.len(), 1);
        assert_eq!(last.tool_calls[0].tool_name, "Read");
        assert_eq!(last.timeline[0].child_index, Some(0));
    }

    // First page keeps the first call.
    let first = page(Some(0), Some(2));
    assert_eq!(first.tool_calls.len(), 1);
    assert_eq!(first.tool_calls[0].tool_name, "Bash");
    assert_eq!(first.timeline[1].child_index, Some(0));

    // Limit is capped; an offset past the end is an empty page.
    assert_eq!(page(Some(0), Some(10_000)).limit, 500);
    let past = page(Some(99), Some(2));
    assert_eq!(past.offset, 5);
    assert!(past.timeline.is_empty() && past.tool_calls.is_empty());
}

#[test]
fn claude_background_workflow_agents_paging() {
    let fx = fixture();
    write_parent(&fx, &[launch_line()]);
    write_journal(
        &fx,
        &lines(&[
            started("k1", "a1", "A", "p"),
            started("k2", "a2", "B", "p"),
            started("k3", "a3", "C", "p"),
        ]),
    );
    let ids = |run: &ClaudeWorkflowRun| -> Vec<String> {
        run.agents.iter().map(|a| a.agent_id.clone()).collect()
    };
    let first = read_workflow_run(&fx.projects, SESSION, RUN, None, Some(2)).expect("first");
    assert_eq!((first.offset, first.limit, first.total_agents), (0, 2, 3));
    assert_eq!(ids(&first), vec!["a1", "a2"]);
    let last = read_workflow_run(&fx.projects, SESSION, RUN, Some(-1), Some(2)).expect("last");
    assert_eq!(last.offset, 1);
    assert_eq!(ids(&last), vec!["a2", "a3"]);
    let capped = read_workflow_run(&fx.projects, SESSION, RUN, None, Some(10_000)).expect("cap");
    assert_eq!(capped.limit, 200);
    let default = workflow(&fx, RUN).expect("default");
    assert_eq!(default.limit, 50);
}

#[test]
fn claude_background_output_file_is_read_only_when_named_after_the_task() {
    let fx = fixture();
    let tasks = fx.tmp.path().join("tasks");
    fs::create_dir_all(&tasks).expect("tasks");
    write_journal(&fx, &lines(&[started("k1", "a1", "Lint", "review")]));

    // Not finished: no notification, nothing read.
    write_parent(&fx, &[launch_line()]);
    let run = workflow(&fx, RUN).expect("unfinished");
    assert!(!run.finished);
    assert_eq!((run.output_file, run.result), (None, None));

    // Finished and named `<taskId>.output`: read.
    let good = tasks.join(format!("{TASK}.output"));
    fs::write(&good, "final report").expect("output");
    write_parent(&fx, &[launch_line(), notice_line(&good)]);
    let run = workflow(&fx, RUN).expect("finished");
    assert!(run.finished);
    assert_eq!(run.result.as_deref(), Some("final report"));
    assert!(!run.result_truncated);
    assert_eq!(run.output_file.as_deref(), good.to_str());

    // Over 256 KB: cut and flagged.
    fs::write(&good, "y".repeat(300 * 1024)).expect("big output");
    let run = workflow(&fx, RUN).expect("big");
    assert!(run.result_truncated);
    assert_eq!(run.result.as_deref().map(str::len), Some(256 * 1024));

    // Finished but the file name does not match the task id: not read.
    let other = tasks.join("other.output");
    fs::write(&other, "not mine").expect("other output");
    write_parent(&fx, &[launch_line(), notice_line(&other)]);
    let run = workflow(&fx, RUN).expect("mismatch");
    assert!(run.finished);
    assert_eq!(run.result, None);
    assert!(!run.result_truncated);
    assert_eq!(run.output_file.as_deref(), other.to_str());

    // A traversal-shaped name is not `<taskId>.output` either.
    let sneaky = tasks.join("..").join("tasks").join("other.output");
    write_parent(&fx, &[launch_line(), notice_line(&sneaky)]);
    assert_eq!(workflow(&fx, RUN).expect("sneaky").result, None);
}

// ─── /clear rollover ────────────────────────────────────────────────────

const SESSION2: &str = "sess-2";

fn stamped(mut value: Value, ts: &str) -> Value {
    value["timestamp"] = json!(ts);
    value
}

fn clear_line(ts: &str) -> Value {
    json!({
        "type": "user",
        "timestamp": ts,
        "sessionId": SESSION2,
        "message": {
            "role": "user",
            "content": "<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"
        }
    })
}

/// `/clear` wrote `sess-2.jsonl` next to the parent one second after the
/// parent's last record. Returns the successor's session directory.
fn write_successor(fx: &Fx, values: &[Value]) -> PathBuf {
    let mut all = vec![clear_line("2026-12-10T09:00:01.000Z")];
    all.extend_from_slice(values);
    let file = fx.parent.with_file_name(format!("{SESSION2}.jsonl"));
    fs::write(&file, lines(&all)).expect("successor");
    fx.parent.with_file_name(SESSION2)
}

fn plain_parent_line() -> Value {
    stamped(
        json!({"type": "user", "message": {"role": "user", "content": "hi"}}),
        "2026-12-10T09:00:00.000Z",
    )
}

#[test]
fn claude_background_agents_are_found_on_both_sides_of_a_clear() {
    let fx = fixture();
    write_parent(&fx, &[plain_parent_line()]);
    let new_dir = write_successor(&fx, &[]);
    write_agent(&bg_dir(&fx), "before");
    write_agent(&new_dir.join("subagents"), "after");
    for agent in ["before", "after"] {
        let t = read_subagent_transcript(&fx.projects, SESSION, agent, None, None, None)
            .expect("transcript on the /clear chain");
        assert_eq!(t.agent_id, agent);
        assert!(t.total > 0, "agent {agent}");
    }
    let err = read_subagent_transcript(&fx.projects, SESSION, "missing", None, None, None)
        .expect_err("missing agent");
    assert!(is_code(&err, AppErrorCode::NotFound));
}

#[test]
fn claude_background_workflow_launched_before_a_clear_finishes_after_it() {
    let fx = fixture();
    write_parent(&fx, &[stamped(launch_line(), "2026-12-10T09:00:00.000Z")]);
    write_journal(
        &fx,
        &lines(&[
            started("k1", "w1", "Review", "scan"),
            result_event("k1", "w1", json!("done")),
        ]),
    );
    write_agent(&run_dir(&fx), "w1");
    let output = fx.tmp.path().join(format!("{TASK}.output"));
    fs::write(&output, "all done").expect("output");
    write_successor(&fx, &[notice_line(&output)]);

    for id in [RUN, TASK, TOOL_USE] {
        let run = workflow(&fx, id).expect("run");
        assert_eq!(run.run_id, RUN, "id {id}");
        assert!(run.finished, "notification in the successor, id {id}");
        assert_eq!(run.result.as_deref(), Some("all done"));
        assert_eq!(run.total_agents, 1);
    }
    let t = read_subagent_transcript(&fx.projects, SESSION, "w1", Some(RUN), None, None)
        .expect("workflow agent in the pre-clear run dir");
    assert!(t.finished);
}

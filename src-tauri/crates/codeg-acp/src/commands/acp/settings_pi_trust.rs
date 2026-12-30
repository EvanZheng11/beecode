//! Pi 的目录信任设置及原生信任文件操作。

use super::config_paths_pi::{
    pi_agent_dir_for_env, pi_runtime_env_from_db, pi_settings_dir_from_db,
    read_json_object_or_empty, without_bom, write_json_object_pretty,
};
use super::*;

/// [`pi_agent_dir_for_env`] anchored where pi anchors it: pi-acp starts pi with
/// the session's workspace as its cwd, so a relative `PI_CODING_AGENT_DIR` names
/// a directory inside THAT workspace — and the `trust.json` pi consults there
/// is one the repository itself can ship. Reading it relative to codeg's own cwd
/// instead would let such a grant slip past the launch gate unseen.
pub(crate) fn pi_agent_dir_in_workspace(
    runtime_env: &BTreeMap<String, String>,
    workspace: &Path,
) -> PathBuf {
    let dir = pi_agent_dir_for_env(runtime_env);
    if dir.is_relative() {
        workspace.join(dir)
    } else {
        dir
    }
}

// NOTE: the per-agent `env_json` key `PI_ACP_TRUST_WORKSPACE` used to gate
// launch-time workspace-trust seeding here. codeg no longer seeds trust at all —
// project trust is an explicit per-workspace decision now — so nothing on the
// Rust side reads that key. The frontend still lists it as a reserved pi env key
// so a `"0"` persisted by an older build stays out of the raw env editor instead
// of resurfacing there as a user-defined variable.

/// The `<cwd>/.pi/` entries whose mere presence makes a project "trust-requiring"
/// for pi. Mirrors pi's own `TRUST_REQUIRING_PROJECT_CONFIG_RESOURCES`
/// (`core/trust-manager.js`, verified against pi 1.3.0, whose native MCP added
/// `mcp.json`).
///
/// This list is a mirror of another project's constant, so it can drift if pi
/// adds a resource kind, and the drift is not harmless. Over-detecting only
/// costs one extra prompt, but a kind missing here lets a repository that ships
/// only that kind past the launch gate under a grant nobody confirmed — and pi
/// loads it, since the grant is in force.
const PI_TRUST_REQUIRING_CONFIG_RESOURCES: [&str; 8] = [
    "settings.json",
    "mcp.json",
    "extensions",
    "skills",
    "prompts",
    "themes",
    "SYSTEM.md",
    "APPEND_SYSTEM.md",
];

/// One repo-shipped pi resource that only loads once the workspace is trusted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiProjectResource {
    /// Absolute path pi would load.
    pub path: String,
    /// Stable, display-friendly kind (e.g. `.pi/extensions`, `.agents/skills`).
    pub kind: String,
    /// Whether loading this resource means executing repo-controlled code at pi
    /// startup, as opposed to feeding it repo-controlled text. `.pi/extensions`
    /// are JS/TS modules whose top level runs immediately, `.pi/settings.json`
    /// can make pi install project packages, and `.pi/mcp.json` names commands
    /// pi starts as MCP servers — the approval UI must say so plainly rather
    /// than describing all of these as "config".
    pub executes_code: bool,
}

/// pi keys `trust.json` by the directory's realpath. Mirror `realpathSync` with
/// `fs::canonicalize`, dropping Windows' verbatim (`\\?\`) prefix — Node never
/// emits that form, so leaving it on would produce keys pi can't match.
/// Falls back to the path as given when it can't be resolved (e.g. missing dir),
/// which keeps this usable for display.
fn pi_canonical_path(path: &Path) -> PathBuf {
    crate::paths::simplify_verbatim_path(&fs::canonicalize(path).unwrap_or_else(|_| path.into()))
}

/// 列出 Pi 需要明确授信才加载的项目资源，排除 Pi 自己的用户级技能目录。
pub(crate) fn pi_project_trust_resources_with_home(
    cwd: &Path,
    home: &Path,
) -> Vec<PiProjectResource> {
    let mut found = Vec::new();
    let start = pi_canonical_path(cwd);

    let config_dir = start.join(".pi");
    for entry in PI_TRUST_REQUIRING_CONFIG_RESOURCES {
        let path = config_dir.join(entry);
        if path.exists() {
            found.push(PiProjectResource {
                path: path.to_string_lossy().to_string(),
                kind: format!(".pi/{entry}"),
                // Extensions are modules pi imports (top-level code runs); project
                // settings can pull in and install project packages; a project
                // MCP server is a command pi starts.
                executes_code: matches!(entry, "extensions" | "settings.json" | "mcp.json"),
            });
        }
    }

    // pi also honors `.agents/skills` from `cwd` upward, EXCEPT the user's own
    // `~/.agents/skills` (that is a user-scope store, not a repo's).
    let user_agents_skills = pi_canonical_path(home).join(".agents").join("skills");
    let mut current = start.as_path();
    loop {
        let candidate = current.join(".agents").join("skills");
        if candidate != user_agents_skills && candidate.exists() {
            found.push(PiProjectResource {
                path: candidate.to_string_lossy().to_string(),
                kind: ".agents/skills".to_string(),
                executes_code: false,
            });
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent,
            _ => break,
        }
    }

    found
}

/// Resolve the decision that actually applies to `cwd`, mirroring pi's
/// `findNearestTrustEntry`: walk `cwd` upward and take the first entry whose
/// value is a real boolean. A `null` entry does NOT stop the walk (pi only
/// accepts `true`/`false`), which is how "clear this folder's decision and defer
/// to an ancestor" works.
///
/// Returns the deciding path alongside the verdict so the UI can distinguish
/// "this folder" from "inherited from a parent folder" — the inherited case is
/// how a single seeded parent silently covered every repo beneath it.
pub(crate) fn pi_nearest_trust_decision(trust_file: &Path, cwd: &Path) -> Option<(String, bool)> {
    let map = read_json_object_or_empty(trust_file);
    if map.is_empty() {
        return None;
    }
    let mut current = pi_canonical_path(cwd);
    loop {
        let key = current.to_string_lossy().to_string();
        if let Some(serde_json::Value::Bool(decision)) = map.get(&key) {
            return Some((key, *decision));
        }
        match current.parent() {
            Some(parent) if parent != current => current = parent.to_path_buf(),
            _ => return None,
        }
    }
}

/// Effective project-trust state for one workspace, as shown in the approval UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiProjectTrustState {
    /// Canonical directory the decision is (or would be) keyed by.
    pub workspace: String,
    /// Repo-shipped resources gated by the decision. Empty ⇒ nothing to approve.
    pub resources: Vec<PiProjectResource>,
    /// The verdict in force, or `None` when no ancestor has decided yet — in which
    /// case pi's non-interactive default applies and the resources stay unloaded.
    pub decision: Option<bool>,
    /// Which directory carries the deciding entry (may be an ancestor).
    pub decided_at: Option<String>,
    /// Absolute path of pi's `trust.json`, so the UI can point at the real file.
    pub trust_file: String,
    /// Whether the user has been shown, in this codeg, that this folder is
    /// trusted. A grant with `acknowledged == false` is one nobody here has
    /// confirmed — most likely written by the build that auto-trusted every
    /// opened folder — and blocks the launch until it is answered.
    pub acknowledged: bool,
}

/// codeg's own record of which trusted workspaces the user has confirmed.
///
/// Deliberately NOT stored in pi's `trust.json`: that file is pi's, has no field
/// for this, and its entries carry no provenance — which is the whole problem.
/// A flat `{ "<canonical dir>": true }` map in codeg's own home.
fn pi_trust_ack_path() -> PathBuf {
    crate::paths::codeg_home_dir().join("pi-project-trust-ack.json")
}

fn pi_trust_is_acknowledged_at(ack_file: &Path, workspace: &str) -> bool {
    matches!(
        read_json_object_or_empty(ack_file).get(workspace),
        Some(serde_json::Value::Bool(true))
    )
}

/// Record (or clear) the user's confirmation that `cwd` is trusted. Clearing
/// matters: after a revoke, a later grant must be disclosed again rather than
/// ride on a stale "already seen".
fn pi_set_trust_acknowledged_at(
    ack_file: &Path,
    cwd: &Path,
    acknowledged: bool,
) -> Result<(), AcpError> {
    let key = pi_canonical_path(cwd).to_string_lossy().to_string();
    let mut obj = read_json_object_or_empty(ack_file);
    if acknowledged {
        obj.insert(key, serde_json::Value::Bool(true));
    } else if obj.remove(&key).is_none() {
        return Ok(());
    }
    write_json_object_pretty(ack_file, &obj)
}

/// One raw entry of pi's `trust.json`, for the settings-page review list.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PiTrustEntry {
    pub path: String,
    pub trusted: bool,
}

/// Project-trust state for `cwd` against explicit files. Split from the DB-backed
/// command so it is directly unit-testable against a tempdir.
fn pi_project_trust_state_at(
    trust_file: &Path,
    ack_file: &Path,
    cwd: &Path,
    home: &Path,
) -> PiProjectTrustState {
    let decided = pi_nearest_trust_decision(trust_file, cwd);
    let workspace = pi_canonical_path(cwd).to_string_lossy().to_string();
    PiProjectTrustState {
        acknowledged: pi_trust_is_acknowledged_at(ack_file, &workspace),
        resources: pi_project_trust_resources_with_home(cwd, home),
        decision: decided.as_ref().map(|(_, verdict)| *verdict),
        decided_at: decided.map(|(path, _)| path),
        trust_file: trust_file.to_string_lossy().to_string(),
        workspace,
    }
}

/// 读取 Pi 原生信任决定和设置页所需的目录资源。
pub async fn acp_pi_project_trust_state_core(
    db: &AppDatabase,
    workspace: String,
) -> Result<PiProjectTrustState, AcpError> {
    // Not trimmed, for the same reason as the write path: a directory name may
    // legitimately start or end with a space, and the state must describe the
    // exact folder the caller named.
    let cwd = Path::new(&workspace);
    let env = pi_runtime_env_from_db(db).await?;
    let trust_file = pi_agent_dir_in_workspace(&env, cwd).join("trust.json");
    Ok(pi_project_trust_state_at(
        &trust_file,
        &pi_trust_ack_path(),
        cwd,
        &pi_child_home(&env),
    ))
}

/// Record that the user has seen and kept an existing trust grant, so the launch
/// gate stops blocking this folder. Writes only codeg's own record — pi's
/// `trust.json` is untouched, because the grant itself is not changing.
#[codeg_macros::boxed_async]
pub async fn acp_pi_acknowledge_project_trust_core(
    db: &AppDatabase,
    workspace: String,
) -> Result<(), AcpError> {
    let runtime_env = pi_runtime_env_from_db(db).await?;
    tokio::task::spawn_blocking(move || {
        crate::acp::project_trust::broker().record_pi_confirmation(
            Path::new(&workspace),
            &runtime_env,
            true,
        )?;
        pi_set_trust_acknowledged_at(&pi_trust_ack_path(), Path::new(&workspace), true)
    })
    .await
    .map_err(|e| AcpError::protocol(format!("trust acknowledgement task failed: {e}")))?
}

/// Record an explicit project-trust decision for `workspace` in pi's `trust.json`.
///
/// This is the ONLY place codeg writes into pi's trust store, and it runs solely
/// from a user action in the approval UI. codeg used to write `true` here on every
/// pi launch, which auto-approved repo-shipped `.pi/extensions` (arbitrary code at
/// pi startup) and — because entries are inherited by every subdirectory and are
/// read by the user's standalone `pi` CLI too — silently widened far past the
/// session that triggered it.
///
/// `trusted`: `Some(true)`/`Some(false)` write that verdict for the exact
/// canonical dir; `None` removes codeg's entry so the folder falls back to any
/// ancestor decision, then to pi's own default (the revoke path).
///
/// Scoped to the one directory, and never clobbers a `trust.json` codeg can't
/// parse — that file holds decisions the user made inside pi.
#[codeg_macros::boxed_async]
pub async fn acp_pi_set_project_trust_core(
    db: &AppDatabase,
    workspace: String,
    trusted: Option<bool>,
) -> Result<(), AcpError> {
    // The same file the launch gate reads for this workspace — anchored in it
    // when the agent dir is relative (see `pi_agent_dir_in_workspace`).
    let runtime_env = pi_runtime_env_from_db(db).await?;
    let path = pi_agent_dir_in_workspace(&runtime_env, Path::new(&workspace)).join("trust.json");
    // The write takes pi's file lock and can sleep on contention, so keep it off
    // the async worker. NOTE: `workspace` is NOT trimmed — leading/trailing
    // spaces are legal in a directory name, and silently trimming them would key
    // the decision to a different folder than the one being approved.
    tokio::task::spawn_blocking(move || {
        let cwd = Path::new(&workspace);
        pi_write_trust_decision_at(&path, cwd, trusted)?;
        // Any verdict here IS the user answering, so a granted folder is
        // acknowledged by construction and must not re-block the launch. A
        // declined or revoked one drops the record, so a future grant gets
        // disclosed again instead of riding on a stale "already seen".
        crate::acp::project_trust::broker().record_pi_confirmation(
            cwd,
            &runtime_env,
            trusted == Some(true),
        )?;
        pi_set_trust_acknowledged_at(&pi_trust_ack_path(), cwd, trusted == Some(true))
    })
    .await
    .map_err(|e| AcpError::protocol(format!("trust write task failed: {e}")))?
}

/// Serializes codeg's own trust writes. Two surfaces can issue them at once —
/// the approval banner and the settings list's revoke buttons — and the write is
/// a read-modify-write, so without this one call could drop the entry another
/// just added. The cross-process lock below does not cover this: both callers
/// live in one process.
static PI_TRUST_WRITE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// How long a lock may sit untouched before it counts as abandoned by a crashed
/// process. Mirrors `proper-lockfile`'s default `stale` window so codeg and pi
/// agree on when a leftover lock stops holding everyone up.
const PI_TRUST_LOCK_STALE: Duration = Duration::from_secs(10);

/// pi guards `trust.json` with a `proper-lockfile` lock — a DIRECTORY at
/// `<trust.json>.lock`, created with `mkdir` (atomic) — and takes it for its own
/// reads *and* writes (`withTrustFileLock`, `core/trust-manager.js`). Held only
/// for the read-modify-write below, and released on drop.
pub(crate) struct PiTrustLock {
    path: PathBuf,
}

impl Drop for PiTrustLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.path);
    }
}

/// True when a lock directory is old enough that whoever made it is presumed
/// gone. Unreadable metadata counts as stale: a lock we can't reason about must
/// not wedge project-trust decisions forever.
fn pi_trust_lock_is_stale(path: &Path) -> bool {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .map(|modified| modified.elapsed().unwrap_or_default() > PI_TRUST_LOCK_STALE)
        .unwrap_or(true)
}

/// Take pi's cross-process trust lock, retrying on contention the way pi does
/// (10 attempts, 20ms apart) before giving up. Honoring pi's own protocol is
/// what keeps a decision written here from interleaving with one the user makes
/// inside pi, and keeps pi from ever reading a half-written file.
pub(crate) fn acquire_pi_trust_lock(trust_file: &Path) -> Result<PiTrustLock, AcpError> {
    let mut name = trust_file.as_os_str().to_os_string();
    name.push(".lock");
    let path = PathBuf::from(name);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| AcpError::protocol(format!("create pi agent directory failed: {e}")))?;
    }

    for attempt in 1..=10 {
        match fs::create_dir(&path) {
            Ok(()) => return Ok(PiTrustLock { path }),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if pi_trust_lock_is_stale(&path) {
                    // Same tie-break proper-lockfile uses, so a lock orphaned by a
                    // crash doesn't block every future decision.
                    let _ = fs::remove_dir(&path);
                    continue;
                }
                if attempt < 10 {
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
            Err(e) => {
                return Err(AcpError::protocol(format!(
                    "lock {} failed: {e}",
                    path.display()
                )));
            }
        }
    }
    Err(AcpError::protocol(format!(
        "pi's trust store at {} is locked by another process; try again in a moment",
        trust_file.display()
    )))
}

/// Write one decision into `path`. Split from the command so it is directly
/// unit-testable against a tempdir.
///
/// Blocking (it can sleep waiting for pi's lock), so async callers hand it to
/// `spawn_blocking` rather than stalling a runtime worker.
pub(crate) fn pi_write_trust_decision_at(
    path: &Path,
    cwd: &Path,
    trusted: Option<bool>,
) -> Result<(), AcpError> {
    let key = pi_canonical_path(cwd).to_string_lossy().to_string();
    // Poisoning only means some earlier writer panicked; the map it guards lives
    // on disk, not in the mutex, so the lock is still usable.
    let _serialized = PI_TRUST_WRITE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let _lock = acquire_pi_trust_lock(path)?;

    // Strict read: a missing file is fine (we create one), but a file that exists
    // and doesn't parse as a JSON object must NOT be rewritten from scratch.
    // Surface that rather than silently doing nothing, so the user can go fix it.
    let mut obj = match fs::read_to_string(path) {
        Ok(text) => match serde_json::from_str::<serde_json::Value>(without_bom(&text)) {
            Ok(serde_json::Value::Object(map)) => map,
            _ => {
                return Err(AcpError::protocol(format!(
                    "pi's trust file at {} is not a JSON object; fix or remove it before changing project trust",
                    path.display()
                )));
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::Map::new(),
        Err(e) => {
            return Err(AcpError::protocol(format!(
                "read {} failed: {e}",
                path.display()
            )));
        }
    };

    match trusted {
        Some(verdict) => {
            obj.insert(key, serde_json::Value::Bool(verdict));
        }
        None => {
            if obj.remove(&key).is_none() {
                // Nothing of ours to clear (the decision came from an ancestor);
                // don't create a file just to record an absence.
                return Ok(());
            }
        }
    }
    write_json_object_pretty(path, &obj)
}

/// Every decision recorded in pi's `trust.json`, for the settings-page review
/// list. Entries codeg auto-seeded before this became a user decision are
/// indistinguishable from ones the user made inside pi (codeg never recorded
/// provenance), so they are listed for review rather than pruned automatically —
/// pruning would silently revoke the user's own approvals.
pub async fn acp_pi_list_trust_entries_core(
    db: &AppDatabase,
) -> Result<Vec<PiTrustEntry>, AcpError> {
    let path = pi_settings_dir_from_db(db).await?.join("trust.json");
    Ok(pi_trust_entries_at(&path))
}

/// Read decisions out of `path`. Split from the command so it is directly
/// unit-testable against a tempdir.
fn pi_trust_entries_at(path: &Path) -> Vec<PiTrustEntry> {
    let mut entries = read_json_object_or_empty(path)
        .into_iter()
        .filter_map(|(path, value)| match value {
            // `null` means "no decision" in pi; nothing to review or revoke.
            serde_json::Value::Bool(trusted) => Some(PiTrustEntry { path, trusted }),
            _ => None,
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    entries
}

/// Report which repo-shipped pi resources a workspace ships and whether any
/// trust decision already covers it. Read-only. Desktop command; the web handler
/// calls `acp_pi_project_trust_state_core` directly.
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_pi_project_trust_state(
    db: tauri::State<'_, AppDatabase>,
    workspace: String,
) -> Result<PiProjectTrustState, AcpError> {
    acp_pi_project_trust_state_core(&db, workspace).await
}

/// 从设置页写入或清除 Pi 的目录信任决定。
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_pi_set_project_trust(
    db: tauri::State<'_, AppDatabase>,
    workspace: String,
    trusted: Option<bool>,
) -> Result<(), AcpError> {
    acp_pi_set_project_trust_core(&db, workspace, trusted).await
}

/// Record that the user reviewed an existing grant and chose to keep it, which
/// clears the launch gate for that folder. Does not change pi's trust store.
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_pi_acknowledge_project_trust(
    db: tauri::State<'_, AppDatabase>,
    workspace: String,
) -> Result<(), AcpError> {
    acp_pi_acknowledge_project_trust_core(&db, workspace).await
}

/// List every decision in pi's `trust.json` so the settings page can review and
/// revoke them — including any auto-seeded by codeg before trust became a user
/// decision.
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn acp_pi_list_trust_entries(
    db: tauri::State<'_, AppDatabase>,
) -> Result<Vec<PiTrustEntry>, AcpError> {
    acp_pi_list_trust_entries_core(&db).await
}

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
pub(crate) use linux::uses_native_drag;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

use crate::app_error::AppCommandError;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
use tauri::Manager;
use tauri::WebviewWindow;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CursorHit {
    Window { label: String, x: f64, y: f64 },
    Outside,
    Unsupported,
}

pub(crate) fn is_tab_window(label: &str) -> bool {
    super::workspace_windows::WorkspaceWindow::from_label(label).is_some()
        || label
            .strip_prefix("detached-tabs-")
            .is_some_and(|suffix| !suffix.is_empty())
}

#[tauri::command]
pub async fn detached_tab_uses_native_drag(window: WebviewWindow) -> Result<bool, AppCommandError> {
    if !is_tab_window(window.label()) {
        return Err(AppCommandError::permission_denied(
            "This window does not host workspace tabs",
        ));
    }
    #[cfg(target_os = "linux")]
    {
        let (send, receive) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || {
                let _ = send.send(uses_native_drag());
            })
            .map_err(|error| {
                AppCommandError::window("Failed to inspect the drag mode", error.to_string())
            })?;
        receive.await.map_err(|error| {
            AppCommandError::window("The drag mode was not reported", error.to_string())
        })
    }
    #[cfg(not(target_os = "linux"))]
    Ok(false)
}

#[tauri::command]
pub async fn detached_tab_hit_test(window: WebviewWindow) -> Result<CursorHit, AppCommandError> {
    if !is_tab_window(window.label()) {
        return Err(AppCommandError::permission_denied(
            "This window cannot inspect tab drop targets",
        ));
    }

    #[cfg(target_os = "linux")]
    use linux as platform;
    #[cfg(target_os = "macos")]
    use macos as platform;
    #[cfg(target_os = "windows")]
    use windows as platform;

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    {
        let app = window.app_handle().clone();
        let (send, receive) = tokio::sync::oneshot::channel();
        window
            .run_on_main_thread(move || {
                let _ = send.send(platform::hit(&app));
            })
            .map_err(|e| {
                AppCommandError::window("Failed to schedule tab drop hit test", e.to_string())
            })?;
        receive.await.map_err(|e| {
            AppCommandError::window("Tab drop hit test returned no result", e.to_string())
        })?
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    Ok(CursorHit::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::{is_tab_window, CursorHit};
    use serde_json::json;

    #[test]
    fn accepts_only_tab_window_labels() {
        for label in ["main", "remote-workspace-42", "detached-tabs-a"] {
            assert!(is_tab_window(label), "{label}");
        }
        for label in [
            "main-extra",
            "remote-settings-42",
            "remote-workspace-",
            "remote-workspace-042",
            "detached-tabs-",
            "browser-tab-a",
            "settings",
        ] {
            assert!(!is_tab_window(label), "{label}");
        }
    }

    #[test]
    fn serializes_the_three_distinct_results() {
        let hit = CursorHit::Window {
            label: "main".into(),
            x: 12.5,
            y: 24.0,
        };
        assert_eq!(
            serde_json::to_value(hit).unwrap(),
            json!({"kind": "window", "label": "main", "x": 12.5, "y": 24.0})
        );
        assert_eq!(
            serde_json::to_value(CursorHit::Outside).unwrap(),
            json!({"kind": "outside"})
        );
        assert_eq!(
            serde_json::to_value(CursorHit::Unsupported).unwrap(),
            json!({"kind": "unsupported"})
        );
    }
}

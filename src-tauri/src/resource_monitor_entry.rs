pub mod http {
    use crate::app_error::AppCommandError;
    use crate::app_state::AppState;
    use axum::{extract::Extension, Json};
    use codeg_acp::resource_monitor::*;
    use std::sync::Arc;

    pub async fn settings(Extension(state): Extension<Arc<AppState>>) -> Json<Settings> {
        Json(get_settings(&state.db.conn).await)
    }
    pub async fn enabled(
        Extension(state): Extension<Arc<AppState>>,
        Json(params): Json<Settings>,
    ) -> Result<Json<Settings>, AppCommandError> {
        set_enabled(&state.db.conn, params.enabled).await.map(Json)
    }
    pub async fn snapshot(
        Extension(state): Extension<Arc<AppState>>,
    ) -> Result<Json<Snapshot>, AppCommandError> {
        get_snapshot(&state.db.conn).await.map(Json)
    }
    pub async fn optimize() -> Result<Json<OptimizeResult>, AppCommandError> {
        codeg_acp::resource_monitor::optimize().await.map(Json)
    }
    pub async fn action(
        Extension(state): Extension<Arc<AppState>>,
        Json(params): Json<ActionParams>,
    ) -> Result<Json<()>, AppCommandError> {
        let settings = loaded_settings(&state.db.conn).await;
        if !settings.as_ref().unwrap().enabled {
            return Err(AppCommandError::permission_denied("资源监控未开启"));
        }
        tokio::task::spawn_blocking(move || process_action(params))
            .await
            .map_err(|_| AppCommandError::task_execution_failed("进程控制任务失败"))??;
        Ok(Json(()))
    }
}

#[cfg(feature = "tauri-runtime")]
mod desktop {
    use crate::app_error::AppCommandError;
    use crate::db::AppDatabase;
    use codeg_acp::resource_monitor::*;

    #[tauri::command]
    pub async fn get_resource_monitor_settings(
        db: tauri::State<'_, AppDatabase>,
    ) -> Result<Settings, AppCommandError> {
        Ok(get_settings(&db.conn).await)
    }
    #[tauri::command]
    pub async fn set_resource_monitor_enabled(
        db: tauri::State<'_, AppDatabase>,
        enabled: bool,
    ) -> Result<Settings, AppCommandError> {
        set_enabled(&db.conn, enabled).await
    }
    #[tauri::command]
    pub async fn get_resource_monitor_snapshot(
        db: tauri::State<'_, AppDatabase>,
    ) -> Result<Snapshot, AppCommandError> {
        get_snapshot(&db.conn).await
    }
    #[tauri::command]
    pub async fn resource_monitor_optimize() -> Result<OptimizeResult, AppCommandError> {
        optimize().await
    }
    #[tauri::command]
    pub async fn resource_monitor_process_action(
        db: tauri::State<'_, AppDatabase>,
        pid: u32,
        start_time: u64,
        action: Action,
    ) -> Result<(), AppCommandError> {
        let settings = loaded_settings(&db.conn).await;
        if !settings.as_ref().unwrap().enabled {
            return Err(AppCommandError::permission_denied("资源监控未开启"));
        }
        tokio::task::spawn_blocking(move || {
            process_action(ActionParams {
                pid,
                start_time,
                action,
            })
        })
        .await
        .map_err(|_| AppCommandError::task_execution_failed("进程控制任务失败"))?
    }
}

#[cfg(feature = "tauri-runtime")]
pub use desktop::*;

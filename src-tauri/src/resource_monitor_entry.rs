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

#[cfg(test)]
mod http_tests {
    #[cfg(target_os = "linux")]
    struct Sleeper(std::process::Child);
    #[cfg(target_os = "linux")]
    impl Drop for Sleeper {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    /// The resource monitor's HTTP routes: auth, the default-off settings,
    /// and that an action is refused while the monitor is disabled.
    #[tokio::test]
    async fn http_routes_require_auth_and_respect_the_enabled_switch() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        crate::resource_monitor::set_enabled(&db.conn, false).await.unwrap();
        let data = tempfile::tempdir().unwrap();
        let assets = tempfile::tempdir().unwrap();
        let state = std::sync::Arc::new(crate::app_state::AppState::new_for_test(
            db,
            data.path().into(),
        ));
        let router = crate::web::router::build_router(
            state,
            "monitor-test".into(),
            assets.path().into(),
            std::sync::Arc::new(crate::web::shutdown::ShutdownSignal::new()),
        );
        let server = axum_test::TestServer::new(router).unwrap();
        assert_eq!(
            server
                .get("/api/resource-monitor/settings")
                .await
                .status_code(),
            401
        );
        let settings = server
            .get("/api/resource-monitor/settings")
            .add_header("authorization", "Bearer monitor-test")
            .await;
        assert_eq!(settings.json::<serde_json::Value>()["enabled"], false);
        let saved = server
            .put("/api/resource-monitor/settings")
            .add_header("authorization", "Bearer monitor-test")
            .json(&serde_json::json!({"enabled":false}))
            .await;
        assert_eq!(saved.status_code(), 200);
        let snapshot = server
            .get("/api/resource-monitor/snapshot")
            .add_header("authorization", "Bearer monitor-test")
            .await;
        assert_eq!(snapshot.json::<serde_json::Value>()["sampledAt"], 0);
        let denied = server
            .post("/api/resource-monitor/action")
            .add_header("authorization", "Bearer monitor-test")
            .json(&serde_json::json!({"pid":u32::MAX,"startTime":1,"action":"kill"}))
            .await;
        assert_eq!(denied.status_code(), 403);
        #[cfg(target_os = "linux")]
        {
            let mut child = Sleeper(
                std::process::Command::new("/bin/sleep")
                    .arg("60")
                    .stdin(std::process::Stdio::null())
                    .spawn()
                    .unwrap(),
            );
            let pid = child.0.id();
            let start = codeg_computer_helper::procinfo::process_start(pid).unwrap();
            crate::resource_monitor::register_spawn(pid, "service", Some("HTTP 合成测试".into()));
            let request = serde_json::json!({"pid":pid,"startTime":start,"action":"kill"});
            // 即使已登记进程，关闭时也不能绕过界面直接控制。
            let disabled = server
                .post("/api/resource-monitor/action")
                .add_header("authorization", "Bearer monitor-test")
                .json(&request)
                .await;
            assert_eq!(disabled.status_code(), 403);
            assert!(child.0.try_wait().unwrap().is_none());
            server
                .put("/api/resource-monitor/settings")
                .add_header("authorization", "Bearer monitor-test")
                .json(&serde_json::json!({"enabled":true}))
                .await
                .assert_status_ok();
            let success = server
                .post("/api/resource-monitor/action")
                .add_header("authorization", "Bearer monitor-test")
                .json(&request)
                .await;
            success.assert_status_ok();
            assert_eq!(success.json::<serde_json::Value>(), serde_json::Value::Null);
            assert!(!child.0.wait().unwrap().success());
            server
                .put("/api/resource-monitor/settings")
                .add_header("authorization", "Bearer monitor-test")
                .json(&serde_json::json!({"enabled":false}))
                .await
                .assert_status_ok();
        }
    }
}

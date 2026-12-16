//! 只通过 scripts/test-computer-x11.sh 在隔离显示器中运行。
#![cfg(target_os = "linux")]

use codeg_lib::acp::computer_tools::{
    ComputerBatchRequest, ComputerToolAccess, ComputerToolsConfig, ComputerToolsRuntimeConfig,
    ComputerWindowsOutcome, SnapshotRequest,
};
use codeg_lib::acp::InternalEventBus;
use codeg_lib::commands::computer::{
    computer_share_screen_core, computer_share_window_core, ComputerHost, ComputerService,
    McpComputerTools,
};
use codeg_lib::computer::agent::GrantLevel;
use codeg_lib::computer::types::{ActDelivery, ActEffect, ComputerActRequest, ElementTarget};
use codeg_lib::web::event_bridge::{EventEmitter, WebEventBroadcaster};
use std::{process::Command, sync::Arc, time::Instant};

fn active_window() -> String {
    let result = Command::new("xdotool")
        .arg("getactivewindow")
        .output()
        .unwrap();
    assert!(result.status.success());
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

// 服务启动后由异步任务打开 Helper，只等待该初始状态。
async fn first_listing(tools: &McpComputerTools, pid: Option<u32>) -> ComputerWindowsOutcome {
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let list = tools.list_windows(pid).await;
            if list.error.is_none()
                || !list
                    .note
                    .as_deref()
                    .is_some_and(|s| s.contains("switched off"))
            {
                break list;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("电脑服务未就绪")
}

#[tokio::test]
#[ignore = "只在 scripts/test-computer-x11.sh 创建的私有 Xvfb 上点击"]
async fn entire_screen_x11() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use codeg_lib::computer::types::{AgentTarget, PointTarget, WindowCapture};

    assert!(std::env::var("CODEG_VIRTUAL_XVFB_PID").is_ok());
    let front = std::env::var("BEECODE_TEST_FRONT_ID").unwrap();
    let private = std::env::var("BEECODE_TEST_PRIVATE_ID").unwrap();
    let center = |id: &str| {
        let output = Command::new("xdotool")
            .args(["getwindowgeometry", "--shell", id])
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        let number = |prefix: &str| {
            text.lines()
                .find_map(|line| line.strip_prefix(prefix))
                .unwrap()
                .parse::<u32>()
                .unwrap()
        };
        (
            number("X=") + number("WIDTH=") / 2,
            number("Y=") + number("HEIGHT=") / 2,
        )
    };
    let (left, right) = (center(&front), center(&private));
    assert_eq!(active_window(), private);
    let config = ComputerToolsRuntimeConfig::new();
    let mut settings = ComputerToolsConfig {
        enabled: true,
        allow_foreground: true,
        ..Default::default()
    };
    config.set(settings.clone()).await;
    let broadcaster = Arc::new(WebEventBroadcaster::new());
    let bus = Arc::new(InternalEventBus::new(Default::default()));
    let emitter = EventEmitter::web_only(broadcaster.clone(), bus);
    let service = ComputerService::start(
        ComputerHost::Server {
            broadcaster,
            emitter,
        },
        config.clone(),
    );
    let tools = McpComputerTools::new(service.clone());
    assert!(computer_share_screen_core(&service, GrantLevel::Read)
        .await
        .is_err());
    settings.screen_enabled = true;
    config.set(settings.clone()).await;
    assert!(tools.capture("d1", None).await.capture.is_none());
    let read = computer_share_screen_core(&service, GrantLevel::Read)
        .await
        .unwrap();
    assert_eq!(read.screen.unwrap().level, GrantLevel::Read);
    let windows = first_listing(&tools, None).await;
    assert_eq!(
        windows.screen.map(|s| s.target_id).as_deref(),
        Some("d1"),
        "{:?}",
        windows.note
    );
    let capture = |result: codeg_lib::acp::computer_tools::ComputerCaptureOutcome| {
        result
            .capture
            .unwrap_or_else(|| panic!("整屏截图失败：{:?}", result.note))
    };
    let click = |shot: &WindowCapture, (x, y): (u32, u32)| ComputerActRequest::Click {
        target: AgentTarget::Point(PointTarget {
            generation: shot.generation.clone(),
            x: f64::from(x) * f64::from(shot.width) / shot.window_bounds.width,
            y: f64::from(y) * f64::from(shot.height) / shot.window_bounds.height,
        }),
        button: Default::default(),
        count: 1,
        modifiers: Default::default(),
    };
    let pixel = |shot: &WindowCapture, (x, y): (u32, u32)| {
        let bytes = STANDARD.decode(&shot.data).unwrap();
        image::load_from_memory(&bytes)
            .unwrap()
            .to_rgb8()
            .get_pixel(x, y)
            .0
    };
    let full = capture(tools.capture("d1", None).await);
    assert_eq!((full.width, full.height), (1280, 1024));
    assert_ne!(pixel(&full, left), [24, 24, 27]);
    assert_ne!(pixel(&full, right), [24, 24, 27]);
    let denied = tools.act("d1", click(&full, left), None).await;
    assert_eq!(denied.error.as_deref(), Some("computer_control_required"));
    assert_eq!(active_window(), private);
    computer_share_screen_core(&service, GrantLevel::Control)
        .await
        .unwrap();
    let small = capture(tools.capture("d1", Some(640)).await);
    assert_eq!((small.width, small.height), (640, 512));
    assert!(tools
        .act("d1", click(&full, left), None)
        .await
        .action
        .is_none());
    let clicked = tools.act("d1", click(&small, left), None).await;
    assert!(clicked.action.is_some(), "{:?}", clicked.note);
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while active_window() != front {
            tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        }
    })
    .await
    .expect("缩放坐标点击没有到达目标窗口");
    settings.blocklist = vec!["xmessage".into()];
    config.set(settings.clone()).await;
    let masked = capture(tools.capture("d1", None).await);
    assert_eq!(pixel(&masked, right), [24, 24, 27]);
    assert_ne!(pixel(&masked, left), [24, 24, 27]);
    let blocked = tools.act("d1", click(&masked, right), None).await;
    assert!(blocked.action.is_none(), "不得点击被遮盖窗口");
    assert_eq!(active_window(), front);
    settings.screen_enabled = false;
    config.set(settings.clone()).await;
    assert!(tools.capture("d1", None).await.capture.is_none());
    assert!(tools
        .act("d1", click(&masked, left), None)
        .await
        .action
        .is_none());
    settings.screen_enabled = true;
    config.set(settings).await;
    computer_share_screen_core(&service, GrantLevel::Control)
        .await
        .unwrap();
    let masked = capture(tools.capture("d1", None).await);
    service.stop().await;
    assert!(tools.capture("d1", None).await.capture.is_none());
    assert!(tools
        .act("d1", click(&masked, left), None)
        .await
        .action
        .is_none());
    config.set(ComputerToolsConfig::default()).await;
}

#[tokio::test]
#[ignore = "需要独立的 Xvfb 和托盘测试应用"]
async fn tray_window_is_restored_once() {
    let pid: u32 = std::env::var("BEECODE_TEST_TRAY_PID")
        .unwrap()
        .parse()
        .unwrap();
    let count =
        std::path::PathBuf::from(std::env::var_os("CODEG_HOME").unwrap()).join("tray-activations");
    let config = ComputerToolsRuntimeConfig::new();
    let mut settings = ComputerToolsConfig {
        enabled: true,
        launch_enabled: true,
        allow_foreground: false,
        ..Default::default()
    };
    config.set(settings.clone()).await;
    let broadcaster = Arc::new(WebEventBroadcaster::new());
    let bus = Arc::new(InternalEventBus::new(Default::default()));
    let emitter = EventEmitter::web_only(broadcaster.clone(), bus);
    let service = ComputerService::start(
        ComputerHost::Server {
            broadcaster,
            emitter,
        },
        config.clone(),
    );
    let tools = McpComputerTools::new(service.clone());
    let app = tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            if let Some(entry) = tools
                .list_apps()
                .await
                .apps
                .into_iter()
                .find(|a| a.app.pid == pid && !a.app.key.is_empty())
            {
                break entry.app;
            }
            tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        }
    })
    .await
    .expect("未发现托盘测试应用");
    assert!(tools.list_windows(Some(pid)).await.windows.is_empty());
    let denied = tools.launch_app(None, Some(app.key.clone())).await;
    assert_eq!(
        denied.error.as_deref(),
        Some("computer_foreground_not_allowed")
    );
    assert!(!count.exists());
    settings.allow_foreground = true;
    settings.blocklist = vec![app.key.clone()];
    config.set(settings.clone()).await;
    let blocked = tools.launch_app(None, Some(app.key.clone())).await;
    assert_eq!(blocked.error.as_deref(), Some("computer_blocked"));
    assert!(!count.exists());
    settings.blocklist.clear();
    config.set(settings).await;
    let show = count.with_file_name("show-during-query");
    std::fs::write(&show, b"show").unwrap();
    let restored = tools.launch_app(None, Some(app.key.clone())).await;
    assert_eq!(
        restored.app.map(|a| a.pid),
        Some(pid),
        "{:?}",
        restored.note
    );
    assert!(!show.exists() && !count.exists());
    let hide = count.with_file_name("hide-window");
    std::fs::write(&hide, b"hide").unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while hide.exists()
            || tools
                .list_windows(Some(pid))
                .await
                .windows
                .iter()
                .any(|w| w.on_screen)
        {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("窗口未隐藏");
    for _ in 0..2 {
        let result = tools.launch_app(None, Some(app.key.clone())).await;
        assert_eq!(result.app.map(|a| a.pid), Some(pid), "{:?}", result.note);
        let windows = tools.list_windows(Some(pid)).await;
        assert!(windows
            .windows
            .iter()
            .any(|w| w.app.pid == pid && w.on_screen && w.level == GrantLevel::None));
        assert_eq!(std::fs::read_to_string(&count).unwrap(), "activate\n");
    }
    service.stop().await;
    config.set(ComputerToolsConfig::default()).await;
}

#[tokio::test]
#[ignore = "需要独立 Xvfb、测试输入框及已构建的 Helper"]
async fn real_background_batch() {
    let pid: u32 = std::env::var("BEECODE_TEST_TARGET_PID")
        .unwrap()
        .parse()
        .unwrap();
    let front = std::env::var("BEECODE_TEST_FRONT_ID").unwrap();
    assert_eq!(active_window(), front);
    let mut samples = [[0_u128; 10]; 2];
    let mut cold = samples;
    for round in 0..10 {
        for batch in [round % 2, 1 - round % 2] {
            let start = Instant::now();
            let config = ComputerToolsRuntimeConfig::new();
            config
                .set(ComputerToolsConfig {
                    enabled: true,
                    allow_foreground: false,
                    ..Default::default()
                })
                .await;
            let broadcaster = Arc::new(WebEventBroadcaster::new());
            let bus = Arc::new(InternalEventBus::new(Default::default()));
            let emitter = EventEmitter::web_only(broadcaster.clone(), bus);
            let service = ComputerService::start(
                ComputerHost::Server {
                    broadcaster,
                    emitter,
                },
                config.clone(),
            );
            let tools = McpComputerTools::new(service.clone());
            let list = first_listing(&tools, Some(pid)).await;
            let id = &list
                .windows
                .iter()
                .find(|w| w.app.pid == pid && w.on_screen)
                .unwrap_or_else(|| panic!("测试窗口不可用：{:?}", list.note))
                .target_id;
            computer_share_window_core(&service, id, GrantLevel::Control)
                .await
                .unwrap();
            let first = tools.snapshot(id, SnapshotRequest::default()).await;
            let snapshot = first.snapshot.unwrap_or_else(|| panic!("{:?}", first.note));
            let line = snapshot
                .tree
                .lines()
                .find(|line| line.contains("text box"))
                .unwrap();
            let index = line
                .split_once('[')
                .unwrap()
                .1
                .split_once(']')
                .unwrap()
                .0
                .parse()
                .unwrap();
            let target = ElementTarget {
                generation: snapshot.generation,
                index,
            };
            let prefix = format!("Test-{round}-{batch}");
            let actions: Vec<_> = (1..=5)
                .map(|step| ComputerActRequest::SetValue {
                    target: target.clone(),
                    value: format!("{prefix}-{step}"),
                })
                .collect();
            let warm = Instant::now();
            let (results, last) = if batch == 1 {
                let result = tools
                    .batch(
                        id,
                        ComputerBatchRequest {
                            actions,
                            delivery: Some(ActDelivery::Background),
                            return_state: true,
                        },
                    )
                    .await;
                assert_eq!(result.error, None, "{:?}", result.note);
                (result.results, result.snapshot.unwrap())
            } else {
                let mut results = Vec::new();
                for action in actions {
                    results.push(tools.act(id, action, Some(ActDelivery::Background)).await);
                }
                (
                    results,
                    tools.snapshot(id, SnapshotRequest::default()).await,
                )
            };
            samples[batch][round] = warm.elapsed().as_micros();
            cold[batch][round] = start.elapsed().as_micros();
            assert_eq!(results.len(), 5, "{results:?}");
            for result in results {
                let action = result.action.unwrap_or_else(|| panic!("{:?}", result.note));
                assert_eq!(action.effect, ActEffect::Confirmed);
                assert_eq!(action.delivery, ActDelivery::Background);
            }
            assert!(last.snapshot.unwrap().tree.contains(&format!("{prefix}-5")));
            assert_eq!(active_window(), front);
            service.stop().await;
            assert!(tools
                .snapshot(id, SnapshotRequest::default())
                .await
                .snapshot
                .is_none());
            config.set(ComputerToolsConfig::default()).await;
        }
    }
    for (label, sets) in [("cold", cold), ("warm", samples)] {
        for (batch, mut values) in sets.into_iter().enumerate() {
            values.sort_unstable();
            println!(
                "{label} batch={batch} n=10 median_us={} p95_us={}",
                (values[4] + values[5]) / 2,
                values[9]
            );
        }
    }
}

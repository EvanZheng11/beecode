use super::*;
use crate::acp::computer_tools::{ComputerBatchOutcome, ComputerBatchRequest};
use crate::computer::keys::Platform;
use crate::computer::types::{typing_pieces, ActEffect};

impl ComputerService {
    pub(super) async fn agent_batch(
        &self,
        target_id: &str,
        request: ComputerBatchRequest,
    ) -> ComputerBatchOutcome {
        if let Err(note) = request.validate(target_id) {
            return ComputerBatchOutcome::refused(target_id, ERROR_ACTION_FAILED, note);
        }

        // 排队前固定授权。即使排队期间又把同一窗口共享回来，旧批次也不能继续。
        let stop = self.stop_count();
        let Some(entry) = self.targets.get(target_id) else {
            return ComputerBatchOutcome::refused(
                target_id,
                ERROR_NO_SUCH_TARGET,
                no_such_target_note(target_id),
            );
        };
        if entry.grant.is_none() {
            return ComputerBatchOutcome::refused(
                target_id,
                ERROR_GRANT_REQUIRED,
                grant_required_note(target_id),
            );
        }
        let guard = LaterPress {
            stop,
            epoch: entry.epoch,
            until: None,
        };
        let mut batch = ComputerBatchOutcome {
            target_id: target_id.to_owned(),
            results: Vec::with_capacity(request.actions.len()),
            snapshot: None,
            error: None,
            note: None,
        };

        // 与单动作共用 turn，停止路径不取这把锁。禁止在锁内调用会再次取锁的入口。
        let turn = self.turn.lock().await;
        let platform = Platform::current();
        let typing_delivery = if platform == Platform::Mac {
            let config = self.config.snapshot().await;
            match preflight_typing(&request, &config, platform) {
                Ok(mode) => mode,
                Err(r) => return ComputerBatchOutcome::refused(target_id, r.slug, r.note),
            }
        } else {
            request.delivery
        };
        for action in request.actions {
            // 输入沿用整批预检时的模式；act_once 仍按当前设置逐步检查授权。
            let delivery = if matches!(action, ComputerActRequest::Type { .. }) {
                typing_delivery
            } else {
                request.delivery
            };
            let kind = ComputerAction::of(&action);
            let result = match self
                .act_once(&turn, target_id, &action, delivery, Some(guard))
                .await
            {
                Ok(press) => {
                    self.mark_press(&press, kind);
                    self.record(target_id, kind, ActivityOutcome::Done);
                    ComputerActOutcome::done(target_id, press.report(target_id, None))
                }
                Err(r) => {
                    self.record(target_id, kind, r.outcome);
                    ComputerActOutcome::refused(target_id, r.slug, r.note)
                }
            };
            let confirmed = result.action.as_ref().is_some_and(confirmed_action);
            batch.results.push(result);
            if !confirmed {
                break;
            }
        }

        // 只允许读取原授权下的结果。观察失败独立返回，不把已送达的输入当成失败重放。
        if request.return_state {
            batch.snapshot = Some(
                self.snapshot_locked(&turn, target_id, SnapshotRequest::default(), Some(guard))
                    .await,
            );
        }
        batch
    }
}

fn preflight_typing(
    request: &ComputerBatchRequest,
    config: &ComputerToolsConfig,
    platform: Platform,
) -> Result<Option<ActDelivery>, Refusal> {
    let mut typing_delivery = request.delivery;
    for (index, action) in request.actions.iter().enumerate() {
        if let ComputerActRequest::Type { text, .. } = action {
            let mode = delivery_on(action, request.delivery, config, platform)?;
            typing_pieces(text, platform, mode).map_err(|note| {
                Refusal::refused(ERROR_ACTION_FAILED, format!("Action {}: {note}", index + 1))
            })?;
            typing_delivery = Some(mode);
        }
    }
    Ok(typing_delivery)
}

fn confirmed_action(report: &ActReport) -> bool {
    report.effect == ActEffect::Confirmed && report.submitted != Some(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn batch_preflights_macos_typing_with_effective_delivery() {
        use ActDelivery::{Background, Foreground};
        let check = |platform,
                     requested: Option<ActDelivery>,
                     default_delivery,
                     allow_foreground,
                     text: String| {
            let target = serde_json::json!({ "generation": "3.8", "ref": 15 });
            let mut input = serde_json::json!({
                "actions": [
                    { "kind": "setValue", "target": target, "value": "first" },
                    { "kind": "type", "target": target, "text": text }
                ]
            });
            if let Some(mode) = requested {
                input["delivery"] = serde_json::json!(mode);
            }
            let request: ComputerBatchRequest = serde_json::from_value(input).unwrap();
            request.validate("w12").unwrap();
            let config = ComputerToolsConfig {
                default_delivery,
                allow_foreground,
                ..Default::default()
            };
            preflight_typing(&request, &config, platform).map_err(|r| r.note)
        };
        // 每组包含两段文字、一个 CRLF 回车和一个 Tab。
        let limit = "字\r\n文\t".repeat(64);
        let over = format!("{limit}末");
        assert_eq!(
            check(Platform::Mac, None, Background, true, limit),
            Ok(Some(Background))
        );
        for (requested, default, allowed) in [
            (Some(Background), Foreground, true),
            (None, Background, true),
            (None, Foreground, false),
        ] {
            assert!(check(Platform::Mac, requested, default, allowed, over.clone())
                .unwrap_err()
                .starts_with("Action 2:"));
        }
        for (platform, requested, default, effective) in [
            (Platform::Mac, Some(Foreground), Background, Foreground),
            (Platform::Mac, None, Foreground, Foreground),
            (Platform::Linux, None, Background, Background),
            (Platform::Windows, None, Background, Background),
        ] {
            assert_eq!(
                check(platform, requested, default, true, over.clone()),
                Ok(Some(effective))
            );
        }
    }

    #[test]
    fn partial_or_unverified_input_cannot_advance_to_the_next_action() {
        let mut report = ActReport {
            target_id: "w1".into(),
            effect: ActEffect::Confirmed,
            route: None,
            delivery: ActDelivery::Background,
            presses: None,
            submitted: None,
            submit_note: None,
        };
        assert!(confirmed_action(&report));
        report.submitted = Some(false);
        assert!(!confirmed_action(&report));
        report.submitted = None;
        for effect in [
            ActEffect::Partial,
            ActEffect::Unverifiable,
            ActEffect::SuspectedNoop,
        ] {
            report.effect = effect;
            assert!(!confirmed_action(&report));
        }
    }
}

use super::*;
use crate::acp::computer_tools::{ComputerBatchOutcome, ComputerBatchRequest};
use crate::computer::types::ActEffect;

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
        for action in request.actions {
            let kind = ComputerAction::of(&action);
            let result = match self
                .act_once(&turn, target_id, &action, request.delivery, Some(guard))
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

fn confirmed_action(report: &ActReport) -> bool {
    report.effect == ActEffect::Confirmed && report.submitted != Some(false)
}

#[cfg(test)]
mod tests {
    use super::*;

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

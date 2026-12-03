use super::*;
use serde_json::json;
use std::{sync::Barrier, thread};

fn endpoint(remote_connection: Option<i32>) -> Endpoint {
    Endpoint {
        instance: Uuid::new_v4(),
        remote_connection,
    }
}

fn offer(source: Endpoint, target: Endpoint, tab_id: &str, now: Instant) -> Transfer {
    Transfer {
        source,
        target,
        target_label: "detached-tabs-target".to_owned(),
        tab_id: tab_id.to_owned(),
        phase: HandoffPhase::Offered,
        snapshot: None,
        deadline: Some(now + ACTIVE_TTL),
    }
}

fn phase(
    transfers: &mut Transfers,
    id: Uuid,
    caller: Endpoint,
    action: Action,
    now: Instant,
) -> HandoffPhase {
    transfers.access(id, caller, action, now).unwrap().phase
}

#[test]
fn cross_scope_and_non_target_access_fail() {
    let now = Instant::now();
    let mut transfers = Transfers::default();
    let source = endpoint(Some(1));
    let target = endpoint(Some(1));
    let foreign = endpoint(Some(1));
    let id = Uuid::new_v4();
    let snapshot = json!({"kind": "file", "unsaved": "draft"});
    for disallowed in [source, endpoint(None), endpoint(Some(2))] {
        assert!(transfers
            .begin(id, offer(source, disallowed, "tab", now), snapshot.clone())
            .is_err());
    }
    transfers
        .begin(id, offer(source, target, "tab", now), snapshot.clone())
        .unwrap();
    for caller in [source, foreign] {
        assert!(transfers.access(id, caller, Action::Claim, now).is_err());
        assert!(transfers.access(id, caller, Action::Ack, now).is_err());
    }
    for action in [
        Action::Status,
        Action::Finish,
        Action::Finalize,
        Action::Abandon,
        Action::Cancel,
    ] {
        assert!(transfers.access(id, foreign, action, now).is_err());
    }
    for action in [Action::Finalize, Action::Abandon] {
        assert!(transfers.access(id, source, action, now).is_err());
    }
    assert!(transfers.access(id, target, Action::Finish, now).is_err());
    assert!(transfers
        .retry(id, foreign, "detached-tabs-target", "tab")
        .is_err());
    for _ in 0..2 {
        let outcome = transfers.access(id, target, Action::Claim, now).unwrap();
        assert_eq!(outcome.phase, HandoffPhase::Claimed);
        assert_eq!(
            serde_json::from_slice::<Value>(&outcome.snapshot.unwrap()).unwrap(),
            snapshot
        );
    }
}

#[test]
fn claim_is_not_confirmation_and_finish_survives_a_lost_reply() {
    let (source, target) = (endpoint(None), endpoint(None));
    let id = Uuid::new_v4();
    let now = Instant::now();
    let mut transfers = Transfers::default();
    transfers
        .begin(
            id,
            offer(source, target, "tab", now),
            json!({"kind": "browser"}),
        )
        .unwrap();
    assert!(transfers.access(id, target, Action::Ack, now).is_err());
    phase(&mut transfers, id, target, Action::Claim, now);
    assert!(transfers.access(id, source, Action::Finish, now).is_err());
    for _ in 0..2 {
        assert_eq!(
            phase(&mut transfers, id, target, Action::Ack, now),
            HandoffPhase::Accepted
        );
    }
    assert!(transfers.access(id, target, Action::Finalize, now).is_err());
    for action in [Action::Finish, Action::Status, Action::Finish, Action::Cancel] {
        assert_eq!(
            phase(&mut transfers, id, source, action, now),
            HandoffPhase::Finalizing
        );
    }
    for _ in 0..2 {
        assert_eq!(
            phase(&mut transfers, id, target, Action::Finalize, now),
            HandoffPhase::Finished
        );
    }
    assert_eq!(
        phase(&mut transfers, id, target, Action::Abandon, now),
        HandoffPhase::Finished
    );
    for action in [Action::Finish, Action::Status, Action::Cancel] {
        assert_eq!(
            phase(&mut transfers, id, source, action, now),
            HandoffPhase::Finished
        );
    }
    assert!(transfers.access(id, target, Action::Claim, now).is_err());
    assert_eq!(transfers.snapshot_bytes, 0);
    assert!(transfers
        .retry(id, source, "detached-tabs-target", "tab")
        .unwrap());
    assert!(transfers
        .retry(id, source, "detached-tabs-target", "other-tab")
        .is_err());
}

#[test]
fn destruction_clears_only_the_exact_instance_and_never_fabricates_success() {
    let now = Instant::now();
    let (source, target) = (endpoint(None), endpoint(None));
    let mut transfers = Transfers::default();
    for (closed, accepted, finalizing, expected) in [
        (source, false, false, HandoffPhase::SourceClosed),
        (source, true, false, HandoffPhase::SourceClosedAfterAcceptance),
        (source, true, true, HandoffPhase::SourceClosedAfterAcceptance),
        (target, true, false, HandoffPhase::TargetClosed),
    ] {
        let id = Uuid::new_v4();
        transfers
            .begin(id, offer(source, target, "tab", now), json!("draft"))
            .unwrap();
        if accepted {
            phase(&mut transfers, id, target, Action::Claim, now);
            phase(&mut transfers, id, target, Action::Ack, now);
        }
        if finalizing {
            phase(&mut transfers, id, source, Action::Finish, now);
        }
        transfers.window_closed(endpoint(None), now);
        assert!(transfers.snapshot_bytes > 0);
        let close_at = if accepted {
            now + ACTIVE_TTL + TERMINAL_TTL
        } else {
            now
        };
        transfers.sweep(close_at);
        transfers.window_closed(closed, close_at);
        let survivor = if closed == source { target } else { source };
        assert_eq!(
            phase(&mut transfers, id, survivor, Action::Status, close_at),
            expected
        );
        let retry = if finalizing {
            Action::Finalize
        } else if closed == source {
            Action::Ack
        } else {
            Action::Finish
        };
        assert_eq!(
            phase(&mut transfers, id, survivor, retry, close_at),
            expected
        );
        assert_eq!(transfers.snapshot_bytes, 0);
        assert!(transfers.access(id, target, Action::Claim, now).is_err());
    }
}

#[test]
fn acceptance_survives_cancel_and_the_active_and_terminal_deadlines() {
    let (source, target) = (endpoint(None), endpoint(None));
    let id = Uuid::new_v4();
    let now = Instant::now();
    let mut transfers = Transfers::default();
    transfers
        .begin(id, offer(source, target, "tab", now), json!("draft"))
        .unwrap();
    let near_deadline = now + ACTIVE_TTL - Duration::from_secs(1);
    phase(&mut transfers, id, target, Action::Claim, near_deadline);
    assert_eq!(
        phase(&mut transfers, id, target, Action::Ack, near_deadline),
        HandoffPhase::Accepted
    );
    for (elapsed, caller, action) in [
        (ACTIVE_TTL - Duration::from_secs(1), source, Action::Cancel),
        (ACTIVE_TTL + Duration::from_secs(1), source, Action::Status),
        (ACTIVE_TTL + TERMINAL_TTL, target, Action::Cancel),
        (ACTIVE_TTL + TERMINAL_TTL, target, Action::Ack),
    ] {
        let at = now + elapsed;
        transfers.sweep(at);
        assert_eq!(
            phase(&mut transfers, id, caller, action, at),
            HandoffPhase::Accepted
        );
    }
    let at = now + ACTIVE_TTL + TERMINAL_TTL;
    assert_eq!(
        phase(&mut transfers, id, target, Action::Claim, at),
        HandoffPhase::Accepted
    );
    assert_eq!(
        phase(&mut transfers, id, source, Action::Finish, at),
        HandoffPhase::Finalizing
    );
    transfers.sweep(at + TERMINAL_TTL);
    assert_eq!(
        phase(&mut transfers, id, target, Action::Cancel, at + TERMINAL_TTL),
        HandoffPhase::Finalizing
    );
    assert!(transfers.snapshot_bytes > 0);
    let at = at + TERMINAL_TTL;
    phase(&mut transfers, id, target, Action::Finalize, at);
    for (caller, action) in [
        (source, Action::Finish),
        (target, Action::Status),
        (target, Action::Ack),
        (source, Action::Finish),
        (source, Action::Cancel),
    ] {
        assert_eq!(
            phase(&mut transfers, id, caller, action, at),
            HandoffPhase::Finished
        );
    }
    assert_eq!(transfers.snapshot_bytes, 0);
    transfers.sweep(at + TERMINAL_TTL);
    let Err(error) = transfers.access(id, source, Action::Finish, at + TERMINAL_TTL) else {
        panic!("missing transfer must not return a phase");
    };
    assert!(serde_json::to_string(&error).unwrap().contains("未知"));
}

#[test]
fn unaccepted_expiration_releases_snapshot_but_preserves_terminal_status() {
    let (source, target) = (endpoint(None), endpoint(None));
    let id = Uuid::new_v4();
    let now = Instant::now();
    let mut transfers = Transfers::default();
    transfers
        .begin(id, offer(source, target, "tab", now), json!("draft"))
        .unwrap();
    phase(&mut transfers, id, target, Action::Claim, now);
    let deadline = now + ACTIVE_TTL;
    transfers.sweep(deadline);
    assert_eq!(transfers.snapshot_bytes, 0);
    assert_eq!(
        phase(&mut transfers, id, source, Action::Finish, deadline),
        HandoffPhase::Expired
    );
    transfers.sweep(deadline + TERMINAL_TTL);
    assert!(transfers.records.is_empty());
}

#[test]
fn unresolved_acceptance_blocks_reverse_and_overlapping_transfers() {
    let (source, target, other) = (endpoint(None), endpoint(None), endpoint(None));
    let id = Uuid::new_v4();
    let now = Instant::now();
    let mut transfers = Transfers::default();
    transfers
        .begin(id, offer(source, target, "tab", now), json!("draft"))
        .unwrap();
    phase(&mut transfers, id, target, Action::Claim, now);
    phase(&mut transfers, id, target, Action::Ack, now);
    let late = now + ACTIVE_TTL + TERMINAL_TTL;
    transfers.sweep(late);
    for (from, to) in [(target, source), (target, other), (other, target)] {
        assert!(transfers
            .begin(Uuid::new_v4(), offer(from, to, "tab", late), Value::Null)
            .is_err());
    }
    assert_eq!(
        phase(&mut transfers, id, source, Action::Finish, late),
        HandoffPhase::Finalizing
    );
    phase(&mut transfers, id, target, Action::Finalize, late);
    transfers
        .begin(
            Uuid::new_v4(),
            offer(target, source, "tab", late),
            json!("draft"),
        )
        .unwrap();
}

#[test]
fn target_destroyed_before_finalization_is_distinct_from_destroyed_after_commit() {
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let late = now + ACTIVE_TTL + TERMINAL_TTL;
    for (finish_first, finalize_first) in [(false, false), (true, false), (true, true)] {
        let mut transfers = Transfers::default();
        let id = Uuid::new_v4();
        transfers
            .begin(id, offer(source, target, "tab", now), json!("draft"))
            .unwrap();
        phase(&mut transfers, id, target, Action::Claim, now);
        phase(&mut transfers, id, target, Action::Ack, now);
        transfers.sweep(late);
        if finish_first {
            phase(&mut transfers, id, source, Action::Finish, late);
        }
        if finalize_first {
            phase(&mut transfers, id, target, Action::Finalize, late);
        }
        transfers.window_closed(target, late);
        let expected = if finalize_first {
            HandoffPhase::Finished
        } else {
            HandoffPhase::TargetClosed
        };
        for action in [Action::Status, Action::Finish, Action::Cancel] {
            assert_eq!(phase(&mut transfers, id, source, action, late), expected);
        }
        assert_eq!(transfers.snapshot_bytes, 0);
    }
}

#[test]
fn target_abandon_releases_snapshot_and_fences_delayed_calls() {
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let late = now + ACTIVE_TTL + TERMINAL_TTL;
    for initial in [
        HandoffPhase::Claimed,
        HandoffPhase::Accepted,
        HandoffPhase::Finalizing,
    ] {
        let mut transfers = Transfers::default();
        let id = Uuid::new_v4();
        transfers
            .begin(id, offer(source, target, "tab", now), json!("draft"))
            .unwrap();
        phase(&mut transfers, id, target, Action::Claim, now);
        if initial != HandoffPhase::Claimed {
            phase(&mut transfers, id, target, Action::Ack, now);
        }
        if initial == HandoffPhase::Finalizing {
            phase(&mut transfers, id, source, Action::Finish, now);
        }
        let at = if initial == HandoffPhase::Claimed {
            now
        } else {
            late
        };
        transfers.sweep(at);
        assert_eq!(
            phase(&mut transfers, id, source, Action::Status, at),
            initial
        );
        for (caller, action) in [
            (target, Action::Abandon),
            (source, Action::Finish),
            (target, Action::Ack),
            (target, Action::Finalize),
            (target, Action::Abandon),
        ] {
            assert_eq!(
                phase(&mut transfers, id, caller, action, at),
                HandoffPhase::Abandoned
            );
        }
        assert_eq!(transfers.snapshot_bytes, 0);
        assert!(transfers.access(id, target, Action::Claim, at).is_err());
    }
}

#[test]
fn finalize_and_abandon_race_to_one_immutable_result() {
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let id = Uuid::new_v4();
    let mut transfers = Transfers::default();
    transfers
        .begin(id, offer(source, target, "tab", now), json!("draft"))
        .unwrap();
    phase(&mut transfers, id, target, Action::Claim, now);
    phase(&mut transfers, id, target, Action::Ack, now);
    phase(&mut transfers, id, source, Action::Finish, now);
    let transfers = Mutex::new(transfers);
    let start = Barrier::new(2);
    let (finalized, abandoned) = thread::scope(|scope| {
        let finalize = scope.spawn(|| {
            start.wait();
            phase(
                &mut transfers.lock().unwrap(),
                id,
                target,
                Action::Finalize,
                now,
            )
        });
        let abandon = scope.spawn(|| {
            start.wait();
            phase(
                &mut transfers.lock().unwrap(),
                id,
                target,
                Action::Abandon,
                now,
            )
        });
        (finalize.join().unwrap(), abandon.join().unwrap())
    });
    assert_eq!(finalized, abandoned);
    assert!(matches!(
        finalized,
        HandoffPhase::Finished | HandoffPhase::Abandoned
    ));
    let mut transfers = transfers.into_inner().unwrap();
    assert_eq!(
        phase(&mut transfers, id, source, Action::Finish, now),
        finalized
    );
    assert_eq!(transfers.snapshot_bytes, 0);
}

#[test]
fn mutex_serializes_competing_begins_and_claim_finish_cancel() {
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let transfers = Mutex::new(Transfers::default());
    let start = Barrier::new(2);
    let id = thread::scope(|scope| {
        let attempts: Vec<_> = (0..2)
            .map(|_| {
                scope.spawn(|| {
                    let id = Uuid::new_v4();
                    start.wait();
                    transfers
                        .lock()
                        .unwrap()
                        .begin(id, offer(source, target, "tab", now), json!("draft"))
                        .ok()
                        .map(|()| id)
                })
            })
            .collect();
        let successful: Vec<_> = attempts
            .into_iter()
            .filter_map(|thread| thread.join().unwrap())
            .collect();
        assert_eq!(successful.len(), 1);
        successful[0]
    });
    {
        let mut transfers = transfers.lock().unwrap();
        phase(&mut transfers, id, target, Action::Claim, now);
        phase(&mut transfers, id, target, Action::Ack, now);
    }
    let start = Barrier::new(3);
    thread::scope(|scope| {
        for (caller, action) in [
            (target, Action::Claim),
            (source, Action::Finish),
            (source, Action::Cancel),
        ] {
            let (start, transfers) = (&start, &transfers);
            scope.spawn(move || {
                start.wait();
                transfers.lock().unwrap().access(id, caller, action, now)
            });
        }
    });
    let mut transfers = transfers.into_inner().unwrap();
    assert_eq!(
        phase(&mut transfers, id, source, Action::Status, now),
        HandoffPhase::Finalizing
    );
    phase(&mut transfers, id, target, Action::Finalize, now);
    let terminal = phase(&mut transfers, id, source, Action::Status, now);
    assert_eq!(terminal, HandoffPhase::Finished);
    assert_eq!(phase(&mut transfers, id, source, Action::Finish, now), terminal);
    assert_eq!(phase(&mut transfers, id, target, Action::Cancel, now), terminal);
    assert_eq!(transfers.snapshot_bytes, 0);
    let new_id = Uuid::new_v4();
    transfers
        .begin(new_id, offer(source, target, "tab", now), json!("new"))
        .unwrap();
    phase(&mut transfers, id, source, Action::Cancel, now);
    assert_eq!(
        phase(&mut transfers, new_id, source, Action::Status, now),
        HandoffPhase::Offered
    );
}

#[test]
fn exact_byte_limit_uses_encoded_size_and_global_limit_is_reclaimed() {
    let text = json!("\n");
    assert_eq!(&*encode_snapshot(&text, 4).unwrap(), b"\"\\n\"");
    assert!(encode_snapshot(&text, 3).is_err());
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let id = Uuid::new_v4();
    let mut transfers = Transfers {
        snapshot_bytes: MAX_TOTAL_BYTES - 4,
        ..Transfers::default()
    };
    transfers
        .begin(id, offer(source, target, "tab", now), text.clone())
        .unwrap();
    assert_eq!(transfers.snapshot_bytes, MAX_TOTAL_BYTES);
    let other = Uuid::new_v4();
    assert!(transfers
        .begin(other, offer(source, target, "other", now), Value::Null)
        .is_err());
    phase(&mut transfers, id, source, Action::Cancel, now);
    transfers
        .begin(other, offer(source, target, "other", now), text)
        .unwrap();
}

#[test]
fn capacity_preserves_acceptance_and_reclaims_abandoned_records_after_retention() {
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let mut transfers = Transfers::default();
    let first = Uuid::new_v4();
    for index in 0..MAX_RECORDS {
        let id = if index == 0 { first } else { Uuid::new_v4() };
        transfers
            .begin(
                id,
                offer(source, target, &index.to_string(), now),
                Value::Null,
            )
            .unwrap();
        phase(&mut transfers, id, target, Action::Claim, now);
        phase(&mut transfers, id, target, Action::Ack, now);
    }
    assert!(transfers
        .begin(Uuid::new_v4(), offer(source, target, "tab", now), Value::Null)
        .is_err());
    assert_eq!(
        phase(&mut transfers, first, source, Action::Status, now),
        HandoffPhase::Accepted
    );
    let late = now + ACTIVE_TTL + TERMINAL_TTL;
    transfers.sweep(late);
    assert_eq!(transfers.records.len(), MAX_RECORDS);
    assert_eq!(transfers.snapshot_bytes, MAX_RECORDS * b"null".len());
    assert_eq!(
        phase(&mut transfers, first, target, Action::Abandon, late),
        HandoffPhase::Abandoned
    );
    assert_eq!(transfers.snapshot_bytes, (MAX_RECORDS - 1) * b"null".len());
    let after_retention = late + TERMINAL_TTL;
    transfers.sweep(after_retention);
    assert_eq!(transfers.records.len(), MAX_RECORDS - 1);
    assert!(transfers
        .access(first, source, Action::Status, after_retention)
        .is_err());
    transfers
        .begin(
            Uuid::new_v4(),
            offer(source, target, "0", after_retention),
            Value::Null,
        )
        .unwrap();
}

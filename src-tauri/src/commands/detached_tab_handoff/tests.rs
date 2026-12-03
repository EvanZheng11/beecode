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
        deadline: now + ACTIVE_TTL,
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
    for action in [Action::Status, Action::Finish, Action::Cancel] {
        assert!(transfers.access(id, foreign, action, now).is_err());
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
    for action in [Action::Finish, Action::Status, Action::Finish, Action::Cancel] {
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
    for (closed, accepted, expected) in [
        (source, false, HandoffPhase::SourceClosed),
        (source, true, HandoffPhase::SourceClosedAfterAcceptance),
        (target, true, HandoffPhase::TargetClosed),
    ] {
        let id = Uuid::new_v4();
        transfers
            .begin(id, offer(source, target, "tab", now), json!("draft"))
            .unwrap();
        if accepted {
            phase(&mut transfers, id, target, Action::Claim, now);
            phase(&mut transfers, id, target, Action::Ack, now);
        }
        transfers.window_closed(endpoint(None), now);
        assert!(transfers.snapshot_bytes > 0);
        transfers.window_closed(closed, now);
        assert_eq!(phase(&mut transfers, id, source, Action::Status, now), expected);
        assert_eq!(phase(&mut transfers, id, source, Action::Finish, now), expected);
        assert_eq!(transfers.snapshot_bytes, 0);
        assert!(transfers.access(id, target, Action::Claim, now).is_err());
    }
}

#[test]
fn expiration_releases_snapshot_but_preserves_terminal_status() {
    let (source, target) = (endpoint(None), endpoint(None));
    let id = Uuid::new_v4();
    let now = Instant::now();
    let mut transfers = Transfers::default();
    transfers
        .begin(id, offer(source, target, "tab", now), json!("draft"))
        .unwrap();
    phase(&mut transfers, id, target, Action::Claim, now);
    phase(&mut transfers, id, target, Action::Ack, now);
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
            (target, Action::Cancel),
        ] {
            let (start, transfers) = (&start, &transfers);
            scope.spawn(move || {
                start.wait();
                transfers.lock().unwrap().access(id, caller, action, now)
            });
        }
    });
    let mut transfers = transfers.into_inner().unwrap();
    let terminal = phase(&mut transfers, id, source, Action::Status, now);
    assert!(matches!(terminal, HandoffPhase::Canceled | HandoffPhase::Finished));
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
fn record_limit_does_not_evict_recent_terminal_metadata() {
    let (source, target) = (endpoint(None), endpoint(None));
    let now = Instant::now();
    let mut transfers = Transfers::default();
    let first = Uuid::new_v4();
    for index in 0..MAX_RECORDS {
        let id = if index == 0 { first } else { Uuid::new_v4() };
        transfers
            .begin(id, offer(source, target, "tab", now), Value::Null)
            .unwrap();
        phase(&mut transfers, id, target, Action::Cancel, now);
    }
    assert!(transfers
        .begin(Uuid::new_v4(), offer(source, target, "tab", now), Value::Null)
        .is_err());
    assert_eq!(
        phase(&mut transfers, first, source, Action::Status, now),
        HandoffPhase::Canceled
    );
}

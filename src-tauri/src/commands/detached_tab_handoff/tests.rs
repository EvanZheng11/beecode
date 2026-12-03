use super::*;
use serde_json::json;
use std::{sync::Barrier, thread};

fn endpoint(remote_connection: Option<i32>) -> Endpoint {
    Endpoint {
        instance: Uuid::new_v4(),
        document: Some(Uuid::new_v4()),
        remote_connection,
    }
}

fn offer(source: Endpoint, target: Endpoint, tab_id: &str, now: Instant) -> Transfer {
    Transfer {
        source,
        source_label: "main".to_owned(),
        target,
        target_token: Uuid::nil(),
        needs_claim: true,
        target_label: "detached-tabs-target".to_owned(),
        tab_id: tab_id.to_owned(),
        requires_live_browser: true,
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
        Action::Publish,
        Action::Retire,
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
    for action in [
        Action::Finish,
        Action::Status,
        Action::Finish,
        Action::Cancel,
    ] {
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
    assert!(transfers.access(id, target, Action::Claim, now).is_ok());
    assert!(transfers.snapshot_bytes > 0);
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
    for (closed, accepted, finalizing, expected) in [
        (source, false, false, HandoffPhase::SourceClosed),
        (
            source,
            true,
            false,
            HandoffPhase::SourceClosedAfterAcceptance,
        ),
        (
            source,
            true,
            true,
            HandoffPhase::SourceClosedAfterAcceptance,
        ),
        (target, true, false, HandoffPhase::TargetClosed),
    ] {
        let mut transfers = Transfers::default();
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
        let retry = if closed == source && !accepted {
            Action::Status
        } else if closed == source {
            Action::Ack
        } else {
            Action::Finish
        };
        assert_eq!(
            phase(&mut transfers, id, survivor, retry, close_at),
            expected
        );
        assert_eq!(transfers.snapshot_bytes > 0, closed == source);
        assert_eq!(
            transfers.access(id, target, Action::Claim, now).is_ok(),
            closed == source
        );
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
        phase(
            &mut transfers,
            id,
            target,
            Action::Cancel,
            at + TERMINAL_TTL
        ),
        HandoffPhase::Finalizing
    );
    assert!(transfers.snapshot_bytes > 0);
    let at = at + TERMINAL_TTL;
    phase(&mut transfers, id, target, Action::Finalize, at);
    transfers.sweep(at + TERMINAL_TTL);
    assert_eq!(
        transfers
            .access(id, target, Action::Claim, at + TERMINAL_TTL)
            .expect("退役确认丢失时必须保留可恢复的草稿")
            .snapshot
            .as_deref(),
        Some(b"\"draft\"".as_slice())
    );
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
    let at = at + TERMINAL_TTL;
    assert!(transfers.access(id, target, Action::Publish, at).is_err());
    for _ in 0..2 {
        assert_eq!(
            phase(&mut transfers, id, source, Action::Retire, at),
            HandoffPhase::Retired
        );
    }
    let at = at + TERMINAL_TTL;
    transfers.sweep(at);
    assert!(transfers.snapshot_bytes > 0);
    assert!(transfers.blocks_close(source) && transfers.blocks_close(target));
    for _ in 0..2 {
        assert_eq!(
            phase(&mut transfers, id, target, Action::Publish, at),
            HandoffPhase::Published
        );
        assert_eq!(
            phase(&mut transfers, id, source, Action::Retire, at),
            HandoffPhase::Published
        );
    }
    assert_eq!(transfers.snapshot_bytes, 0);
    assert!(!transfers.blocks_close(source) && !transfers.blocks_close(target));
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
    for caller in [source, target] {
        assert!(transfers
            .begin(
                Uuid::new_v4(),
                offer(caller, other, "other-tab", late),
                Value::Null
            )
            .is_err());
    }
    phase(&mut transfers, id, source, Action::Retire, late);
    phase(&mut transfers, id, target, Action::Publish, late);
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
        assert_eq!(transfers.snapshot_bytes > 0, finalize_first);
        if finalize_first {
            phase(&mut transfers, id, source, Action::Retire, late);
            assert!(transfers.access(id, target, Action::Publish, late).is_err());
            assert!(transfers.incoming(endpoint(None)).is_empty());
            transfers.sweep(late + TERMINAL_TTL);
            assert_eq!(
                phase(&mut transfers, id, source, Action::Status, late),
                HandoffPhase::Retired
            );
            assert!(transfers.snapshot_bytes > 0);
        }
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
    assert_eq!(
        transfers.snapshot_bytes > 0,
        finalized == HandoffPhase::Finished
    );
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
    assert_eq!(
        phase(&mut transfers, id, source, Action::Finish, now),
        terminal
    );
    assert_eq!(
        phase(&mut transfers, id, target, Action::Cancel, now),
        terminal
    );
    phase(&mut transfers, id, source, Action::Retire, now);
    phase(&mut transfers, id, target, Action::Publish, now);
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
                offer(
                    if index == 0 { source } else { endpoint(None) },
                    if index == 0 { target } else { endpoint(None) },
                    &index.to_string(),
                    now,
                ),
                Value::Null,
            )
            .unwrap();
        let target = transfers.records[&id].target;
        phase(&mut transfers, id, target, Action::Claim, now);
        phase(&mut transfers, id, target, Action::Ack, now);
    }
    assert!(transfers
        .begin(
            Uuid::new_v4(),
            offer(source, target, "tab", now),
            Value::Null
        )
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

fn next_document(old: Endpoint) -> Endpoint {
    Endpoint {
        document: Some(Uuid::new_v4()),
        ..old
    }
}

#[test]
fn reloaded_target_reclaims_snapshot_with_its_own_token_before_publish() {
    let now = Instant::now();
    let (source, target) = (endpoint(None), endpoint(None));
    let foreign = endpoint(None);
    let mut t = Transfers::default();
    let id = Uuid::new_v4();
    t.begin(
        id,
        offer(source, target, "browser:page-p1", now),
        json!("metadata"),
    )
    .unwrap();
    phase(&mut t, id, target, Action::Claim, now);
    phase(&mut t, id, target, Action::Ack, now);
    phase(&mut t, id, source, Action::Finish, now);
    assert!(t.protects_browser(source, "page-p1"));
    assert!(!t.protects_browser(target, "page-p1"));
    phase(&mut t, id, target, Action::Finalize, now);
    let mut doc = target;
    let mut token = id;
    for expected in [HandoffPhase::Finished, HandoffPhase::Retired] {
        let new_doc = next_document(doc);
        t.endpoint_lost(doc, Some(new_doc), now);
        let new_tokens = t.incoming(new_doc);
        assert_eq!(new_tokens.len(), 1);
        let new_token = parse_transfer_id(&new_tokens[0]).unwrap();
        assert_ne!(new_token, token);
        for (wrong_id, wrong_caller) in [
            (token, doc),
            (token, new_doc),
            (new_token, doc),
            (new_token, source),
            (new_token, foreign),
            (id, new_doc),
        ] {
            assert!(t
                .access(wrong_id, wrong_caller, Action::Claim, now)
                .is_err());
            assert!(t
                .access(wrong_id, wrong_caller, Action::Publish, now)
                .is_err());
        }
        assert!(t.protects_browser(new_doc, "page-p1"));
        assert!(!t.protects_browser(source, "page-p1"));
        assert!(!t.protects_browser(foreign, "page-p1"));
        assert!(t.incoming(foreign).is_empty() && t.incoming(source).is_empty());
        assert!(t.blocks_close(new_doc));
        assert!(!t.blocks_close(foreign));
        assert!(t.access(new_token, new_doc, Action::Publish, now).is_err());
        let copy = t.access(new_token, new_doc, Action::Claim, now).unwrap();
        assert_eq!(copy.phase, expected);
        assert_eq!(&*copy.snapshot.unwrap(), b"\"metadata\"");
        if expected == HandoffPhase::Finished {
            assert_eq!(
                phase(&mut t, id, source, Action::Retire, now),
                HandoffPhase::Retired
            );
        }
        doc = new_doc;
        token = new_token;
    }
    phase(&mut t, token, doc, Action::Publish, now);
    assert_eq!(
        phase(&mut t, id, source, Action::Status, now),
        HandoffPhase::Published
    );
    assert!(!t.protects_browser(doc, "page-p1"));
    assert!(t.incoming(doc).is_empty());
}

#[test]
fn both_document_losses_in_either_order_recover_the_only_draft() {
    let now = Instant::now();
    let late = now + ACTIVE_TTL + TERMINAL_TTL;
    for initial in [
        HandoffPhase::Offered,
        HandoffPhase::Claimed,
        HandoffPhase::Accepted,
        HandoffPhase::Finalizing,
        HandoffPhase::Finished,
    ] {
        for source_first in [true, false] {
            let mut t = Transfers::default();
            let (source, target) = (endpoint(None), endpoint(None));
            let (new_source, new_target) = (next_document(source), next_document(target));
            let id = Uuid::new_v4();
            t.begin(
                id,
                offer(source, target, "file:path", now),
                json!("unsaved"),
            )
            .unwrap();
            for (caller, action) in [
                (target, Action::Claim),
                (target, Action::Ack),
                (source, Action::Finish),
                (target, Action::Finalize),
            ] {
                if t.records[&id].phase == initial {
                    break;
                }
                phase(&mut t, id, caller, action, now);
            }
            let mut losses = [(source, new_source), (target, new_target)];
            if !source_first {
                losses.reverse();
            }
            for (old, next) in losses {
                t.endpoint_lost(old, Some(next), now);
            }
            t.sweep(late);
            let token = parse_transfer_id(&t.incoming(new_target)[0]).unwrap();
            assert!(t.access(id, new_source, Action::Finish, late).is_err());
            assert!(t.access(id, source, Action::Retire, late).is_err());
            assert!(t.access(id, new_target, Action::Publish, late).is_err());
            let outcome = t.access(token, new_target, Action::Claim, late).unwrap();
            let expected = match initial {
                HandoffPhase::Offered | HandoffPhase::Claimed => HandoffPhase::SourceClosed,
                HandoffPhase::Finished => HandoffPhase::Retired,
                _ => HandoffPhase::SourceClosedAfterAcceptance,
            };
            assert_eq!(outcome.phase, expected);
            assert_eq!(&*outcome.snapshot.unwrap(), b"\"unsaved\"");
            assert_eq!(
                phase(&mut t, token, new_target, Action::Abandon, late),
                expected
            );
            for _ in 0..2 {
                assert_eq!(
                    phase(&mut t, token, new_target, Action::Retire, late),
                    HandoffPhase::Retired
                );
            }
            phase(&mut t, token, new_target, Action::Publish, late);
            assert_eq!(t.snapshot_bytes, 0);
            assert!(!t.blocks_close(new_source));
        }
    }
}

#[test]
fn finalization_uses_the_authenticated_tab_and_retries_only_before_a_successful_move() {
    let now = Instant::now();
    for (tab, live) in [
        ("browser:actual-p2", true),
        ("browser:unloaded", false),
        ("file:actual", false),
    ] {
        let mut t = Transfers::default();
        let (source, target) = (endpoint(None), endpoint(None));
        let id = Uuid::new_v4();
        let mut transfer = offer(source, target, tab, now);
        transfer.requires_live_browser = live;
        t.begin(id, transfer, json!({"tabId": "unrelated"}))
            .unwrap();
        phase(&mut t, id, target, Action::Claim, now);
        phase(&mut t, id, target, Action::Ack, now);
        phase(&mut t, id, source, Action::Finish, now);
        let new_doc = next_document(target);
        t.endpoint_lost(target, Some(new_doc), now);
        let token = parse_transfer_id(&t.incoming(new_doc)[0]).unwrap();
        assert!(t.finalize(token, new_doc, |_| panic!()).is_err());
        phase(&mut t, token, new_doc, Action::Claim, now);
        assert!(t.finalize(id, new_doc, |_| panic!()).is_err());
        if tab.starts_with("browser:") {
            assert!(t.finalize(token, new_doc, |_| Err(unavailable())).is_err());
            assert_eq!(
                phase(&mut t, id, source, Action::Status, now),
                HandoffPhase::Finalizing
            );
        }
        let mut moved = false;
        t.finalize(token, new_doc, |entry| {
            assert_eq!(entry.tab_id, tab);
            assert_eq!(entry.requires_live_browser, live);
            moved = true;
            Ok(())
        })
        .unwrap();
        assert_eq!(moved, tab.starts_with("browser:"));
        assert_eq!(
            t.finalize(token, new_doc, |_| panic!()).unwrap(),
            HandoffPhase::Finished
        );
        assert_eq!(
            phase(&mut t, token, new_doc, Action::Abandon, now),
            HandoffPhase::Finished
        );
    }
}

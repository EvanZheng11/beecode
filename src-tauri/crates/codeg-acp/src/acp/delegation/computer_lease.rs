//! 在共享桌面上保护一次观察及随后的操作。

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::{Mutex, MutexGuard};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const IDLE_LIMIT: Duration = Duration::from_secs(8);
const LEASE_LIMIT: Duration = Duration::from_secs(30);

pub(super) const BUSY: (&str, &str) = (
    "computer_busy",
    "The desktop is handling another request or reserved by another session. This request was not dispatched. Observe fresh state before retrying.",
);

/// 每次注册的身份独立，撤销或替换注册时通知所有持有该身份的租约。
#[derive(Default)]
pub(super) struct ComputerCaller(CancellationToken);

impl ComputerCaller {
    pub(super) fn revoke(&self) {
        self.0.cancel();
    }

    pub(super) fn is_revoked(&self) -> bool {
        self.0.is_cancelled()
    }
}

#[derive(Default)]
pub(super) struct ComputerLease(Mutex<Option<Reservation>>);

struct Reservation {
    caller: Arc<ComputerCaller>,
    idle_deadline: Instant,
    hard_deadline: Instant,
}

impl ComputerLease {
    pub(super) fn try_enter(&self, caller: Arc<ComputerCaller>) -> Option<ComputerLeaseGuard<'_>> {
        // 保持至服务返回，包括批次中的全部动作及末尾观察。
        let mut slot = self.0.try_lock().ok()?;
        let now = Instant::now();
        if slot.as_ref().is_some_and(|lease| {
            lease.caller.is_revoked() || now >= lease.idle_deadline || now >= lease.hard_deadline
        }) {
            *slot = None;
        }
        if slot.as_ref().is_some_and(|lease| !Arc::ptr_eq(&lease.caller, &caller)) {
            return None;
        }
        Some(ComputerLeaseGuard {
            caller,
            slot,
            entered: now,
        })
    }
}

pub(super) struct ComputerLeaseGuard<'a> {
    caller: Arc<ComputerCaller>,
    slot: MutexGuard<'a, Option<Reservation>>,
    entered: Instant,
}

impl ComputerLeaseGuard<'_> {
    pub(super) fn finish(mut self, connected: bool, reserve: bool) {
        if !connected || self.caller.is_revoked() {
            *self.slot = None;
        } else if reserve {
            let hard_deadline = self
                .slot
                .as_ref()
                .map_or(self.entered + LEASE_LIMIT, |lease| lease.hard_deadline);
            *self.slot = Some(Reservation {
                caller: self.caller,
                idle_deadline: Instant::now() + IDLE_LIMIT,
                hard_deadline,
            });
        }
    }
}

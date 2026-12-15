use std::collections::VecDeque;

use codeg_protocol::acp::computer_tools::SnapshotRequest;
use serde_json::{json, Value};

const MAX_BASES: usize = 8;
const MAX_BASE_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub(super) struct SnapshotBases(VecDeque<Base>);

struct Base {
    target: String,
    request: SnapshotRequest,
    generation: String,
    order: (u64, u64),
    tree: String,
}

impl SnapshotBases {
    pub(super) fn observe(
        &mut self,
        target: String,
        request: SnapshotRequest,
        since: Option<&str>,
        outcome: &mut Value,
    ) {
        let Some(snapshot) = outcome.get_mut("snapshot") else {
            return;
        };
        let Some((generation, tree, order)) = (|| {
            if snapshot["targetId"].as_str()? != target {
                return None;
            }
            let generation = snapshot["generation"].as_str()?;
            let (epoch, read) = generation.split_once('.')?;
            Some((
                generation,
                snapshot["tree"].as_str()?,
                (epoch.parse::<u64>().ok()?, read.parse::<u64>().ok()?),
            ))
        })() else {
            return;
        };

        // 较早的并发响应不能覆盖后来读取的基准。
        if self
            .0
            .iter()
            .any(|old| old.target == target && old.order >= order)
        {
            return;
        }
        let previous = self
            .0
            .iter()
            .position(|old| old.target == target && old.request == request)
            .and_then(|index| self.0.remove(index));
        self.0.retain(|old| old.target != target || old.order.0 == order.0);

        let retained_bytes = tree.len()
            + target.len()
            + generation.len()
            + request.query.as_ref().map_or(0, String::len);
        if retained_bytes > MAX_BASE_BYTES {
            return;
        }
        let patch = previous
            .filter(|old| since == Some(old.generation.as_str()) && old.order.0 == order.0)
            .map(|old| line_patch(&old.generation, &old.tree, tree));
        if self.0.len() == MAX_BASES {
            self.0.pop_front();
        }
        self.0.push_back(Base {
            target,
            request,
            generation: generation.to_owned(),
            order,
            tree: tree.to_owned(),
        });

        if let Some(patch) = patch {
            let snapshot = snapshot.as_object_mut().expect("validated snapshot object");
            snapshot.remove("tree");
            snapshot.insert("diff".into(), patch);
        }
    }
}

fn line_patch(since: &str, old: &str, new: &str) -> Value {
    let old: Vec<_> = old.split('\n').collect();
    let new: Vec<_> = new.split('\n').collect();
    let start = old.iter().zip(&new).take_while(|(a, b)| a == b).count();
    let suffix = old[start..]
        .iter()
        .rev()
        .zip(new[start..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    json!({
        "since": since,
        "startLine": start,
        "deleteCount": old.len() - start - suffix,
        "lines": &new[start..new.len() - suffix],
    })
}

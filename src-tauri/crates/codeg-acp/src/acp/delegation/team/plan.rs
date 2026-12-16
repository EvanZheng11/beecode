use std::collections::BTreeSet;

use super::model::*;

impl Run {
    pub fn new(plan: Plan, mut settings: Settings) -> Self {
        // 确认时的候选已经固化到成员，不把与这次运行无关的助手配置带入。
        settings.candidates.clear();
        let tasks = plan
            .tasks
            .iter()
            .map(|t| (t.id.clone(), Task::Waiting))
            .collect();
        let mut run = Self {
            id: id(),
            revision: 1,
            status: Status::Pending,
            plan,
            settings,
            proposed: None,
            tasks,
            attempts: vec![],
            messages: vec![],
            disputes: vec![],
            events: vec![],
            next: Default::default(),
            held: Default::default(),
            history: vec![],
        };
        run.record(None, "主智能体提交组队方案");
        run
    }

    pub fn record(&mut self, task: Option<&str>, text: impl Into<String>) {
        self.events.push(Event {
            seq: self.events.len() + 1,
            at: now(),
            task_id: task.map(String::from),
            text: text.into(),
        });
    }

    pub fn active(&self) -> bool {
        self.attempts.iter().any(Attempt::active)
    }

    pub fn settle(&mut self) {
        if self.active() {
            return;
        }
        if self.status == Status::Pausing {
            self.status = Status::Paused;
        }
        if self.status == Status::Running
            && self.proposed.is_none()
            && self.tasks.values().all(|s| *s == Task::Accepted)
            && self.disputes.iter().all(|d| d.decision.is_some())
        {
            self.status = Status::Completed;
            self.record(None, "全部任务已验收");
        }
    }

    pub fn propose(&mut self, plan: Plan) -> Result<(), String> {
        if self.status == Status::Pending {
            self.history.push(std::mem::replace(&mut self.plan, plan));
            self.tasks = self
                .plan
                .tasks
                .iter()
                .map(|t| (t.id.clone(), Task::Waiting))
                .collect();
        } else {
            // 保留已有身份，旧私信、执行结果不得被改绑到同名新成员。
            if !matches!(self.status, Status::Running | Status::Paused)
                || self.plan.members.iter().any(|m| !plan.members.contains(m))
                || self
                    .tasks
                    .keys()
                    .any(|id| !plan.tasks.iter().any(|t| &t.id == id))
            {
                return Err("变更需保留已有成员和任务编号".into());
            }
            self.proposed = Some(plan);
        }
        self.revision += 1;
        self.record(None, "方案已更新，等待核准");
        Ok(())
    }

    pub fn approve(&mut self) -> Result<(), String> {
        if self.status == Status::Pending {
            self.status = Status::Running;
        } else if let Some(plan) = &self.proposed {
            let mut changed: BTreeSet<_> = plan
                .tasks
                .iter()
                .filter(|t| !self.plan.tasks.contains(t) || plan.goal != self.plan.goal)
                .map(|t| t.id.clone())
                .collect();
            loop {
                let before = changed.len();
                for t in &plan.tasks {
                    if t.depends_on.iter().any(|d| changed.contains(d)) {
                        changed.insert(t.id.clone());
                    }
                }
                if before == changed.len() {
                    break;
                }
            }
            if self
                .attempts
                .iter()
                .any(|a| a.active() && changed.contains(&a.task_id))
                || changed.iter().any(|t| self.held.contains_key(t))
            {
                return Err("受影响的任务仍在执行或已被接管，请先核实状态".into());
            }
            for key in changed {
                self.next.remove(&key);
                self.tasks.insert(key.clone(), Task::Waiting);
                self.record(Some(&key), "输入变更，等待重新验收");
            }
            self.history.push(std::mem::replace(
                &mut self.plan,
                self.proposed.take().unwrap(),
            ));
        } else {
            return Err("方案已经处理".into());
        }
        self.revision += 1;
        self.record(None, "用户核准方案");
        Ok(())
    }

    pub fn control(&mut self, op: &str) -> Result<(), String> {
        self.status = match (op, self.status) {
            ("approve", _) => return self.approve(),
            ("reject", Status::Pending) => Status::Canceled,
            ("reject", s) if self.proposed.take().is_some() => s,
            ("pause", Status::Running) => Status::Pausing,
            ("resume", Status::Paused | Status::Pausing) => Status::Running,
            ("cancel", Status::Pending | Status::Running | Status::Pausing | Status::Paused) => {
                self.proposed = None;
                for message in &mut self.messages {
                    for receipt in message.receipts.values_mut() {
                        if *receipt == Receipt::Queued {
                            *receipt = Receipt::Failed;
                        }
                    }
                }
                Status::Canceled
            }
            _ => return Err("当前状态不允许此操作".into()),
        };
        self.revision += 1;
        self.record(
            None,
            match op {
                "reject" => "用户拒绝方案",
                "pause" => "暂停派工，等待在途步骤结束",
                "resume" => "用户恢复派工",
                _ => "用户请求停止团队",
            },
        );
        Ok(())
    }

    pub fn task_action(
        &mut self,
        actor: &str,
        op: &str,
        key: &str,
        switch: Option<(usize, bool)>,
    ) -> Result<(), String> {
        if !matches!(
            self.status,
            Status::Running | Status::Pausing | Status::Paused
        ) {
            return Err("团队未运行".into());
        }
        let state = *self.tasks.get(key).ok_or("任务不存在")?;
        let active = self.attempts.iter().any(|a| a.task_id == key && a.active());
        let new_state = match (op, state) {
            ("accept", Task::Review)
                if !self
                    .disputes
                    .iter()
                    .any(|d| d.task_id == key && d.decision.is_none()) =>
            {
                Task::Accepted
            }
            ("hold", Task::Waiting | Task::Running | Task::Review | Task::Blocked) => {
                self.held.insert(key.to_owned(), state);
                Task::Held
            }
            ("release", Task::Held) if !active => self.held.remove(key).ok_or("无接管记录")?,
            ("retry", Task::Blocked | Task::Review) if !active => Task::Waiting,
            ("switch", Task::Waiting | Task::Running | Task::Blocked | Task::Review) => {
                let (index, confirm) = switch.ok_or("缺少候选编号")?;
                let work = self
                    .plan
                    .tasks
                    .iter()
                    .find(|t| t.id == key)
                    .ok_or("任务不存在")?;
                let m = self
                    .plan
                    .members
                    .iter()
                    .find(|m| m.id == work.member_id)
                    .ok_or("成员不存在")?;
                let target = m.candidates.get(index).ok_or("候选不存在")?;
                if target.agent != m.candidates[0].agent
                    && self.settings.fallback != Fallback::Cross
                    && !confirm
                {
                    return Err("请先确认跨工具交接范围".into());
                }
                if self
                    .attempts
                    .iter()
                    .any(|a| a.task_id == key && a.status == Phase::Uncertain)
                {
                    return Err("原执行状态待核实".into());
                }
                self.next.insert(key.to_string(), index);
                if active {
                    Task::Running
                } else {
                    Task::Waiting
                }
            }
            _ => return Err("请核对任务状态、未决争议及旧执行是否结束".into()),
        };
        self.tasks.insert(key.to_owned(), new_state);
        self.revision += 1;
        self.record(Some(key), format!("{actor} · {op}"));
        Ok(())
    }

    pub fn reserve(&mut self) -> Vec<Attempt> {
        let mut out = vec![];
        if self.status != Status::Running {
            return out;
        }
        let mut slots = self
            .settings
            .max_parallel
            .saturating_sub(self.attempts.iter().filter(|a| a.active()).count());
        for t in &self.plan.tasks {
            if slots == 0 {
                break;
            }
            if self.tasks.get(&t.id) != Some(&Task::Waiting)
                || !t
                    .depends_on
                    .iter()
                    .all(|d| self.tasks.get(d) == Some(&Task::Accepted))
                || self
                    .attempts
                    .iter()
                    .any(|a| a.active() && (a.member_id == t.member_id || a.task_id == t.id))
            {
                continue;
            }
            let attempt = Attempt {
                id: id(),
                task_id: t.id.clone(),
                member_id: t.member_id.clone(),
                candidate: self.next.remove(&t.id).unwrap_or(0),
                status: Phase::Starting,
                delegation_id: None,
                child_conversation_id: None,
                result: None,
                working_dir: None,
                actual: None,
            };
            self.tasks.insert(t.id.clone(), Task::Running);
            self.attempts.push(attempt.clone());
            out.push(attempt);
            slots -= 1;
        }
        for a in &out {
            self.record(
                Some(&a.task_id),
                format!("预留执行 {} · 候选 {}", a.id, a.candidate + 1),
            );
        }
        out
    }
}

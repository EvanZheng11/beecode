use super::model::*;
use super::DelegationBroker;

// 提示中不复制正文，撤回、暂停和投递竞争都由信箱记录裁决。
pub(super) fn notify(broker: &DelegationBroker, parent: i32, session: &Session) {
    let Some(manager) = &broker.remote_manager else {
        return;
    };
    let Some(run) = session.run.as_ref().filter(|r| r.status == Status::Running) else {
        return;
    };
    let Some(message) = run.messages.last() else {
        return;
    };
    for (member, status) in &message.receipts {
        if *status != Receipt::Queued {
            continue;
        }
        let target = if member == "lead" {
            Some(parent)
        } else {
            run.attempts
                .iter()
                .find(|a| {
                    a.status == Phase::Running
                        && a.member_id == *member
                        && run.tasks.get(&a.task_id) == Some(&Task::Running)
                })
                .and_then(|a| a.child_conversation_id)
        };
        let Some(cid) = target else { continue };
        let manager = manager.clone();
        tokio::spawn(async move {
            let Some(conn) = manager.find_connection_by_conversation_id(cid).await else {
                return;
            };
            let _ = manager
                .submit_feedback_for_turn(
                    &conn,
                    "团队信箱有新消息，请调用 agent_team(op=inbox) 查收。".into(),
                    None,
                    None,
                    crate::acp::prompt_admission::PromptSource::delegation(),
                )
                .await;
        });
    }
}
use serde_json::{json, Value};

pub(super) fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str, String> {
    v[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 16384)
        .ok_or_else(|| format!("字段 {key} 为空或过长"))
}

impl Run {
    pub fn mail(&mut self, actor: &str, input: &Value) -> Result<(), String> {
        if matches!(self.status, Status::Pending | Status::Canceled) {
            return Err("当前团队不可通信".into());
        }
        let to = text(input, "to")?;
        let body = text(input, "body")?;
        let reply = input
            .get("replyTo")
            .map(|_| text(input, "replyTo"))
            .transpose()?;
        let dispute = input
            .get("disputeId")
            .map(|_| text(input, "disputeId"))
            .transpose()?;
        if let Some(key) = dispute {
            if !self
                .disputes
                .iter()
                .any(|d| d.id == key && d.decision.is_none())
            {
                return Err("争议不存在或已裁决".into());
            }
            if actor != "user"
                && self
                    .messages
                    .iter()
                    .filter(|m| m.dispute_id.as_deref() == Some(key) && m.from == actor)
                    .count()
                    >= 2
            {
                return Err("已完成两轮质询，请交主智能体复验或裁决".into());
            }
        }
        if self.messages.len() >= 1000 {
            return Err("本轮消息已达上限，请结束本轮".into());
        }
        let mut receipts = std::collections::BTreeMap::new();
        if to == "user" && actor != "user" {
            receipts.insert(to.to_owned(), Receipt::Delivered);
        }
        for member in self
            .plan
            .members
            .iter()
            .map(|m| m.id.as_str())
            .chain(["lead"])
        {
            if actor != member && (to == "all" || to == member) {
                receipts.insert(member.to_owned(), Receipt::Queued);
            }
        }
        if receipts.is_empty() {
            return Err("收件人不可用".into());
        }
        if let Some(key) = reply {
            let receipt = self
                .messages
                .iter_mut()
                .find(|m| m.id == key && m.from == to)
                .and_then(|m| m.receipts.get_mut(actor))
                .ok_or("找不到可回复的原消息")?;
            if !matches!(receipt, Receipt::Delivered | Receipt::Replied) {
                return Err("不能回复未送达的消息".into());
            }
            *receipt = Receipt::Replied;
        }
        self.messages.push(Message {
            id: id(),
            from: actor.to_owned(),
            to: to.to_owned(),
            body: body.to_owned(),
            at: now(),
            reply_to: reply.map(String::from),
            dispute_id: dispute.map(String::from),
            receipts,
        });
        Ok(())
    }

    pub fn recall(&mut self, actor: &str, key: &str) -> Result<(), String> {
        let msg = self
            .messages
            .iter_mut()
            .find(|m| m.id == key && m.from == actor)
            .ok_or("只能撤回自己发送的消息")?;
        let mut changed = false;
        for r in msg.receipts.values_mut() {
            if *r == Receipt::Queued {
                *r = Receipt::Recalled;
                changed = true;
            }
        }
        if !changed {
            return Err("没有可撤回的收件人".into());
        }
        Ok(())
    }

    // 查询成员状态不会消费信箱。收取和撤回在同一事务串行，以先提交者为准。
    pub fn inbox(&mut self, actor: &str) -> Value {
        let mut messages = Vec::new();
        for m in &mut self.messages {
            if let Some(r) = m.receipts.get_mut(actor) {
                if *r == Receipt::Queued {
                    *r = Receipt::Delivered;
                    messages.push(json!({"id":m.id,"from":m.from,"body":m.body,"replyTo":m.reply_to,"disputeId":m.dispute_id}));
                    if messages.len() == 20 {
                        break;
                    }
                }
            }
        }
        json!({"messages":messages})
    }

    pub fn dispute(&mut self, actor: &str, input: &Value) -> Result<(), String> {
        if self.status != Status::Running {
            return Err("团队未运行".into());
        }
        let task = text(input, "taskId")?;
        if !self.tasks.contains_key(task)
            || self.tasks[task] == Task::Accepted
            || self
                .disputes
                .iter()
                .any(|d| d.task_id == task && d.decision.is_none())
        {
            return Err("任务不存在、已验收或已有未决争议".into());
        }
        self.disputes.push(Dispute {
            id: id(),
            task_id: task.into(),
            a: text(input, "a")?.into(),
            b: text(input, "b")?.into(),
            verification: None,
            decision: None,
        });
        self.record(Some(task), format!("{actor} 提出争议"));
        self.revision += 1;
        Ok(())
    }

    pub fn resolve(&mut self, actor: &str, input: &Value) -> Result<(), String> {
        if self.status != Status::Running {
            return Err("团队未运行".into());
        }
        let key = text(input, "disputeId")?;
        let dispute = self
            .disputes
            .iter_mut()
            .find(|d| d.id == key && d.decision.is_none())
            .ok_or("争议不存在或已裁决")?;
        let task = dispute.task_id.clone();
        if input["op"] == "verify" {
            let member = text(input, "memberId")?;
            if dispute.verification.is_some()
                || !self.plan.members.iter().any(|m| m.id == member)
                || self
                    .plan
                    .tasks
                    .iter()
                    .any(|t| t.id == task && t.member_id == member)
            {
                return Err("请选择另一名成员独立复验，且不要重复发起".into());
            }
            let work = Work {
                id: id(),
                member_id: member.into(),
                title: format!("独立复验 {task}"),
                prompt: format!(
                    "只读独立复验。请分别给出能推翻下列主张的实验证据：A：{}；B：{}",
                    dispute.a, dispute.b
                ),
                access: Access::Read,
                depends_on: vec![],
            };
            dispute.verification = Some(work.id.clone());
            self.tasks.insert(work.id.clone(), Task::Waiting);
            self.plan.tasks.push(work);
            self.record(Some(&task), format!("由 {member} 独立复验"));
        } else {
            let decision = text(input, "decision")?;
            dispute.decision = Some(decision.into());
            self.record(Some(&task), format!("{actor} 裁决：{decision}"));
            self.mail(
                actor,
                &json!({"to":"all","body":format!("{task} 裁决：{decision}")}),
            )?;
        }
        self.revision += 1;
        Ok(())
    }
}

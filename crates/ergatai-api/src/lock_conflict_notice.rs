//! Surface file-lock conflicts as user-visible conversation messages.
//!
//! The runtime permission gate waits briefly for a conflicting writer to
//! release its lock. This module turns that wait into readable text in the
//! affected conversation:
//!
//! - the conflict lasts more than a second → a transient "waiting for lock"
//!   notice in the chat stream;
//! - the conflict outlives the wait budget → a durable notice explaining which
//!   agents conflict and what to do next;
//! - the lock is acquired → no further message is emitted.
//!
//! All names come from the profile registry's display name; raw agent and
//! conversation ids are never shown to the user.
//!
//! Messages are bilingual (Chinese + English) because the backend has no
//! access to the UI language preference.

use ergatai_runtime::{AgentOutputEvent, LockConflictNotice, LockConflictPhase};

/// Install the process-wide notifier. Must be called after `AppContext` and
/// the profile registry are initialized.
pub fn install() {
    ergatai_runtime::set_lock_conflict_notifier(std::sync::Arc::new(|notice| {
        // Never block the permission path: resolve names and publish async.
        tokio::spawn(async move {
            publish_notice(notice).await;
        });
    }));
}

async fn publish_notice(notice: LockConflictNotice) {
    let Some(ctx) = crate::context::try_get_app_context() else {
        return;
    };

    let blocked = ctx.agent_runtime.registry().get(&notice.agent_id).await;
    let Some(blocked) = blocked else {
        return;
    };
    let Some(conversation_id) = blocked.conversation_id.clone() else {
        return;
    };

    let Some(publisher) = ergatai_runtime::get_global_output_publisher() else {
        return;
    };

    if notice.phase == LockConflictPhase::Resolved {
        // Nothing durable to clear: notices now live in the chat stream.
        return;
    }

    let owner_profile = ctx
        .agent_runtime
        .registry()
        .get(&notice.owner_agent_id)
        .await
        .and_then(|info| info.profile);
    let owner_name = display_name(owner_profile.as_deref())
        .await
        .unwrap_or_else(|| "另一个 agent / another agent".to_string());

    match notice.phase {
        LockConflictPhase::Waiting => {
            let message = format!(
                "文件 {} 正被 agent「{}」占用（写锁），正在等待其释放后继续…\n\nFile {} is held by agent \"{}\" (write lock); waiting for it to be released before continuing…",
                notice.path, owner_name, notice.path, owner_name
            );
            publish_conversation_message(publisher, &conversation_id, message).await;
        }
        LockConflictPhase::TimedOut => {
            let blocked_name = display_name(blocked.profile.as_deref())
                .await
                .unwrap_or_else(|| "当前 agent / current agent".to_string());
            let waited_secs = notice.waited_ms as f64 / 1000.0;
            let message = format!(
                "文件 {} 正被 agent「{}」占用（写锁），agent「{}」的 {} 已等待 {:.1}s 仍未拿到锁，本次已取消。建议稍后重试，或等「{}」完成当前操作后再试。\n\nFile {} is held by agent \"{}\" (write lock); agent \"{}\"'s {} waited {:.1}s without acquiring the lock and was cancelled. Please retry later, or wait for \"{}\" to finish.",
                notice.path, owner_name, blocked_name, notice.tool, waited_secs, owner_name,
                notice.path, owner_name, blocked_name, notice.tool, waited_secs, owner_name
            );
            publish_conversation_message(publisher, &conversation_id, message).await;
        }
        LockConflictPhase::Resolved => {}
    }
}

async fn publish_conversation_message(
    publisher: &std::sync::Arc<dyn ergatai_runtime::OutputPublisher>,
    conversation_id: &str,
    message: String,
) {
    let notice_id = ergatai_error::MessageId::generate().encode();
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    if let Err(error) = publisher
        .publish(
            conversation_id,
            AgentOutputEvent::ConversationMessage {
                message_id: notice_id,
                role: "assistant".to_string(),
                message_type: Some("notice".to_string()),
                content: message.clone(),
                parts: Some(serde_json::json!([{ "type": "text", "text": message }])),
                metadata: Some(serde_json::json!({ "systemNotice": "lock_conflict" })),
                timestamp_ms: now_ms,
                sender_agent_id: None,
                sender_agent_name: None,
            },
        )
        .await
    {
        tracing::warn!(
            conversation_id = %conversation_id,
            error = %error,
            "Failed to publish lock-conflict notice message"
        );
    }
}

/// Resolve a profile name/id to its user-facing display name.
async fn display_name(profile: Option<&str>) -> Option<String> {
    let profile = profile?;
    let registry = crate::services::profile_service::get_profile_registry().ok()?;
    if let Ok(Some(found)) = registry.get(profile).await {
        return Some(found.name);
    }
    if let Ok(Some(found)) = registry.get_by_name(profile).await {
        return Some(found.name);
    }
    Some(profile.to_string())
}

#![recursion_limit = "256"]
#![cfg_attr(not(test), forbid(clippy::indexing_slicing))]
#![cfg_attr(not(test), forbid(clippy::string_slice))]
pub mod api;
pub use yerpc;

#[cfg(test)]
mod tests {
    use async_channel::unbounded;
    use futures::StreamExt;
    use tempfile::TempDir;
    use yerpc::{RpcClient, RpcSession};

    use super::api::{Accounts, CommandApi};

    #[tokio::test(flavor = "multi_thread")]
    async fn basic_json_rpc_functionality() -> anyhow::Result<()> {
        let tmp_dir = TempDir::new().unwrap().path().into();
        let writable = true;
        let accounts = Accounts::new(tmp_dir, writable).await?;
        let api = CommandApi::new(accounts);

        let (sender, receiver) = unbounded::<String>();

        let (client, mut rx) = RpcClient::new();
        let session = RpcSession::new(client, api);
        tokio::spawn({
            async move {
                while let Some(message) = rx.next().await {
                    let message = serde_json::to_string(&message)?;
                    sender.send(message).await?;
                }
                let res: Result<(), anyhow::Error> = Ok(());
                res
            }
        });

        {
            let request = r#"{"jsonrpc":"2.0","method":"add_account","params":[],"id":1}"#;
            let response = r#"{"jsonrpc":"2.0","id":1,"result":1}"#;
            session.handle_incoming(request).await;
            let result = receiver.recv().await?;
            println!("{result:?}");
            assert_eq!(result, response.to_owned());
        }
        {
            let request = r#"{"jsonrpc":"2.0","method":"get_all_account_ids","params":[],"id":2}"#;
            let response = r#"{"jsonrpc":"2.0","id":2,"result":[1]}"#;
            session.handle_incoming(request).await;
            let result = receiver.recv().await?;
            println!("{result:?}");
            assert_eq!(result, response.to_owned());
        }

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn test_batch_set_config() -> anyhow::Result<()> {
        let tmp_dir = TempDir::new().unwrap().path().into();
        let writable = true;
        let accounts = Accounts::new(tmp_dir, writable).await?;
        let api = CommandApi::new(accounts);

        let (sender, receiver) = unbounded::<String>();

        let (client, mut rx) = RpcClient::new();
        let session = RpcSession::new(client, api);
        tokio::spawn({
            async move {
                while let Some(message) = rx.next().await {
                    let message = serde_json::to_string(&message)?;
                    sender.send(message).await?;
                }
                let res: Result<(), anyhow::Error> = Ok(());
                res
            }
        });

        {
            let request = r#"{"jsonrpc":"2.0","method":"add_account","params":[],"id":1}"#;
            let response = r#"{"jsonrpc":"2.0","id":1,"result":1}"#;
            session.handle_incoming(request).await;
            let result = receiver.recv().await?;
            assert_eq!(result, response.to_owned());
        }
        {
            let request = r#"{"jsonrpc":"2.0","method":"batch_set_config","id":2,"params":[1,{"addr":"","mail_user":"","mail_pw":"","mail_server":"","mail_port":"","mail_security":"","imap_certificate_checks":"","send_user":"","send_pw":"","send_server":"","send_port":"","send_security":""}]}"#;
            let response = r#"{"jsonrpc":"2.0","id":2,"result":null}"#;
            session.handle_incoming(request).await;
            let result = receiver.recv().await?;
            assert_eq!(result, response.to_owned());
        }

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn test_jsonrpc_reaction_note_and_event() -> anyhow::Result<()> {
        use super::api::types::events::EventType as JsonrpcEventType;
        use super::api::types::reactions::JsonrpcReactions;
        use deltachat::EventType as CoreEventType;
        use deltachat::contact::ContactId;
        use deltachat::reaction::{Reaction, ReactionFrequency, Reactions};
        use std::collections::BTreeMap;

        // 1. IncomingReaction JSON omits note when None and carries it when Some.
        let ev_plain: JsonrpcEventType = CoreEventType::IncomingReaction {
            chat_id: deltachat::chat::ChatId::new(10),
            contact_id: ContactId::new(20),
            msg_id: deltachat::message::MsgId::new(30),
            reaction: Reaction::new("👍"),
            note: None,
        }
        .into();
        let plain_val = serde_json::to_value(&ev_plain)?;
        assert_eq!(plain_val["reaction"], "👍");
        assert!(plain_val.get("note").is_none());

        let ev_note: JsonrpcEventType = CoreEventType::IncomingReaction {
            chat_id: deltachat::chat::ChatId::new(10),
            contact_id: ContactId::new(20),
            msg_id: deltachat::message::MsgId::new(30),
            reaction: Reaction::new("🔥"),
            note: Some("Awesome!".to_string()),
        }
        .into();
        let note_val = serde_json::to_value(&ev_note)?;
        assert_eq!(note_val["reaction"], "🔥");
        assert_eq!(note_val["note"], "Awesome!");

        // 2. JsonrpcReactions carries notesByContact and per-emoji notes (self first),
        //    and omits both when no notes are present.
        let mut by_contact = BTreeMap::new();
        by_contact.insert(ContactId::SELF, Reaction::new("🔥"));
        by_contact.insert(ContactId::new(42), Reaction::new("🔥"));
        let mut notes_by_contact = BTreeMap::new();
        notes_by_contact.insert(ContactId::SELF, "My note".to_string());
        notes_by_contact.insert(ContactId::new(42), "Peer note".to_string());
        let with_notes = JsonrpcReactions::from(Reactions {
            frequencies: vec![ReactionFrequency {
                reaction: Reaction::new("🔥"),
                count: 2,
                is_from_self: true,
            }],
            by_contact: by_contact.clone(),
            notes_by_contact,
        });
        let val = serde_json::to_value(&with_notes)?;
        assert_eq!(val["notesByContact"]["1"], "My note");
        assert_eq!(val["notesByContact"]["42"], "Peer note");
        assert_eq!(val["reactions"][0]["notes"][0]["contactId"], 1);
        assert_eq!(val["reactions"][0]["notes"][0]["isFromSelf"], true);
        assert_eq!(val["reactions"][0]["notes"][0]["note"], "My note");
        assert_eq!(val["reactions"][0]["notes"][1]["contactId"], 42);
        assert_eq!(val["reactions"][0]["notes"][1]["note"], "Peer note");

        let without_notes = JsonrpcReactions::from(Reactions {
            frequencies: vec![ReactionFrequency {
                reaction: Reaction::new("👍"),
                count: 1,
                is_from_self: true,
            }],
            by_contact,
            notes_by_contact: BTreeMap::new(),
        });
        let val_plain = serde_json::to_value(&without_notes)?;
        assert!(val_plain.get("notesByContact").is_none());
        assert!(val_plain["reactions"][0].get("notes").is_none());

        // 3. JSON-RPC method dispatch accepts send_reaction_with_note with 4 params.
        let tmp_dir = TempDir::new().unwrap().path().into();
        let mut accounts = Accounts::new(tmp_dir, true).await?;
        let acc_id = accounts.add_account().await?;
        let api = CommandApi::new(accounts);
        let (sender, receiver) = unbounded::<String>();
        let (client, mut rx) = RpcClient::new();
        let session = RpcSession::new(client, api);
        tokio::spawn(async move {
            while let Some(message) = rx.next().await {
                let message = serde_json::to_string(&message)?;
                sender.send(message).await?;
            }
            Ok::<(), anyhow::Error>(())
        });

        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "method": "send_reaction_with_note",
            "params": [acc_id, 999999, ["🚀"], "Ship it!"],
            "id": 1
        })
        .to_string();
        session.handle_incoming(&req).await;
        let resp: serde_json::Value = serde_json::from_str(&receiver.recv().await?)?;
        // Missing message ID returns an application error (-1), NOT MethodNotFound (-32601)
        // or InvalidParams (-32602).
        let code = resp["error"]["code"].as_i64().unwrap_or(0);
        assert_ne!(
            code, -32601,
            "send_reaction_with_note must be registered: {resp}"
        );
        assert_ne!(
            code, -32602,
            "send_reaction_with_note params must deserialize: {resp}"
        );

        Ok(())
    }

    use crate::api::types::chat_list::{CHATLIST_FIRST_SCREEN, ChatListItemFetchResult};
    use crate::api::types::color_int_to_hex_string;
    use crate::api::types::contact::ContactFreshness;
    use deltachat::chat::{Chat, ChatId, ChatVisibility, get_chat_contacts};
    use deltachat::chatlist::{Chatlist, get_last_message_for_chat};
    use deltachat::constants::Chattype;
    use deltachat::contact::Contact;
    use deltachat::context::Context as CoreContext;
    use num_traits::cast::ToPrimitive;
    use std::collections::HashMap;

    async fn reference_chat_list_item(
        ctx: &CoreContext,
        entry: u32,
    ) -> anyhow::Result<ChatListItemFetchResult> {
        use anyhow::Context as _;
        let chat_id = ChatId::new(entry);
        let fresh_message_counter = chat_id.get_fresh_msg_cnt(ctx).await?;

        if chat_id.is_archived_link() {
            return Ok(ChatListItemFetchResult::ArchiveLink {
                fresh_message_counter,
            });
        }

        let last_msgid = get_last_message_for_chat(ctx, chat_id).await?;

        let chat = Chat::load_from_db(ctx, chat_id).await.context("chat")?;
        let summary = Chatlist::get_summary2(ctx, chat_id, last_msgid, Some(&chat))
            .await
            .context("summary")?;

        let summary_text1 = summary.prefix.map_or_else(String::new, |s| s.to_string());
        let summary_text2 = summary.text.to_owned();

        let visibility = chat.get_visibility();

        let profile_image = chat
            .get_profile_image(ctx)
            .await?
            .map(|path| path.to_str().unwrap_or("invalid/path").to_owned());

        let (last_updated, message_type) = match last_msgid {
            Some(id) => {
                if let Some(last_message) =
                    deltachat::message::Message::load_from_db_optional(ctx, id).await?
                {
                    (
                        Some(last_message.get_timestamp() * 1000),
                        Some(last_message.get_viewtype().into()),
                    )
                } else {
                    (None, None)
                }
            }
            None => (None, None),
        };

        let (dm_chat_contact, freshness) = if chat.get_type() == Chattype::Single {
            let chat_contacts = get_chat_contacts(ctx, chat_id).await?;
            let contact = chat_contacts.first();
            let freshness = match contact {
                Some(contact) => Contact::get_by_id(ctx, *contact)
                    .await
                    .context("contact")?
                    .get_freshness()
                    .into(),
                None => ContactFreshness::Normal,
            };
            (contact.map(|contact_id| contact_id.to_u32()), freshness)
        } else {
            (None, ContactFreshness::Normal)
        };

        let color = color_int_to_hex_string(chat.get_color(ctx).await?);

        Ok(ChatListItemFetchResult::ChatListItem {
            id: chat_id.to_u32(),
            name: chat.get_name().to_owned(),
            profile_image: profile_image.clone(),
            avatar_path: profile_image,
            color,
            chat_type: chat.get_type().into(),
            last_updated,
            summary_text1,
            summary_text2,
            summary_status: summary.state.to_u32().expect("impossible"),
            is_group: chat.get_type() == Chattype::Group,
            fresh_message_counter,
            is_self_talk: chat.is_self_talk(),
            is_device_talk: chat.is_device_talk(),
            is_self_in_group: chat.is_self_in_chat(ctx).await?,
            is_sending_location: chat.is_sending_locations(),
            archived: visibility == ChatVisibility::Archived,
            is_archived: visibility == ChatVisibility::Archived,
            pinned: visibility == ChatVisibility::Pinned,
            is_pinned: visibility == ChatVisibility::Pinned,
            is_muted: chat.is_muted(),
            is_contact_request: chat.is_contact_request(),
            dm_chat_contact,
            freshness,
            last_message_type: message_type,
            last_message_id: last_msgid.map(|id| id.to_u32()),
        })
    }

    async fn rpc_call(
        session: &RpcSession<CommandApi>,
        receiver: &async_channel::Receiver<String>,
        id: u64,
        method: &str,
        params: serde_json::Value,
    ) -> anyhow::Result<serde_json::Value> {
        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
            "id": id,
        })
        .to_string();
        session.handle_incoming(&req).await;
        let resp: serde_json::Value = serde_json::from_str(&receiver.recv().await?)?;
        anyhow::ensure!(resp.get("error").is_none(), "RPC {method} failed: {resp}");
        Ok(resp["result"].clone())
    }

    #[allow(clippy::too_many_arguments)]
    async fn insert_fixture_msg(
        ctx: &CoreContext,
        chat_id: ChatId,
        from_id: deltachat::contact::ContactId,
        ts: i64,
        state: deltachat::message::MessageState,
        hidden: bool,
        viewtype: deltachat::message::Viewtype,
        text: &str,
    ) -> anyhow::Result<()> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let n = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let mid = format!("fixture-{n}@example.test");
        ctx.sql()
            .execute(
                "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, type, state, hidden, txt, rfc724_mid)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                (
                    chat_id,
                    from_id,
                    deltachat::contact::ContactId::SELF,
                    ts,
                    viewtype,
                    state,
                    hidden,
                    text,
                    mid,
                ),
            )
            .await?;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_chatlist_page_first_screen_and_batched_items() -> anyhow::Result<()> {
        use anyhow::Context as _;

        let tmp_dir = TempDir::new().unwrap().path().into();
        let mut accounts = Accounts::new(tmp_dir, true).await?;
        let acc_id = accounts.add_account().await?;
        let ctx = accounts.get_account(acc_id).context("account context")?;
        use deltachat::contact::ContactId;
        use deltachat::message::{MessageState, Viewtype};

        let mut contact_ids = Vec::new();
        let mut dm_chat_ids = Vec::new();
        for i in 0..65u32 {
            let cid = Contact::create(&ctx, &format!("User {i}"), &format!("user{i}@example.test"))
                .await?;
            contact_ids.push(cid);
            dm_chat_ids.push(ChatId::create_for_contact(&ctx, cid).await?);
        }
        let base_ts = 1_700_000_000i64;
        for (i, &chat_id) in dm_chat_ids.iter().take(25).enumerate() {
            let cid = contact_ids[i];
            let ts = base_ts + i64::try_from(i)? * 100;
            insert_fixture_msg(
                &ctx,
                chat_id,
                cid,
                ts,
                MessageState::InFresh,
                false,
                Viewtype::Text,
                "incoming fresh",
            )
            .await?;
            let last_state = if i % 3 == 0 {
                MessageState::OutPending
            } else {
                MessageState::InNoticed
            };
            insert_fixture_msg(
                &ctx,
                chat_id,
                if i % 3 == 0 { ContactId::SELF } else { cid },
                ts + 1,
                last_state,
                false,
                if i % 5 == 0 {
                    Viewtype::Image
                } else {
                    Viewtype::Text
                },
                "second message",
            )
            .await?;
            insert_fixture_msg(
                &ctx,
                chat_id,
                cid,
                ts + 50,
                MessageState::InSeen,
                true,
                Viewtype::Text,
                "hidden newer",
            )
            .await?;
        }
        let draft_chat = dm_chat_ids[30];
        insert_fixture_msg(
            &ctx,
            draft_chat,
            ContactId::SELF,
            base_ts + 50_000,
            MessageState::OutDraft,
            true,
            Viewtype::Text,
            "draft text",
        )
        .await?;
        let tie_chat = dm_chat_ids[31];
        insert_fixture_msg(
            &ctx,
            tie_chat,
            ContactId::SELF,
            base_ts + 60_000,
            MessageState::OutPending,
            false,
            Viewtype::File,
            "tie a",
        )
        .await?;
        insert_fixture_msg(
            &ctx,
            tie_chat,
            ContactId::SELF,
            base_ts + 60_000,
            MessageState::OutPending,
            false,
            Viewtype::File,
            "tie b",
        )
        .await?;

        let group_id = deltachat::chat::create_group(&ctx, "Test Group").await?;
        insert_fixture_msg(
            &ctx,
            group_id,
            contact_ids[0],
            base_ts + 70_000,
            MessageState::InFresh,
            false,
            Viewtype::Text,
            "group incoming",
        )
        .await?;

        let group_self = deltachat::chat::create_group(&ctx, "Self Last Group").await?;
        insert_fixture_msg(
            &ctx,
            group_self,
            ContactId::SELF,
            base_ts + 80_000,
            MessageState::OutPending,
            false,
            Viewtype::Text,
            "self last",
        )
        .await?;

        dm_chat_ids[0]
            .set_visibility(&ctx, ChatVisibility::Archived)
            .await?;

        let api = CommandApi::new(accounts);
        let (sender, receiver) = unbounded::<String>();
        let (client, mut rx) = RpcClient::new();
        let session = RpcSession::new(client, api);
        tokio::spawn(async move {
            while let Some(message) = rx.next().await {
                let message = serde_json::to_string(&message)?;
                sender.send(message).await?;
            }
            Ok::<(), anyhow::Error>(())
        });

        for list_flags in [None, Some(1u32)] {
            let flag_val = match list_flags {
                Some(f) => serde_json::json!(f),
                None => serde_json::Value::Null,
            };
            let ids_val = rpc_call(
                &session,
                &receiver,
                100 + u64::from(list_flags.is_some()),
                "get_chatlist_entries",
                serde_json::json!([acc_id, flag_val, null, null]),
            )
            .await?;
            let ids: Vec<u32> = serde_json::from_value(ids_val)?;
            assert!(!ids.is_empty());
            if list_flags.is_none() {
                assert!(ids.len() > CHATLIST_FIRST_SCREEN);
            }

            let mut entries = ids.clone();
            entries.push(999_999);

            let mut expected_map = HashMap::new();
            for &entry in &entries {
                let item = match reference_chat_list_item(&ctx, entry).await {
                    Ok(item) => item,
                    Err(err) => ChatListItemFetchResult::Error {
                        id: entry,
                        error: format!("{err:#}"),
                    },
                };
                expected_map.insert(entry, serde_json::to_value(item)?);
            }

            let batch_val = rpc_call(
                &session,
                &receiver,
                200 + u64::from(list_flags.is_some()),
                "get_chatlist_items_by_entries",
                serde_json::json!([acc_id, entries]),
            )
            .await?;
            let batch_obj = batch_val.as_object().context("items map")?;
            assert_eq!(batch_obj.len(), expected_map.len());
            for &entry in &entries {
                let exp = &expected_map[&entry];
                let got = batch_obj.get(&entry.to_string()).context("entry key")?;
                if exp["kind"] == "Error" {
                    assert_eq!(got["kind"], "Error");
                    assert_eq!(got["id"], entry);
                } else {
                    assert_eq!(got, exp, "item mismatch for chat {entry}");
                }
            }

            let page_val = rpc_call(
                &session,
                &receiver,
                300 + u64::from(list_flags.is_some()),
                "get_chatlist_page",
                serde_json::json!([acc_id, flag_val, null, null]),
            )
            .await?;
            let page_ids: Vec<u32> =
                serde_json::from_value(page_val["ids"].clone()).context("page ids")?;
            assert_eq!(page_ids, ids, "page ids must be ordered chatlist ids");
            let page_items = page_val["items"].as_object().context("page items")?;
            assert_eq!(page_items.len(), CHATLIST_FIRST_SCREEN.min(ids.len()));
            for (idx, id) in page_ids.iter().enumerate() {
                let got = page_items.get(&id.to_string());
                if idx < CHATLIST_FIRST_SCREEN {
                    assert_eq!(got, expected_map.get(id), "first-screen item {id}");
                } else {
                    assert!(
                        got.is_none(),
                        "row {idx} beyond first screen must not be hydrated"
                    );
                }
            }
        }

        Ok(())
    }
}

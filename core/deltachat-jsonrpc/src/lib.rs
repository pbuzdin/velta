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
}

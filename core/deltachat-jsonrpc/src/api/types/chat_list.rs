use std::collections::HashMap;

use anyhow::{Context, Result};
use deltachat::chat::{Chat, ChatId, ChatVisibility};
use deltachat::chatlist::{Chatlist, ChatlistItemBatchEntry, load_chatlist_item_batch};
use deltachat::constants::*;
use deltachat::contact::Contact;
use num_traits::cast::ToPrimitive;
use serde::Serialize;
use typescript_type_def::TypeDef;

use crate::api::types::contact::ContactFreshness;

use super::chat::JsonrpcChatType;
use super::color_int_to_hex_string;
use super::message::MessageViewtype;

#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(tag = "kind")]
pub enum ChatListItemFetchResult {
    #[serde(rename_all = "camelCase")]
    ChatListItem {
        id: u32,
        name: String,
        /// deprecated 2026-01, use profile_image instead
        avatar_path: Option<String>,
        profile_image: Option<String>,
        color: String,
        chat_type: JsonrpcChatType,
        last_updated: Option<i64>,
        summary_text1: String,
        summary_text2: String,
        summary_status: u32,

        /// deprecated 2025-07, use chat_type instead
        is_group: bool,
        fresh_message_counter: usize,
        is_self_talk: bool,
        is_device_talk: bool,
        is_sending_location: bool,
        /// deprecated 2026-01, load the chat and check `self_in_group` instead
        is_self_in_group: bool,
        /// deprecated 2026-01, use archived instead
        is_archived: bool,
        archived: bool,
        /// deprecated 2026-01, use pinned instead
        is_pinned: bool,
        pinned: bool,
        is_muted: bool,
        is_contact_request: bool,
        /// contact id if this is a dm chat (for view profile entry in context menu)
        dm_chat_contact: Option<u32>,
        freshness: ContactFreshness,
        last_message_type: Option<MessageViewtype>,
        last_message_id: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    ArchiveLink { fresh_message_counter: usize },
    #[serde(rename_all = "camelCase")]
    Error { id: u32, error: String },
}

/// Default number of leading chat ids hydrated by `get_chatlist_page` (#799).
pub(crate) const CHATLIST_FIRST_SCREEN: usize = 50;

/// Loads chat list rows for `entries` in bounded SQL batches per chunk.
///
/// Keys match the distinct input `entries`; order is carried by `get_chatlist_page`'s `ids`.
pub(crate) async fn get_chat_list_items_batch(
    ctx: &deltachat::context::Context,
    entries: &[u32],
) -> HashMap<u32, ChatListItemFetchResult> {
    let mut result: HashMap<u32, ChatListItemFetchResult> = HashMap::with_capacity(entries.len());
    for chunk in entries.chunks(400) {
        let mut real_ids: Vec<ChatId> = Vec::with_capacity(chunk.len());
        for &entry in chunk {
            let chat_id = ChatId::new(entry);
            if chat_id.is_archived_link() {
                let res = chat_id
                    .get_fresh_msg_cnt(ctx)
                    .await
                    .map(
                        |fresh_message_counter| ChatListItemFetchResult::ArchiveLink {
                            fresh_message_counter,
                        },
                    )
                    .unwrap_or_else(|err| ChatListItemFetchResult::Error {
                        id: entry,
                        error: format!("{err:#}"),
                    });
                result.insert(entry, res);
            } else {
                real_ids.push(chat_id);
            }
        }
        if real_ids.is_empty() {
            continue;
        }
        match load_chatlist_item_batch(ctx, &real_ids).await {
            Ok(rows) => {
                for (chat_id, row) in rows {
                    let id = chat_id.to_u32();
                    let item = match build_chat_list_item(ctx, row).await {
                        Ok(item) => item,
                        Err(err) => ChatListItemFetchResult::Error {
                            id,
                            error: format!("{err:#}"),
                        },
                    };
                    result.insert(id, item);
                }
            }
            Err(err) => {
                let error = format!("{err:#}");
                for chat_id in real_ids {
                    let id = chat_id.to_u32();
                    result.insert(
                        id,
                        ChatListItemFetchResult::Error {
                            id,
                            error: error.clone(),
                        },
                    );
                }
            }
        }
    }
    result
}

async fn build_chat_list_item(
    ctx: &deltachat::context::Context,
    row: Result<ChatlistItemBatchEntry>,
) -> Result<ChatListItemFetchResult> {
    let row = row.map_err(|err| err.context("summary"))?;
    let chat_id = row.chat_id;
    let chat = match row.chat {
        Some(chat) => chat,
        None => Chat::load_from_db(ctx, chat_id).await.context("chat")?,
    };
    let visibility = chat.get_visibility();

    let summary = Chatlist::get_summary_loaded(
        ctx,
        row.last_msg.as_ref(),
        row.last_contact.as_deref(),
        &chat,
    )
    .await
    .context("summary")?;
    let summary_text1 = summary.prefix.map_or_else(String::new, |s| s.to_string());
    let summary_text2 = summary.text.to_owned();

    let profile_image =
        if chat.is_device_talk() || chat.is_self_talk() || chat.get_type() != Chattype::Single {
            chat.get_profile_image(ctx).await?
        } else {
            match row.dm_contact.as_deref() {
                Some(contact) => contact.get_profile_image(ctx).await?,
                None => match row.dm_contact_id {
                    Some(cid) => {
                        Contact::get_by_id(ctx, cid)
                            .await?
                            .get_profile_image(ctx)
                            .await?
                    }
                    None => None,
                },
            }
        };

    let profile_image =
        profile_image.map(|path| path.to_str().unwrap_or("invalid/path").to_owned());

    let (last_updated, message_type) = match &row.last_msg {
        Some(last_message) => (
            Some(last_message.get_timestamp() * 1000),
            Some(last_message.get_viewtype().into()),
        ),
        None => (None, None),
    };

    let dm_contact = if chat.get_type() == Chattype::Single {
        match row.dm_contact {
            Some(c) => Some(c),
            None => match row.dm_contact_id {
                Some(cid) => Some(std::sync::Arc::new(
                    Contact::get_by_id(ctx, cid).await.context("contact")?,
                )),
                None => None,
            },
        }
    } else {
        None
    };
    let (dm_chat_contact, freshness) = if chat.get_type() == Chattype::Single {
        let freshness = match dm_contact.as_deref() {
            Some(contact) => contact.get_freshness().into(),
            None => ContactFreshness::Normal,
        };
        (dm_contact.as_ref().map(|c| c.id.to_u32()), freshness)
    } else {
        (None, ContactFreshness::Normal)
    };

    let color = if chat.get_type() == Chattype::Single {
        dm_contact.as_ref().map(|c| c.get_color()).unwrap_or(0)
    } else {
        chat.get_color(ctx).await?
    };
    let color = color_int_to_hex_string(color);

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
        summary_status: summary.state.to_u32().expect("impossible"), // idea and a function to transform the constant to strings? or return string enum
        is_group: chat.get_type() == Chattype::Group,
        fresh_message_counter: row.fresh_message_counter,
        is_self_talk: chat.is_self_talk(),
        is_device_talk: chat.is_device_talk(),
        is_self_in_group: row.is_self_in_chat,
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
        last_message_id: row.last_msgid.map(|id| id.to_u32()),
    })
}

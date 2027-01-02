//! # Chat list module.

use anyhow::{Context as _, Result, ensure};
use std::sync::LazyLock;

use crate::chat::{Chat, ChatId, ChatVisibility, update_special_chat_names};
use crate::constants::{
    Blocked, Chattype, DC_GCL_ADD_ALLDONE_HINT, DC_GCL_ARCHIVED_ONLY, DC_GCL_FOR_FORWARDING,
    DC_GCL_NO_SPECIALS,
};
use crate::contact::{Contact, ContactId};
use crate::context::Context;
use crate::log::warn;
use crate::message::{Message, MessageState, MsgId};
use crate::stock_str;
use crate::summary::Summary;

/// Regex to find out if a query should filter by unread messages.
pub static IS_UNREAD_FILTER: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"\bis:unread\b").unwrap());

/// An object representing a single chatlist in memory.
///
/// Chatlist objects contain chat IDs and, if possible, message IDs belonging to them.
/// The chatlist object is not updated; if you want an update, you have to recreate the object.
///
/// For a **typical chat overview**, the idea is to get the list of all chats via dc_get_chatlist()
/// without any listflags (see below) and to implement a "virtual list" or so
/// (the count of chats is known by chatlist.len()).
///
/// Only for the items that are in view (the list may have several hundreds chats),
/// the UI should call chatlist.get_summary() then.
/// chatlist.get_summary() provides all elements needed for painting the item.
///
/// On a click of such an item, the UI should change to the chat view
/// and get all messages from this view via dc_get_chat_msgs().
/// Again, a "virtual list" is created (the count of messages is known)
/// and for each messages that is scrolled into view, dc_get_msg() is called then.
///
/// Why no listflags?
/// Without listflags, dc_get_chatlist() adds the archive "link" automatically as needed.
/// The UI can just render these items differently then.
#[derive(Debug)]
pub struct Chatlist {
    /// Stores pairs of `chat_id, message_id`
    ids: Vec<(ChatId, Option<MsgId>)>,
}

impl Chatlist {
    /// Get a list of chats.
    /// The list can be filtered by query parameters.
    ///
    /// The list is already sorted and starts with the most recent chat in use.
    /// The sorting takes care of invalid sending dates, drafts and chats without messages.
    /// Clients should not try to re-sort the list as this would be an expensive action
    /// and would result in inconsistencies between clients.
    ///
    /// To get information about each entry, use eg. chatlist.get_summary().
    ///
    /// By default, the function adds some special entries to the list.
    /// These special entries can be identified by the ID returned by chatlist.get_chat_id():
    /// - ChatId::ARCHIVED_LINK (6) - this special chat is present if the user has
    ///   archived *any* chat using dc_set_chat_visibility(). The UI should show a link as
    ///   "Show archived chats", if the user clicks this item, the UI should show a
    ///   list of all archived chats that can be created by this function hen using
    ///   the DC_GCL_ARCHIVED_ONLY flag.
    /// - ChatId::ALLDONE_HINT (7) - this special chat is present
    ///   if DC_GCL_ADD_ALLDONE_HINT is added to listflags
    ///   and if there are only archived chats.
    ///
    /// The `listflags` is a combination of flags:
    /// - if the flag DC_GCL_ARCHIVED_ONLY is set, only archived chats are returned.
    ///   if DC_GCL_ARCHIVED_ONLY is not set, only unarchived chats are returned and
    ///   the pseudo-chat ChatId::ARCHIVED_LINK is added if there are *any* archived
    ///   chats
    /// - the flag DC_GCL_FOR_FORWARDING sorts "Saved messages" to the top of the chatlist
    ///   and hides the device-chat, contact requests and incoming broadcasts.
    ///   typically used on forwarding, may be combined with DC_GCL_NO_SPECIALS
    /// - if the flag DC_GCL_NO_SPECIALS is set, archive link is not added
    ///   to the list (may be used eg. for selecting chats on forwarding, the flag is
    ///   not needed when DC_GCL_ARCHIVED_ONLY is already set)
    /// - if the flag DC_GCL_ADD_ALLDONE_HINT is set, ChatId::ALLDONE_HINT
    ///   is added as needed.
    ///
    /// `query`: An optional query for filtering the list. Only chats matching this query
    /// are returned. When `is:unread` is contained in the query, the chatlist is
    /// filtered such that only chats with unread messages show up.
    ///
    /// `query_contact_id`: An optional contact ID for filtering the list. Only chats including this contact ID
    /// are returned.
    pub async fn try_load(
        context: &Context,
        listflags: usize,
        query: Option<&str>,
        query_contact_id: Option<ContactId>,
    ) -> Result<Self> {
        let flag_archived_only = 0 != listflags & DC_GCL_ARCHIVED_ONLY;
        let flag_for_forwarding = 0 != listflags & DC_GCL_FOR_FORWARDING;
        let flag_no_specials = 0 != listflags & DC_GCL_NO_SPECIALS;
        let flag_add_alldone_hint = 0 != listflags & DC_GCL_ADD_ALLDONE_HINT;

        let process_row = |row: &rusqlite::Row| {
            let chat_id: ChatId = row.get(0)?;
            let msg_id: Option<MsgId> = row.get(1)?;
            Ok((chat_id, msg_id))
        };

        let skip_id = if flag_for_forwarding {
            ChatId::lookup_by_contact(context, ContactId::DEVICE)
                .await?
                .unwrap_or_default()
        } else {
            ChatId::new(0)
        };

        macro_rules! last_visible_msg_id_in {
            ($chat_id:expr) => {
                concat!(
                    "
(SELECT id FROM msgs WHERE
    -- state=`OutDraft`.
    state=19 AND hidden=1 AND chat_id=",
                    $chat_id,
                    " OR
    -- `InFresh`...`OutDelivered` inclusive, except `OutDraft`.
    state IN (10,13,16,20,24,26) AND hidden=0 AND chat_id=",
                    $chat_id,
                    "
ORDER BY timestamp DESC, id DESC LIMIT 1)"
                )
            };
        }
        // The list starts with the newest chats.
        //
        // The query shows messages from blocked contacts in
        // groups. Otherwise it would be hard to follow conversations.
        let ids = if let Some(query_contact_id) = query_contact_id {
            // show chats shared with a given contact
            context.sql.query_map_vec(concat!(
                "SELECT c.id, m.id
                 FROM chats c
                 LEFT JOIN msgs m
                        ON c.id=m.chat_id
                       AND m.id=", last_visible_msg_id_in!("c.id"), "
                 WHERE c.id>9
                   AND c.blocked!=1
                   AND c.id IN(SELECT chat_id FROM chats_contacts WHERE contact_id=? AND add_timestamp >= remove_timestamp)
                 ORDER BY c.archived=? DESC, IFNULL(NULLIF(m.timestamp,0),c.created_timestamp) DESC, m.id DESC"),
                (query_contact_id, ChatVisibility::Pinned),
                process_row,
            ).await?
        } else if flag_archived_only {
            // show archived chats
            // (this includes the archived device-chat; we could skip it,
            // however, then the number of archived chats do not match, which might be even more irritating.
            // and adapting the number requires larger refactorings and seems not to be worth the effort)
            context
                .sql
                .query_map_vec(
                    concat!(
                        "
                 SELECT c.id, m.id
                 FROM chats c
                 LEFT JOIN msgs m
                        ON c.id=m.chat_id
                       AND m.id=",
                        last_visible_msg_id_in!("c.id"),
                        "
                 WHERE c.id>9
                   AND c.blocked!=1
                   AND c.archived=1
                 ORDER BY IFNULL(NULLIF(m.timestamp,0),c.created_timestamp) DESC, m.id DESC"
                    ),
                    (),
                    process_row,
                )
                .await?
        } else if let Some(query) = query {
            let mut query = query.trim().to_string();
            ensure!(!query.is_empty(), "query mustn't be empty");
            let only_unread = IS_UNREAD_FILTER.find(&query).is_some();
            query = IS_UNREAD_FILTER.replace(&query, "").trim().to_string();

            // allow searching over special names that may change at any time
            // when the ui calls set_stock_translation()
            if let Err(err) = update_special_chat_names(context).await {
                warn!(context, "Cannot update special chat names: {err:#}.")
            }

            let str_like_cmd = format!("%{}%", query.to_lowercase());
            context
                .sql
                .query_map_vec(concat!(
                    "SELECT c.id, m.id
                 FROM chats c
                 LEFT JOIN msgs m
                        ON c.id=m.chat_id
                       AND m.id=", last_visible_msg_id_in!("c.id"), "
                 WHERE c.id>9 AND c.id!=?
                   AND c.blocked!=1
                   AND IFNULL(c.name_normalized,c.name) LIKE ?
                   AND (NOT ? OR EXISTS (SELECT 1 FROM msgs m WHERE m.chat_id = c.id AND m.state == ? AND hidden=0))
                 ORDER BY IFNULL(NULLIF(m.timestamp,0),c.created_timestamp) DESC, m.id DESC"),
                    (skip_id, str_like_cmd, only_unread, MessageState::InFresh),
                    process_row,
                )
                .await?
        } else {
            let mut ids = if flag_for_forwarding {
                let sort_id_up = ChatId::lookup_by_contact(context, ContactId::SELF)
                    .await?
                    .unwrap_or_default();
                let process_row = |row: &rusqlite::Row| {
                    let chat_id: ChatId = row.get(0)?;
                    let typ: Chattype = row.get(1)?;
                    let msg_id: Option<MsgId> = row.get(2)?;
                    Ok((chat_id, typ, msg_id))
                };
                let process_rows = |rows: rusqlite::AndThenRows<_>| {
                    rows.filter_map(|row: std::result::Result<(_, Chattype, _), _>| match row {
                        Ok((chat_id, typ, msg_id)) => {
                            if typ == Chattype::InBroadcast {
                                None
                            } else {
                                Some(Ok((chat_id, msg_id)))
                            }
                        }
                        Err(e) => Some(Err(e)),
                    })
                    .collect::<std::result::Result<Vec<_>, _>>()
                };
                context.sql.query_map(concat!(
                    "SELECT c.id, c.type, m.id
                     FROM chats c
                     LEFT JOIN msgs m
                            ON c.id=m.chat_id
                           AND m.id=", last_visible_msg_id_in!("c.id"), "
                     WHERE c.id>9 AND c.id!=?
                       AND c.blocked=0
                       AND NOT c.archived=?
                       AND (c.type!=? OR c.id IN(SELECT chat_id FROM chats_contacts WHERE contact_id=? AND add_timestamp >= remove_timestamp))
                     ORDER BY c.id=? DESC, c.archived=? DESC, IFNULL(NULLIF(m.timestamp,0),c.created_timestamp) DESC, m.id DESC"),
                    (
                        skip_id, ChatVisibility::Archived,
                        Chattype::Group, ContactId::SELF,
                        sort_id_up, ChatVisibility::Pinned,
                    ),
                    process_row,
                    process_rows,
                ).await?
            } else {
                //  show normal chatlist
                context.sql.query_map_vec(concat!(
                    "SELECT c.id, m.id
                     FROM chats c
                     LEFT JOIN msgs m
                            ON c.id=m.chat_id
                           AND m.id=", last_visible_msg_id_in!("c.id"), "
                     WHERE c.id>9 AND c.id!=?
                       AND (c.blocked=0 OR c.blocked=2)
                       AND NOT c.archived=?
                     ORDER BY c.id=0 DESC, c.archived=? DESC, IFNULL(NULLIF(m.timestamp,0),c.created_timestamp) DESC, m.id DESC"),
                    (skip_id, ChatVisibility::Archived, ChatVisibility::Pinned),
                    process_row,
                ).await?
            };
            if !flag_no_specials && get_archived_cnt(context).await? > 0 {
                if ids.is_empty() && flag_add_alldone_hint {
                    ids.push((ChatId::ALLDONE_HINT, None));
                }
                ids.insert(0, (ChatId::ARCHIVED_LINK, None));
            }
            ids
        };

        Ok(Chatlist { ids })
    }

    /// Find out the number of chats.
    pub fn len(&self) -> usize {
        self.ids.len()
    }

    /// Returns true if chatlist is empty.
    pub fn is_empty(&self) -> bool {
        self.ids.is_empty()
    }

    /// Get a single chat ID of a chatlist.
    ///
    /// To get the message object from the message ID, use dc_get_chat().
    pub fn get_chat_id(&self, index: usize) -> Result<ChatId> {
        let (chat_id, _msg_id) = self
            .ids
            .get(index)
            .context("chatlist index is out of range")?;
        Ok(*chat_id)
    }

    /// Get a single message ID of a chatlist.
    ///
    /// To get the message object from the message ID, use dc_get_msg().
    pub fn get_msg_id(&self, index: usize) -> Result<Option<MsgId>> {
        let (_chat_id, msg_id) = self
            .ids
            .get(index)
            .context("chatlist index is out of range")?;
        Ok(*msg_id)
    }

    /// Returns a summary for a given chatlist index.
    pub async fn get_summary(
        &self,
        context: &Context,
        index: usize,
        chat: Option<&Chat>,
    ) -> Result<Summary> {
        // The summary is created by the chat, not by the last message.
        // This is because we may want to display drafts here or stuff as
        // "is typing".
        // Also, sth. as "No messages" would not work if the summary comes from a message.
        let (chat_id, lastmsg_id) = self
            .ids
            .get(index)
            .context("chatlist index is out of range")?;
        Chatlist::get_summary2(context, *chat_id, *lastmsg_id, chat).await
    }

    /// Returns a summary for a given chatlist item.
    pub async fn get_summary2(
        context: &Context,
        chat_id: ChatId,
        lastmsg_id: Option<MsgId>,
        chat: Option<&Chat>,
    ) -> Result<Summary> {
        let chat_loaded: Chat;
        let chat = if let Some(chat) = chat {
            chat
        } else {
            let chat = Chat::load_from_db(context, chat_id).await?;
            chat_loaded = chat;
            &chat_loaded
        };

        let lastmsg = if let Some(lastmsg_id) = lastmsg_id {
            // Message may be deleted by the time we try to load it,
            // so use `load_from_db_optional` instead of `load_from_db`.
            Message::load_from_db_optional(context, lastmsg_id)
                .await
                .context("Loading message failed")?
        } else {
            None
        };

        let lastcontact = if let Some(lastmsg) = &lastmsg {
            if lastmsg.from_id == ContactId::SELF {
                None
            } else if chat.typ == Chattype::Group || chat.is_self_talk() {
                let lastcontact = Contact::get_by_id(context, lastmsg.from_id)
                    .await
                    .context("loading contact failed")?;
                Some(lastcontact)
            } else {
                None
            }
        } else {
            None
        };

        Self::get_summary_loaded(context, lastmsg.as_ref(), lastcontact.as_ref(), chat).await
    }

    /// Builds a chatlist summary from already-loaded last message and sender contact.
    pub async fn get_summary_loaded(
        context: &Context,
        lastmsg: Option<&Message>,
        lastcontact: Option<&Contact>,
        chat: &Chat,
    ) -> Result<Summary> {
        if chat.id.is_archived_link() {
            Ok(Default::default())
        } else if let Some(lastmsg) = lastmsg.filter(|msg| msg.from_id != ContactId::UNDEFINED) {
            Summary::new_with_reaction_details(context, lastmsg, chat, lastcontact).await
        } else {
            Ok(Summary {
                text: stock_str::no_messages(context),
                ..Default::default()
            })
        }
    }

    /// Returns chatlist item position for the given chat ID.
    pub fn get_index_for_id(&self, id: ChatId) -> Option<usize> {
        self.ids.iter().position(|(chat_id, _)| chat_id == &id)
    }

    /// An iterator visiting all chatlist items.
    pub fn iter(&self) -> impl Iterator<Item = &(ChatId, Option<MsgId>)> {
        self.ids.iter()
    }
}

/// Preloaded inputs for one chat-list item, assembled without per-chat SQL lookups.
#[derive(Debug)]
pub struct ChatlistItemBatchEntry {
    /// Chat id.
    pub chat_id: ChatId,
    /// Fresh incoming message count.
    pub fresh_message_counter: usize,
    /// Loaded chat, `None` when the chat row is missing.
    pub chat: Option<Chat>,
    /// Last message id for the chat.
    pub last_msgid: Option<MsgId>,
    /// Last message loaded once, `None` when absent or trashed.
    pub last_msg: Option<Message>,
    /// Preloaded sender contact for the summary, if needed.
    pub last_contact: Option<std::sync::Arc<Contact>>,
    /// First chat contact id (`get_chat_contacts().first()`), if any.
    pub dm_contact_id: Option<ContactId>,
    /// Preloaded first chat contact, if found.
    pub dm_contact: Option<std::sync::Arc<Contact>>,
    /// `Chat::is_self_in_chat` computed in bulk.
    pub is_self_in_chat: bool,
}

/// Loads batch inputs for non-archive-link chats with constant SQL round trips per chunk.
///
/// Output has one entry per distinct non-archive-link id in first-seen order.
pub async fn load_chatlist_item_batch(
    context: &Context,
    chat_ids: &[ChatId],
) -> Result<Vec<(ChatId, Result<ChatlistItemBatchEntry>)>> {
    use std::collections::{HashMap, HashSet};
    use std::sync::Arc;

    let mut seen = HashSet::new();
    let unique: Vec<ChatId> = chat_ids
        .iter()
        .copied()
        .filter(|id| !id.is_archived_link() && seen.insert(*id))
        .collect();

    let mut out = Vec::with_capacity(unique.len());
    for chunk in unique.chunks(400) {
        if chunk.is_empty() {
            continue;
        }
        use num_traits::ToPrimitive;
        use rusqlite::types::Value;

        let marks = vec!["?"; chunk.len()].join(", ");
        let mut chats_map = Chat::load_many_from_db(context, chunk).await?;

        let mut id_params = Vec::with_capacity(chunk.len().saturating_add(1));
        for id in chunk {
            id_params.push(Value::from(i64::from(id.to_u32())));
        }

        let mut fresh_params = Vec::with_capacity(chunk.len().saturating_add(1));
        fresh_params.push(Value::from(
            MessageState::InFresh.to_i64().unwrap_or_default(),
        ));
        fresh_params.extend(id_params.iter().cloned());
        let fresh_rows: Vec<(ChatId, i64)> = context
            .sql
            .query_map_vec(
                &format!(
                    "SELECT chat_id, COUNT(*) FROM msgs WHERE state=? AND hidden=0 AND chat_id IN ({marks}) GROUP BY chat_id"
                ),
                rusqlite::params_from_iter(fresh_params),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .await?;
        let mut fresh_map: HashMap<ChatId, usize> = HashMap::with_capacity(chunk.len());
        for (cid, count) in fresh_rows {
            fresh_map.insert(cid, usize::try_from(count)?);
        }

        // Chat ids bind to the VALUES rows first, then the draft state.
        let mut last_params = Vec::with_capacity(chunk.len().saturating_add(1));
        last_params.extend(id_params.iter().cloned());
        last_params.push(Value::from(
            MessageState::OutDraft.to_i64().unwrap_or_default(),
        ));
        let values = vec!["(?)"; chunk.len()].join(", ");
        let last_rows: Vec<(ChatId, MsgId)> = context
            .sql
            .query_map_vec(
                &format!(
                    // One indexed top-1 seek per chat. A ROW_NUMBER() window
                    // over `chat_id IN (...)` cannot push the top-1 down, so it
                    // reads every message of every listed chat and sorts them
                    // into a temp B-tree.
                    "WITH c(chat_id) AS (VALUES {values})
                     SELECT chat_id, id FROM (
                       SELECT c.chat_id, (
                         SELECT m.id FROM msgs m
                         WHERE m.chat_id = c.chat_id AND (m.hidden=0 OR m.state=?)
                         ORDER BY m.timestamp DESC, m.id DESC LIMIT 1
                       ) AS id FROM c
                     ) WHERE id IS NOT NULL"
                ),
                rusqlite::params_from_iter(last_params),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .await?;
        let last_id_map: HashMap<ChatId, MsgId> = last_rows.into_iter().collect();

        let contact_rows: Vec<(ChatId, ContactId)> = context
            .sql
            .query_map_vec(
                &format!(
                    "SELECT cc.chat_id, cc.contact_id
                       FROM chats_contacts cc
                       LEFT JOIN contacts c ON c.id=cc.contact_id
                      WHERE cc.chat_id IN ({marks}) AND cc.add_timestamp >= cc.remove_timestamp
                      ORDER BY cc.chat_id, c.id=1, c.last_seen DESC, c.id DESC"
                ),
                rusqlite::params_from_iter(id_params),
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .await?;
        let mut first_contact: HashMap<ChatId, ContactId> = HashMap::new();
        let mut self_members: HashSet<ChatId> = HashSet::new();
        for (cid, contact_id) in contact_rows {
            if contact_id == ContactId::SELF {
                self_members.insert(cid);
            }
            first_contact.entry(cid).or_insert(contact_id);
        }

        let mut scalars = Vec::with_capacity(chunk.len());
        for chat_id in chunk {
            let is_self_in_chat = match chats_map.get(chat_id).map(|c| c.typ) {
                Some(Chattype::Single | Chattype::OutBroadcast) => true,
                Some(_) => self_members.contains(chat_id),
                None => false,
            };
            scalars.push((
                *chat_id,
                fresh_map.get(chat_id).copied().unwrap_or(0),
                last_id_map.get(chat_id).copied(),
                first_contact.get(chat_id).copied(),
                is_self_in_chat,
            ));
        }

        let mut last_ids: Vec<MsgId> = Vec::new();
        for (_, _, last_msgid, _, _) in &scalars {
            if let Some(mid) = last_msgid {
                last_ids.push(*mid);
            }
        }
        let mut msg_map = Message::load_many_from_db(context, &last_ids).await?;

        let mut contact_ids: Vec<ContactId> = Vec::new();
        let mut last_msgs: HashMap<ChatId, (Option<MsgId>, Option<Message>)> = HashMap::new();
        for (chat_id, _, last_msgid, dm_contact_id, _) in &scalars {
            if let Some(chat) = chats_map.get(chat_id)
                && chat.typ == Chattype::Single
                && let Some(cid) = dm_contact_id
            {
                contact_ids.push(*cid);
            }
            let last_msg = last_msgid.and_then(|mid| msg_map.remove(&mid));
            if let Some(m) = &last_msg
                && m.from_id != ContactId::SELF
                && chats_map
                    .get(chat_id)
                    .is_some_and(|c| c.typ == Chattype::Group || c.is_self_talk())
            {
                contact_ids.push(m.from_id);
            }
            last_msgs.insert(*chat_id, (*last_msgid, last_msg));
        }

        let contact_map: HashMap<ContactId, Arc<Contact>> =
            Contact::get_many_by_id(context, &contact_ids)
                .await?
                .into_iter()
                .map(|(k, v)| (k, Arc::new(v)))
                .collect();

        for (chat_id, fresh_message_counter, _, dm_contact_id, is_self_in_chat) in scalars {
            let row_res: Result<ChatlistItemBatchEntry> = async {
                let chat = chats_map.remove(&chat_id);
                let (last_msgid, last_msg) = last_msgs.remove(&chat_id).unwrap_or((None, None));
                let last_contact_id = last_msg.as_ref().and_then(|m| {
                    if m.from_id != ContactId::SELF
                        && chat
                            .as_ref()
                            .is_some_and(|c| c.typ == Chattype::Group || c.is_self_talk())
                    {
                        Some(m.from_id)
                    } else {
                        None
                    }
                });
                let last_contact = match last_contact_id {
                    Some(cid) => match contact_map.get(&cid) {
                        Some(c) => Some(Arc::clone(c)),
                        None => Some(Arc::new(
                            Contact::get_by_id(context, cid)
                                .await
                                .context("loading contact failed")?,
                        )),
                    },
                    None => None,
                };
                let dm_contact =
                    dm_contact_id.and_then(|cid| contact_map.get(&cid).map(Arc::clone));
                Ok(ChatlistItemBatchEntry {
                    chat_id,
                    fresh_message_counter,
                    chat,
                    last_msgid,
                    last_msg,
                    last_contact,
                    dm_contact_id,
                    dm_contact,
                    is_self_in_chat,
                })
            }
            .await;
            out.push((chat_id, row_res));
        }
    }
    Ok(out)
}

/// Returns the number of archived chats
pub async fn get_archived_cnt(context: &Context) -> Result<usize> {
    let count = context
        .sql
        .count(
            "SELECT COUNT(*) FROM chats WHERE blocked!=? AND archived=?;",
            (Blocked::Yes, ChatVisibility::Archived),
        )
        .await?;
    Ok(count)
}

/// Gets the last message of a chat, the message that would also be displayed in the ChatList
/// Used for passing to `deltachat::chatlist::Chatlist::get_summary2`
pub async fn get_last_message_for_chat(
    context: &Context,
    chat_id: ChatId,
) -> Result<Option<MsgId>> {
    context
        .sql
        .query_get_value(
            "SELECT id
                FROM msgs
                WHERE chat_id=?2
                AND (hidden=0 OR state=?1)
                ORDER BY timestamp DESC, id DESC LIMIT 1",
            (MessageState::OutDraft, chat_id),
        )
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::save_msgs;
    use crate::chat::{
        add_contact_to_chat, create_broadcast, create_group, get_chat_contacts,
        remove_contact_from_chat, send_text_msg, set_chat_name,
    };
    use crate::config::Config;

    use crate::securejoin::get_securejoin_qr;
    use crate::stock_str::StockMessage;
    use crate::test_utils::TestContext;
    use crate::test_utils::TestContextManager;
    use crate::tools::SystemTime;
    use std::time::Duration;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_try_load() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let bob = &tcm.bob().await;
        let chat_id1 = create_group(bob, "a chat").await.unwrap();
        let chat_id2 = create_group(bob, "b chat").await.unwrap();
        let chat_id3 = create_group(bob, "c chat").await.unwrap();

        // check that the chatlist starts with the most recent message
        let chats = Chatlist::try_load(bob, 0, None, None).await.unwrap();
        assert_eq!(chats.len(), 3);
        assert_eq!(chats.get_chat_id(0).unwrap(), chat_id3);
        assert_eq!(chats.get_chat_id(1).unwrap(), chat_id2);
        assert_eq!(chats.get_chat_id(2).unwrap(), chat_id1);

        SystemTime::shift(Duration::from_secs(5));

        // New drafts are sorted to the top
        // We have to set a draft on the other two messages, too, as
        // chat timestamps are only exact to the second and sorting by timestamp
        // would not work.
        // Message timestamps are "smeared" and unique, so we don't have this problem
        // if we have any message (can be a draft) in all chats.
        // Instead of setting drafts for chat_id1 and chat_id3, we could also sleep
        // 2s here.
        for chat_id in &[chat_id1, chat_id3, chat_id2] {
            let mut msg = Message::new_text("hello".to_string());
            chat_id.set_draft(bob, Some(&mut msg)).await.unwrap();
        }

        let chats = Chatlist::try_load(bob, 0, None, None).await.unwrap();
        assert_eq!(chats.get_chat_id(0).unwrap(), chat_id2);

        // check chatlist query and archive functionality
        let chats = Chatlist::try_load(bob, 0, Some("b"), None).await.unwrap();
        assert_eq!(chats.len(), 1);

        // receive a message from alice
        let alice = &tcm.alice().await;
        let alice_chat_id = create_group(alice, "alice chat").await.unwrap();
        add_contact_to_chat(
            alice,
            alice_chat_id,
            alice.add_or_lookup_contact_id(bob).await,
        )
        .await
        .unwrap();
        send_text_msg(alice, alice_chat_id, "hi".into())
            .await
            .unwrap();
        let sent_msg = alice.pop_sent_msg().await;

        bob.recv_msg(&sent_msg).await;
        let chats = Chatlist::try_load(bob, 0, Some("is:unread"), None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 1);

        let chats = Chatlist::try_load(bob, DC_GCL_ARCHIVED_ONLY, None, None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 0);

        chat_id1
            .set_visibility(bob, ChatVisibility::Archived)
            .await
            .ok();
        let chats = Chatlist::try_load(bob, DC_GCL_ARCHIVED_ONLY, None, None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 1);

        let chat_id = create_group(bob, "Δ-chat").await.unwrap();
        let chats = Chatlist::try_load(bob, 0, Some("δ"), None).await?;
        assert_eq!(chats.len(), 1);
        assert_eq!(chats.ids[0].0, chat_id);
        set_chat_name(bob, chat_id, "abcδe").await?;
        let chats = Chatlist::try_load(bob, 0, Some("Δ"), None).await?;
        assert_eq!(chats.len(), 1);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_sort_self_talk_up_on_forward() {
        let t = TestContext::new_alice().await;
        t.update_device_chats().await.unwrap();
        create_group(&t, "a chat").await.unwrap();

        let chats = Chatlist::try_load(&t, 0, None, None).await.unwrap();
        assert_eq!(chats.len(), 3);
        assert!(
            !Chat::load_from_db(&t, chats.get_chat_id(0).unwrap())
                .await
                .unwrap()
                .is_self_talk()
        );

        let chats = Chatlist::try_load(&t, DC_GCL_FOR_FORWARDING, None, None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 2); // device chat cannot be written and is skipped on forwarding
        assert!(
            Chat::load_from_db(&t, chats.get_chat_id(0).unwrap())
                .await
                .unwrap()
                .is_self_talk()
        );

        remove_contact_from_chat(&t, chats.get_chat_id(1).unwrap(), ContactId::SELF)
            .await
            .unwrap();
        let chats = Chatlist::try_load(&t, DC_GCL_FOR_FORWARDING, None, None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 1);
    }

    /// Test that DC_CHAT_TYPE_IN_BROADCAST are hidden
    /// and DC_CHAT_TYPE_OUT_BROADCAST are shown in chatlist for forwarding.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_broadcast_visiblity_on_forward() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        let alice_broadcast_a_id = create_broadcast(alice, "Channel Alice".to_string()).await?;
        let qr = get_securejoin_qr(alice, Some(alice_broadcast_a_id))
            .await
            .unwrap();
        let bob_broadcast_a_id = tcm.exec_securejoin_qr(bob, alice, &qr).await;
        let bob_broadcast_b_id = create_broadcast(bob, "Channel Bob".to_string()).await?;

        let chats = Chatlist::try_load(bob, DC_GCL_FOR_FORWARDING, None, None)
            .await
            .unwrap();

        assert!(
            !chats
                .iter()
                .any(|(chat_id, _)| chat_id == &bob_broadcast_a_id),
            "alice broadcast is not shown in bobs forwarding chatlist"
        );
        assert!(
            chats
                .iter()
                .any(|(chat_id, _)| chat_id == &bob_broadcast_b_id),
            "bobs own broadcast is shown in his forwarding chatlist"
        );

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_search_special_chat_names() {
        let t = TestContext::new_alice().await;
        t.update_device_chats().await.unwrap();

        let chats = Chatlist::try_load(&t, 0, Some("t-1234-s"), None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 0);
        let chats = Chatlist::try_load(&t, 0, Some("t-5678-b"), None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 0);

        t.set_stock_translation(StockMessage::SavedMessages, "test-1234-save".to_string())
            .unwrap();
        let chats = Chatlist::try_load(&t, 0, Some("t-1234-s"), None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 1);

        t.set_stock_translation(StockMessage::DeviceMessages, "test-5678-babbel".to_string())
            .unwrap();
        let chats = Chatlist::try_load(&t, 0, Some("t-5678-b"), None)
            .await
            .unwrap();
        assert_eq!(chats.len(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_search_single_chat() -> anyhow::Result<()> {
        let mut tcm = TestContextManager::new();
        let t = tcm.alice().await;
        let bob = tcm.bob().await;
        bob.set_config(Config::Displayname, Some("Bob Authname"))
            .await?;

        tcm.send_recv(&bob, &t, "hello foo").await;

        let chats = Chatlist::try_load(&t, 0, Some("Bob Authname"), None).await?;
        // Contact request should be searchable
        assert_eq!(chats.len(), 1);

        let msg = t.get_last_msg().await;
        let chat_id = msg.get_chat_id();
        chat_id.accept(&t).await.unwrap();

        let contacts = get_chat_contacts(&t, chat_id).await?;
        let contact_id = *contacts.first().unwrap();
        let chat = Chat::load_from_db(&t, chat_id).await?;
        assert_eq!(chat.get_name(), "Bob Authname");

        // check, the single chat can be found using chatlist search query
        let chats = Chatlist::try_load(&t, 0, Some("bob authname"), None).await?;
        assert_eq!(chats.len(), 1);
        assert_eq!(chats.get_chat_id(0).unwrap(), chat_id);

        // change the name of the contact; this also changes the name of the single chat
        contact_id.set_name(&t, "Bob Nickname").await?;
        let chat = Chat::load_from_db(&t, chat_id).await?;
        assert_eq!(chat.get_name(), "Bob Nickname");
        let chats = Chatlist::try_load(&t, 0, Some("bob authname"), None).await?;
        assert_eq!(chats.len(), 0);
        let chats = Chatlist::try_load(&t, 0, Some("bob nickname"), None).await?;
        assert_eq!(chats.len(), 1);

        // revert contact to authname, this again changes the name of the single chat
        contact_id.set_name(&t, "").await?;
        let chat = Chat::load_from_db(&t, chat_id).await?;
        assert_eq!(chat.get_name(), "Bob Authname");
        let chats = Chatlist::try_load(&t, 0, Some("bob authname"), None).await?;
        assert_eq!(chats.len(), 1);
        let chats = Chatlist::try_load(&t, 0, Some("bob nickname"), None).await?;
        assert_eq!(chats.len(), 0);

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_search_single_chat_without_authname() -> anyhow::Result<()> {
        let mut tcm = TestContextManager::new();
        let t = tcm.alice().await;
        let bob = tcm.bob().await;

        // receive a single chat message without authname set
        tcm.send_recv(&bob, &t, "hello foo").await;

        let msg = t.get_last_msg().await;
        let chat_id = msg.get_chat_id();
        chat_id.accept(&t).await.unwrap();
        let contacts = get_chat_contacts(&t, chat_id).await?;
        let contact_id = *contacts.first().unwrap();
        let chat = Chat::load_from_db(&t, chat_id).await?;
        assert_eq!(chat.get_name(), "bob@example.net");

        // check, the single chat can be found using chatlist search query
        let chats = Chatlist::try_load(&t, 0, Some("bob@example.net"), None).await?;
        assert_eq!(chats.len(), 1);
        assert_eq!(chats.get_chat_id(0)?, chat_id);

        // change the name of the contact; this also changes the name of the single chat
        contact_id.set_name(&t, "Bob Nickname").await?;
        let chat = Chat::load_from_db(&t, chat_id).await?;
        assert_eq!(chat.get_name(), "Bob Nickname");
        let chats = Chatlist::try_load(&t, 0, Some("bob@example.net"), None).await?;
        assert_eq!(chats.len(), 0); // email-addresses are searchable in contacts, not in chats
        let chats = Chatlist::try_load(&t, 0, Some("Bob Nickname"), None).await?;
        assert_eq!(chats.len(), 1);
        assert_eq!(chats.get_chat_id(0)?, chat_id);

        // revert name change, this again changes the name of the single chat to the email-address
        contact_id.set_name(&t, "").await?;
        let chat = Chat::load_from_db(&t, chat_id).await?;
        assert_eq!(chat.get_name(), "bob@example.net");
        let chats = Chatlist::try_load(&t, 0, Some("bob@example.net"), None).await?;
        assert_eq!(chats.len(), 1);
        let chats = Chatlist::try_load(&t, 0, Some("bob nickname"), None).await?;
        assert_eq!(chats.len(), 0);

        // finally, also check that a simple substring-search is working with email-addresses
        let chats = Chatlist::try_load(&t, 0, Some("b@exa"), None).await?;
        assert_eq!(chats.len(), 1);
        let chats = Chatlist::try_load(&t, 0, Some("b@exac"), None).await?;
        assert_eq!(chats.len(), 0);

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_get_summary_unwrap() {
        let t = TestContext::new().await;
        let chat_id1 = create_group(&t, "a chat").await.unwrap();

        let mut msg = Message::new_text("foo:\nbar \r\n test".to_string());
        chat_id1.set_draft(&t, Some(&mut msg)).await.unwrap();

        let chats = Chatlist::try_load(&t, 0, None, None).await.unwrap();
        let summary = chats.get_summary(&t, 0, None).await.unwrap();
        assert_eq!(summary.text, "foo: bar test"); // the linebreak should be removed from summary
    }

    /// Tests that summary does not fail to load
    /// if the draft was deleted after loading the chatlist.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_get_summary_deleted_draft() {
        let t = TestContext::new().await;

        let chat_id = create_group(&t, "a chat").await.unwrap();
        let mut msg = Message::new_text("Foobar".to_string());
        chat_id.set_draft(&t, Some(&mut msg)).await.unwrap();

        let chats = Chatlist::try_load(&t, 0, None, None).await.unwrap();
        chat_id.set_draft(&t, None).await.unwrap();

        let summary_res = chats.get_summary(&t, 0, None).await;
        assert!(summary_res.is_ok());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_get_summary_for_saved_messages() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_alice = alice.create_chat(&bob).await;

        send_text_msg(&alice, chat_alice.id, "hi".into()).await?;
        let sent1 = alice.pop_sent_msg().await;
        save_msgs(&alice, &[sent1.sender_msg_id]).await?;
        let chatlist = Chatlist::try_load(&alice, 0, None, None).await?;
        let summary = chatlist.get_summary(&alice, 0, None).await?;
        assert_eq!(summary.prefix.unwrap().to_string(), "Me");
        assert_eq!(summary.text, "hi");

        let msg = bob.recv_msg(&sent1).await;
        save_msgs(&bob, &[msg.id]).await?;
        let chatlist = Chatlist::try_load(&bob, 0, None, None).await?;
        let summary = chatlist.get_summary(&bob, 0, None).await?;
        assert_eq!(summary.prefix.unwrap().to_string(), "alice@example.org");
        assert_eq!(summary.text, "hi");

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_no_summary_prefix_for_channel() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;

        let alice_chat_id = create_broadcast(&alice, "alice's channel".to_string()).await?;
        let qr = get_securejoin_qr(&alice, Some(alice_chat_id)).await?;
        tcm.exec_securejoin_qr(&bob, &alice, &qr).await;

        send_text_msg(&alice, alice_chat_id, "hi".into()).await?;
        let sent1 = alice.pop_sent_msg().await;
        let chatlist = Chatlist::try_load(&alice, 0, None, None).await?;
        let summary = chatlist.get_summary(&alice, 0, None).await?;
        assert!(summary.prefix.is_none());
        assert_eq!(summary.text, "hi");

        bob.recv_msg(&sent1).await;
        let chatlist = Chatlist::try_load(&bob, 0, None, None).await?;
        let summary = chatlist.get_summary(&bob, 0, None).await?;
        assert!(summary.prefix.is_none());
        assert_eq!(summary.text, "hi");

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_load_broken() {
        let t = TestContext::new_bob().await;
        let chat_id1 = create_group(&t, "a chat").await.unwrap();
        create_group(&t, "b chat").await.unwrap();
        create_group(&t, "c chat").await.unwrap();

        // check that the chatlist starts with the most recent message
        let chats = Chatlist::try_load(&t, 0, None, None).await.unwrap();
        assert_eq!(chats.len(), 3);

        // obfuscated one chat
        t.sql
            .execute("UPDATE chats SET type=10 WHERE id=?", (chat_id1,))
            .await
            .unwrap();

        // obfuscated chat can't be loaded
        assert!(Chat::load_from_db(&t, chat_id1).await.is_err());

        // chatlist loads fine
        let chats = Chatlist::try_load(&t, 0, None, None).await.unwrap();

        // only corrupted chat fails to create summary
        assert!(chats.get_summary(&t, 0, None).await.is_ok());
        assert!(chats.get_summary(&t, 1, None).await.is_ok());
        assert!(chats.get_summary(&t, 2, None).await.is_err());
        assert_eq!(chats.get_index_for_id(chat_id1).unwrap(), 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_load_chatlist_item_batch_last_message() -> Result<()> {
        let t = TestContext::new_bob().await;
        let normal = create_group(&t, "normal").await?;
        let draft = create_group(&t, "draft").await?;
        let tie = create_group(&t, "tie").await?;
        let hidden_only = create_group(&t, "hidden only").await?;
        let empty = create_group(&t, "empty").await?;

        let mut n = 0;
        let mut insert = async |chat_id: ChatId, ts: i64, state: MessageState, hidden: bool| {
            n += 1;
            t.sql
                .execute(
                    "INSERT INTO msgs (chat_id, from_id, to_id, timestamp, state, hidden, txt, rfc724_mid)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        chat_id,
                        ContactId::SELF,
                        ContactId::SELF,
                        ts,
                        state,
                        hidden,
                        "m",
                        format!("batch-last-{n}@example.test"),
                    ),
                )
                .await?;
            t.sql
                .query_get_value::<MsgId>("SELECT MAX(id) FROM msgs", ())
                .await?
                .context("inserted message id")
        };

        // Newer hidden, non-draft rows are skipped.
        insert(normal, 100, MessageState::InSeen, false).await?;
        let normal_last = insert(normal, 200, MessageState::OutDelivered, false).await?;
        insert(normal, 300, MessageState::InSeen, true).await?;

        // A hidden draft is the chat-list message, like get_last_message_for_chat().
        insert(draft, 100, MessageState::InSeen, false).await?;
        let draft_last = insert(draft, 400, MessageState::OutDraft, true).await?;

        // Equal timestamps: the higher id wins.
        insert(tie, 500, MessageState::InSeen, false).await?;
        let tie_last = insert(tie, 500, MessageState::InSeen, false).await?;

        insert(hidden_only, 100, MessageState::InSeen, true).await?;
        drop(insert);
        // Group creation adds its own rows; hide or drop them for these two chats.
        t.sql
            .execute("UPDATE msgs SET hidden=1 WHERE chat_id=?", (hidden_only,))
            .await?;
        t.sql
            .execute("DELETE FROM msgs WHERE chat_id=?", (empty,))
            .await?;

        let ids = [
            normal,
            draft,
            tie,
            hidden_only,
            empty,
            normal,
            ChatId::ARCHIVED_LINK,
        ];
        let batch = load_chatlist_item_batch(&t, &ids).await?;
        let got: Vec<(ChatId, Option<MsgId>)> = batch
            .iter()
            .map(|(chat_id, entry)| (*chat_id, entry.as_ref().ok().and_then(|e| e.last_msgid)))
            .collect();
        assert!(batch.iter().all(|(_, entry)| entry.is_ok()));
        assert_eq!(
            got,
            vec![
                (normal, Some(normal_last)),
                (draft, Some(draft_last)),
                (tie, Some(tie_last)),
                (hidden_only, None),
                (empty, None),
            ]
        );
        for (chat_id, last_msgid) in &got {
            assert_eq!(
                *last_msgid,
                get_last_message_for_chat(&t, *chat_id).await?,
                "batch last message differs from the single-chat lookup for {chat_id}"
            );
        }
        for (_, entry) in &batch {
            let entry = entry.as_ref().map_err(|e| anyhow::anyhow!("{e:#}"))?;
            assert_eq!(entry.last_msg.as_ref().map(|m| m.id), entry.last_msgid);
        }

        // The per-chat top-1 lookup must seek an index, not sort into a temp B-tree.
        let plan: Vec<String> = t
            .sql
            .query_map_vec(
                "EXPLAIN QUERY PLAN
                 WITH c(chat_id) AS (VALUES (?), (?), (?))
                 SELECT chat_id, id FROM (
                   SELECT c.chat_id, (
                     SELECT m.id FROM msgs m
                     WHERE m.chat_id = c.chat_id AND (m.hidden=0 OR m.state=?)
                     ORDER BY m.timestamp DESC, m.id DESC LIMIT 1
                   ) AS id FROM c
                 ) WHERE id IS NOT NULL",
                (normal, draft, tie, MessageState::OutDraft),
                |row| Ok(row.get(3)?),
            )
            .await?;
        let plan = plan.join("\n");
        assert!(!plan.contains("TEMP B-TREE"), "unexpected sort:\n{plan}");
        assert!(
            plan.contains("SEARCH m USING INDEX"),
            "per-chat lookup is not an index seek:\n{plan}"
        );
        Ok(())
    }
}

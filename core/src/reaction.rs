//! # Reactions.
//!
//! Reactions are short messages representing an emoji sent in reply to
//! messages. Unlike normal messages which are added to the end of the chat,
//! reactions are supposed to be displayed near the original messages.
//!
//! RFC 9078 specifies how reactions are transmitted in MIME messages.
//!
//! Reaction update semantics is not well-defined in RFC 9078, so
//! Delta Chat uses the same semantics as in
//! [XEP-0444](https://xmpp.org/extensions/xep-0444.html) section
//! "3.2 Updating reactions to a message". Received reactions override
//! all previously received reactions from the same user and it is
//! possible to remove the reaction by sending an empty string as a reaction,
//! even though RFC 9078 requires at least one emoji to be sent.

pub(crate) mod broadcast_reactions;

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fmt;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::chat::{Chat, ChatId, send_msg};
use crate::chatlist_events;
use crate::constants::Chattype;
use crate::contact::ContactId;
use crate::context::Context;
use crate::events::EventType;
use crate::message::{Message, MsgId, rfc724_mid_exists};
use crate::param::Param;
use crate::reaction::broadcast_reactions::{
    is_allowed_reaction, load_broadcast_reactions, modify_frequencies, refine_frequencies,
    save_broadcast_reactions,
};

/// A single reaction.
#[derive(Debug, Default, Clone, Deserialize, Eq, PartialEq, Serialize)]
pub struct Reaction {
    /// Canonical representation of reaction as a string of space-separated emojis.
    reaction: String,
}

impl Reaction {
    /// Convert a `&str` into a `Reaction`.
    /// Everything after the first whitespace is ignored.
    ///
    /// Any short enough string is accepted as a reaction to avoid the
    /// complexity of validating emoji sequences as required by RFC
    /// 9078. On the sender side UI is responsible to provide only
    /// valid emoji sequences via reaction picker. On the receiver
    /// side, abuse of the possibility to use arbitrary strings as
    /// reactions is not different from other kinds of spam attacks
    /// such as sending large numbers of large messages, and should be
    /// dealt with the same way, e.g. by blocking the user.
    pub fn new(reaction: &str) -> Self {
        let reaction: &str = reaction
            .split_ascii_whitespace()
            .next()
            .filter(|&emoji| emoji.len() < 30)
            .unwrap_or("");
        Self {
            reaction: reaction.to_string(),
        }
    }

    /// Returns true if reaction contains no emoji.
    pub fn is_empty(&self) -> bool {
        self.reaction.is_empty()
    }

    /// Returns a string representing the emoji.
    pub fn as_str(&self) -> &str {
        &self.reaction
    }
}

/// A single reaction with frequency and sender flag.
#[derive(Debug, Clone, PartialEq)]
pub struct ReactionFrequency {
    /// The reaction emoji.
    pub reaction: Reaction,

    /// Number of contacts that reacted with this emoji.
    pub count: u32,

    /// True if `ContactId::SELF` is among the contacts that reacted with this emoji.
    pub is_from_self: bool,
}

/// Velta patch (#852): maximum length of a reaction note in Unicode scalar values.
pub const MAX_REACTION_NOTE_CHARS: usize = 160;

/// Velta patch (#852): normalizes an optional reaction text note.
///
/// Control characters (including newlines and tabs) are collapsed into single
/// spaces, surrounding whitespace is trimmed, and the result is bounded to
/// [`MAX_REACTION_NOTE_CHARS`] characters. Returns `None` when empty.
pub fn sanitize_reaction_note(note: &str) -> Option<String> {
    let mut cleaned = String::new();
    let mut prev_space = true;
    for ch in note.chars() {
        if ch.is_control() || ch.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(MAX_REACTION_NOTE_CHARS).collect();
    let bounded = bounded.trim_end();
    if bounded.is_empty() {
        None
    } else {
        Some(bounded.to_string())
    }
}

/// Velta patch (#852): maximum UTF-8 byte length of a single RFC 9078 reaction
/// token accepted by upstream [`Reaction::new`] (`emoji.len() < 30`).
pub const MAX_REACTION_WIRE_BYTES: usize = 29;

/// Velta patch (#852): non-breaking space (`U+00A0`, 2 UTF-8 bytes) used to join
/// `<emoji>` and `<note>` inside a single RFC 9078 reaction token so upstream
/// Delta Chat's `split_ascii_whitespace` keeps the whole chip intact.
pub const REACTION_NOTE_NBSP: char = '\u{00A0}';

/// Velta patch (#852): encodes an emoji and optional short text note into a
/// single RFC 9078 reaction token of at most [`MAX_REACTION_WIRE_BYTES`] UTF-8
/// bytes. ASCII spaces in the sanitized note become `U+00A0`; text exceeding
/// the byte budget is truncated at a valid UTF-8 char boundary.
pub fn encode_reaction_with_note(emoji: &str, note: Option<&str>) -> String {
    let clean_note = note.and_then(sanitize_reaction_note);
    let Some(note_text) = clean_note else {
        return Reaction::new(emoji).as_str().to_string();
    };
    let base_raw = emoji.split(REACTION_NOTE_NBSP).next().unwrap_or(emoji);
    let base = Reaction::new(base_raw);
    if base.is_empty() {
        return String::new();
    }
    let sep_len = REACTION_NOTE_NBSP.len_utf8();
    let budget = MAX_REACTION_WIRE_BYTES.saturating_sub(base.as_str().len() + sep_len);
    if budget == 0 {
        return base.as_str().to_string();
    }
    let mut encoded = String::new();
    for ch in note_text.chars() {
        let out_ch = if ch == ' ' { REACTION_NOTE_NBSP } else { ch };
        let ch_len = out_ch.len_utf8();
        if encoded.len() + ch_len > budget {
            break;
        }
        encoded.push(out_ch);
    }
    let encoded = encoded.trim_end_matches(REACTION_NOTE_NBSP);
    if encoded.is_empty() {
        return base.as_str().to_string();
    }
    format!("{}{}{}", base.as_str(), REACTION_NOTE_NBSP, encoded)
}

/// Velta patch (#852): returns the stored reaction note for `(msg_id, contact_id)`, if any.
pub(crate) async fn get_msg_reaction_note(
    context: &Context,
    msg_id: MsgId,
    contact_id: ContactId,
) -> Result<Option<String>> {
    let note: Option<String> = context
        .sql
        .query_get_value(
            "SELECT note FROM velta_reaction_notes WHERE msg_id=? AND contact_id=?",
            (msg_id, contact_id),
        )
        .await?;
    Ok(note.and_then(|n| sanitize_reaction_note(&n)))
}

/// Structure representing all reactions to a particular message.
#[derive(Debug)]
pub struct Reactions {
    /// Unique reactions and their frequencies.
    pub frequencies: Vec<ReactionFrequency>,

    /// Map from a contact to its reaction to message.
    /// For channels subscribers, this map is empty or contains `ContactId::SELF` only.
    pub by_contact: BTreeMap<ContactId, Reaction>,

    /// Velta patch (#852): optional short text note per contact for this message.
    pub notes_by_contact: BTreeMap<ContactId, String>,
}

impl Reactions {
    /// Returns true if the message has no reactions.
    pub fn is_empty(&self) -> bool {
        self.frequencies.is_empty()
    }
}

impl fmt::Display for Reactions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut first = true;
        for entry in &self.frequencies {
            if !first {
                write!(f, " ")?;
            }
            first = false;
            write!(f, "{}{}", entry.reaction.as_str(), entry.count)?;
        }
        Ok(())
    }
}

async fn set_msg_id_reaction(
    context: &Context,
    msg_id: MsgId,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    note: Option<&str>,
) -> Result<()> {
    let mut chat = Chat::load_from_db(context, chat_id).await?;
    let old_reactions = get_msg_reactions(context, msg_id).await?;
    let old_self_reaction = old_reactions.by_contact.get(&ContactId::SELF);

    if matches!(chat.typ, Chattype::OutBroadcast | Chattype::InBroadcast)
        && !is_allowed_reaction(reaction)
    {
        info!(context, "Reaction {} filtered.", reaction.as_str());
        return Ok(());
    }

    let clean_note = if reaction.is_empty() {
        None
    } else {
        note.and_then(sanitize_reaction_note)
    };

    if reaction.is_empty() {
        // Simply remove the record instead of setting it to empty string.
        context
            .sql
            .execute(
                "DELETE FROM reactions
                 WHERE msg_id = ?1
                 AND contact_id = ?2",
                (msg_id, contact_id),
            )
            .await?;
        context
            .sql
            .execute(
                "DELETE FROM velta_reaction_notes
                 WHERE msg_id = ?1
                 AND contact_id = ?2",
                (msg_id, contact_id),
            )
            .await?;
    } else {
        context
            .sql
            .execute(
                "INSERT INTO reactions (msg_id, contact_id, reaction)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(msg_id, contact_id)
                 DO UPDATE SET reaction=excluded.reaction",
                (msg_id, contact_id, reaction.as_str()),
            )
            .await?;
        if let Some(ref note_text) = clean_note {
            context
                .sql
                .execute(
                    "INSERT INTO velta_reaction_notes (msg_id, contact_id, note)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(msg_id, contact_id)
                     DO UPDATE SET note=excluded.note",
                    (msg_id, contact_id, note_text),
                )
                .await?;
        } else {
            context
                .sql
                .execute(
                    "DELETE FROM velta_reaction_notes
                     WHERE msg_id = ?1
                     AND contact_id = ?2",
                    (msg_id, contact_id),
                )
                .await?;
        }
        if chat
            .param
            .update_timestamp(Param::LastReactionTimestamp, timestamp)
        {
            chat.param
                .set_i64(Param::LastReactionMsgId, i64::from(msg_id.to_u32()));
            chat.param
                .set_i64(Param::LastReactionContactId, i64::from(contact_id.to_u32()));
            chat.update_param(context).await?;
        }
    }

    if chat.typ == Chattype::OutBroadcast {
        context
            .sql
            .execute(
                "INSERT INTO reactions_need_broadcast (chat_id, msg_id)
                 VALUES (?1, ?2)
                 ON CONFLICT(chat_id, msg_id) DO NOTHING;",
                (chat_id, msg_id),
            )
            .await?;
    } else if chat.typ == Chattype::InBroadcast && contact_id == ContactId::SELF {
        // for immediate feedback, alter `broadcasted_reactions` directly.
        // this "dirty state" will overwritten on next broadcast,
        // however, means that `broadcasted_reactions` counts can be assumemd to include SELF-reaction eventually.
        let mut frequencies = load_broadcast_reactions(context, msg_id).await?;
        modify_frequencies(&mut frequencies, old_self_reaction, reaction);
        save_broadcast_reactions(context, msg_id, &frequencies).await?;
    }

    context.emit_event(EventType::ReactionsChanged {
        chat_id,
        msg_id,
        contact_id,
    });
    chatlist_events::emit_chatlist_item_changed(context, chat_id);
    Ok(())
}

/// Adds or updates a pending reaction to `pending_reactions` table.
async fn set_pending_reaction(
    context: &Context,
    rfc724_mid: &str,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    note: Option<&str>,
) -> Result<()> {
    let clean_note = if reaction.is_empty() {
        None
    } else {
        note.and_then(sanitize_reaction_note)
    };
    if reaction.is_empty() {
        context
            .sql
            .execute(
                "DELETE FROM pending_reactions
                 WHERE rfc724_mid = ?1
                 AND contact_id = ?2",
                (rfc724_mid, contact_id),
            )
            .await?;
        context
            .sql
            .execute(
                "DELETE FROM velta_pending_reaction_notes
                 WHERE rfc724_mid = ?1
                 AND contact_id = ?2",
                (rfc724_mid, contact_id),
            )
            .await?;
    } else {
        context
            .sql
            .execute(
                "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                 VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(rfc724_mid, contact_id)
                 DO UPDATE SET reaction=excluded.reaction, timestamp=excluded.timestamp",
                (rfc724_mid, contact_id, reaction.as_str(), timestamp),
            )
            .await?;
        if let Some(ref note_text) = clean_note {
            context
                .sql
                .execute(
                    "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(rfc724_mid, contact_id)
                     DO UPDATE SET note=excluded.note",
                    (rfc724_mid, contact_id, note_text),
                )
                .await?;
        } else {
            context
                .sql
                .execute(
                    "DELETE FROM velta_pending_reaction_notes
                     WHERE rfc724_mid = ?1
                     AND contact_id = ?2",
                    (rfc724_mid, contact_id),
                )
                .await?;
        }
    }
    Ok(())
}

/// Sends a reaction to message `msg_id`, overriding previously sent reactions.
///
/// `reaction` is a string consisting of a single emoji. Use
/// empty string to retract a reaction.
pub async fn send_reaction(context: &Context, msg_id: MsgId, reaction: &str) -> Result<MsgId> {
    send_reaction_with_note(context, msg_id, reaction, None).await
}

/// Velta patch (#852): sends an emoji reaction with an optional short text note.
///
/// Encodes `<emoji>\u{00A0}<note>` into a single hidden RFC 9078 reaction token
/// of at most [`MAX_REACTION_WIRE_BYTES`] (29) UTF-8 bytes so stock Delta Chat
/// and Velta both render the note directly inside the reaction chip with zero
/// chat-history clutter. Broadcast channels only permit standard emojis, so
/// notes are stripped there.
pub async fn send_reaction_with_note(
    context: &Context,
    msg_id: MsgId,
    reaction: &str,
    note: Option<&str>,
) -> Result<MsgId> {
    let msg = Message::load_from_db(context, msg_id).await?;
    let chat_id = msg.chat_id;
    let chat = Chat::load_from_db(context, chat_id).await?;
    let is_broadcast = matches!(chat.typ, Chattype::OutBroadcast | Chattype::InBroadcast);

    let reaction = if is_broadcast {
        let base = reaction
            .split(REACTION_NOTE_NBSP)
            .next()
            .unwrap_or(reaction);
        let rx = Reaction::new(base);
        if !is_allowed_reaction(&rx) {
            bail!("Reaction not allowed: {}", rx.as_str());
        }
        rx
    } else {
        let encoded = encode_reaction_with_note(reaction, note);
        Reaction::new(&encoded)
    };

    let mut reaction_msg = Message::new_text(reaction.as_str().to_string());
    reaction_msg.set_reaction();
    reaction_msg.in_reply_to = Some(msg.rfc724_mid);
    reaction_msg.hidden = true;

    // Send message first.
    let reaction_msg_id = send_msg(context, chat_id, &mut reaction_msg).await?;

    // Only set reaction if we successfully sent the message.
    set_msg_id_reaction(
        context,
        msg_id,
        msg.chat_id,
        ContactId::SELF,
        reaction_msg.timestamp_sort,
        &reaction,
        None,
    )
    .await?;
    Ok(reaction_msg_id)
}

/// Updates reaction of `contact_id` on the message with `in_reply_to`
/// Message-ID. If no such message is found in the database, reaction
/// is ignored.
///
/// `reaction` is string representing the emoji. It can be empty
/// if contact wants to remove the reaction.
///
/// Delegates to [`set_msg_reaction_if_present`],
/// and if message is not present, fallbacks to [`set_pending_reaction`].
#[allow(dead_code)]
pub(crate) async fn set_msg_reaction(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: Reaction,
    is_incoming_fresh: bool,
) -> Result<()> {
    set_msg_reaction_with_note(
        context,
        in_reply_to,
        chat_id,
        contact_id,
        timestamp,
        reaction,
        None,
        is_incoming_fresh,
    )
    .await
}

/// Velta patch (#852): like [`set_msg_reaction`] with an optional short text note.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_msg_reaction_with_note(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: Reaction,
    note: Option<&str>,
    is_incoming_fresh: bool,
) -> Result<()> {
    if !set_msg_reaction_if_present(
        context,
        in_reply_to,
        chat_id,
        contact_id,
        timestamp,
        &reaction,
        note,
        is_incoming_fresh,
    )
    .await?
    {
        info!(
            context,
            "Can't assign reaction to unknown message with Message-ID {}; inserting into pending table.",
            in_reply_to
        );
        let rfc724_mid = in_reply_to.trim_start_matches('<').trim_end_matches('>');
        set_pending_reaction(context, rfc724_mid, contact_id, timestamp, &reaction, note).await?
    }
    Ok(())
}

/// Similar to [`set_msg_reaction`],
/// but does not create a row in `pending_messages` if message is not present.
///
/// Returns `Ok(true)` if message was present and `Ok(false)` if not.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn set_msg_reaction_if_present(
    context: &Context,
    in_reply_to: &str,
    chat_id: ChatId,
    contact_id: ContactId,
    timestamp: i64,
    reaction: &Reaction,
    note: Option<&str>,
    is_incoming_fresh: bool,
) -> Result<bool> {
    if let Some(msg_id) = rfc724_mid_exists(context, in_reply_to).await? {
        let clean_note = if reaction.is_empty() {
            None
        } else {
            note.and_then(sanitize_reaction_note)
        };
        set_msg_id_reaction(
            context,
            msg_id,
            chat_id,
            contact_id,
            timestamp,
            reaction,
            clean_note.as_deref(),
        )
        .await?;

        if is_incoming_fresh
            && !reaction.is_empty()
            && msg_id.get_state(context).await?.is_outgoing()
        {
            context.emit_event(EventType::IncomingReaction {
                chat_id,
                contact_id,
                msg_id,
                reaction: reaction.clone(),
                note: clean_note,
            });
        }
        return Ok(true);
    }
    Ok(false)
}

/// Applies pending reactions to message `rfc724_mid`, assuming `chat_id`.
///
/// Does not check if the `chat_id` is correct for this message.
pub(crate) async fn apply_pending_reactions(
    context: &Context,
    rfc724_mid: &str,
    chat_id: ChatId,
) -> Result<()> {
    let pending_reactions: BTreeMap<ContactId, (Reaction, i64)> = context
        .sql
        .query_map_collect(
            "SELECT contact_id, reaction, timestamp
            FROM pending_reactions
            WHERE rfc724_mid=?",
            (rfc724_mid,),
            |row| {
                let contact_id: ContactId = row.get(0)?;
                let reaction: Reaction = Reaction::new(row.get::<_, String>(1)?.as_str());
                let timestamp: i64 = row.get(2)?;
                Ok((contact_id, (reaction, timestamp)))
            },
        )
        .await?;

    if pending_reactions.is_empty() {
        return Ok(());
    }

    let pending_notes: BTreeMap<ContactId, String> = context
        .sql
        .query_map_collect(
            "SELECT contact_id, note FROM velta_pending_reaction_notes WHERE rfc724_mid=?",
            (rfc724_mid,),
            |row| Ok((row.get::<_, ContactId>(0)?, row.get::<_, String>(1)?)),
        )
        .await?;

    info!(
        context,
        "Applying {} pending reactions to {}.",
        pending_reactions.len(),
        rfc724_mid
    );

    for (contact_id, (reaction, timestamp)) in pending_reactions {
        // We know whether the reaction message is incoming,
        // but it is unclear whether it's still fresh (i.e. unnoticed by the user).
        // To be safe, always count it as fresh, to notify the user rather once too often than once too few.
        // This is only relevant in edge cases, anyway.
        let is_incoming_fresh = contact_id != ContactId::SELF;
        let note = pending_notes.get(&contact_id).map(|s| s.as_str());
        if !set_msg_reaction_if_present(
            context,
            rfc724_mid,
            chat_id,
            contact_id,
            timestamp,
            &reaction,
            note,
            is_incoming_fresh,
        )
        .await?
        {
            bail!("Message {rfc724_mid} is not present, can't apply pending reactions");
        }
    }

    // Note: race condition can't happen here,
    // as at this point the message is already added to the DB,
    // so no new pending reactions with this rfc724_mid will be added in meantime.
    // (Assuming this function is used after receiving the message.)
    context
        .sql
        .execute(
            "DELETE FROM pending_reactions WHERE rfc724_mid=?",
            (rfc724_mid,),
        )
        .await?;
    context
        .sql
        .execute(
            "DELETE FROM velta_pending_reaction_notes WHERE rfc724_mid=?",
            (rfc724_mid,),
        )
        .await?;

    Ok(())
}

/// Returns unique reactions with their frequency and whether self reacted,
/// sorted in descending order of frequency.
fn calc_frequencies(by_contact: &BTreeMap<ContactId, Reaction>) -> Vec<ReactionFrequency> {
    let mut self_reaction = Reaction::new("");
    let mut counts: BTreeMap<&str, u32> = BTreeMap::new();
    for (contact_id, reaction) in by_contact {
        let count = counts.entry(reaction.as_str()).or_insert(0);
        *count = count.saturating_add(1);
        if *contact_id == ContactId::SELF {
            self_reaction = reaction.clone();
        }
    }

    let mut frequencies: Vec<ReactionFrequency> = counts
        .into_iter()
        .map(|(emoji, count)| ReactionFrequency {
            reaction: Reaction::new(emoji),
            count,
            is_from_self: !self_reaction.is_empty() && self_reaction.as_str() == emoji,
        })
        .collect();

    sort_frequencies(&mut frequencies);
    frequencies
}

/// Sorts reaction frequencies by descending count. when equal, order by emoji string.
///
/// This is the order UIs shall use to display reactions in the message bubble.
pub(crate) fn sort_frequencies(frequencies: &mut [ReactionFrequency]) {
    frequencies.sort_by(|a, b| match b.count.cmp(&a.count) {
        Ordering::Equal => a.reaction.as_str().cmp(b.reaction.as_str()),
        other => other,
    });
}

/// Returns a structure containing all reactions to the message.
///
/// For displaying, UI shall use the `frequencies` field, which is already sorted accordingly.
/// `frequencies` should also be used to check for SELF-reaction.
/// For detailed reaction information outside broadcast channel subscribers, UI can use the `by_contact` table.
pub async fn get_msg_reactions(context: &Context, msg_id: MsgId) -> Result<Reactions> {
    let mut by_contact: BTreeMap<ContactId, Reaction> = context
        .sql
        .query_map_collect(
            "SELECT contact_id, reaction FROM reactions WHERE msg_id=?",
            (msg_id,),
            |row| {
                let contact_id: ContactId = row.get(0)?;
                let reaction: String = row.get(1)?;
                Ok((contact_id, Reaction::new(reaction.as_str())))
            },
        )
        .await?;
    by_contact.retain(|_contact, reaction| !reaction.is_empty());

    let broadcasted_reactions = load_broadcast_reactions(context, msg_id).await?;
    let frequencies = if !broadcasted_reactions.is_empty() {
        refine_frequencies(broadcasted_reactions, &by_contact)
    } else {
        calc_frequencies(&by_contact)
    };

    let mut notes_by_contact: BTreeMap<ContactId, String> = context
        .sql
        .query_map_collect(
            "SELECT contact_id, note FROM velta_reaction_notes WHERE msg_id=?",
            (msg_id,),
            |row| Ok((row.get::<_, ContactId>(0)?, row.get::<_, String>(1)?)),
        )
        .await?;
    notes_by_contact.retain(|contact, note| {
        by_contact.contains_key(contact) && sanitize_reaction_note(note).is_some()
    });

    Ok(Reactions {
        frequencies,
        by_contact,
        notes_by_contact,
    })
}

impl Chat {
    /// Check if there is a reaction newer than the given timestamp.
    ///
    /// If so, reaction details are returned and can be used to create a summary string.
    pub async fn get_last_reaction_if_newer_than(
        &self,
        context: &Context,
        timestamp: i64,
    ) -> Result<Option<(Message, ContactId, String)>> {
        if self
            .param
            .get_i64(Param::LastReactionTimestamp)
            .is_none_or(|reaction_timestamp| reaction_timestamp <= timestamp)
        {
            return Ok(None);
        };
        let reaction_msg_id = MsgId::new(
            self.param
                .get_int(Param::LastReactionMsgId)
                .unwrap_or_default() as u32,
        );
        let Some(reaction_msg) = Message::load_from_db_optional(context, reaction_msg_id).await?
        else {
            // The message reacted to may be deleted.
            // These are no errors as `Param::LastReaction*` are just weak pointers.
            // Instead, just return `Ok(None)` and let the caller create another summary.
            return Ok(None);
        };
        let reaction_contact_id = ContactId::new(
            self.param
                .get_int(Param::LastReactionContactId)
                .unwrap_or_default() as u32,
        );
        if let Some(reaction) = context
            .sql
            .query_get_value(
                "SELECT reaction FROM reactions WHERE msg_id=? AND contact_id=?",
                (reaction_msg.id, reaction_contact_id),
            )
            .await?
        {
            Ok(Some((reaction_msg, reaction_contact_id, reaction)))
        } else {
            Ok(None)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chat::{forward_msgs, get_chat_msgs, marknoticed_chat, send_text_msg};
    use crate::chatlist::Chatlist;
    use crate::config::Config;

    use crate::key::{load_self_public_key, load_self_secret_key};
    use crate::message::{MessageState, Viewtype, delete_msgs, markseen_msgs};
    use crate::pgp::{SeipdVersion, pgp_time, pk_encrypt};
    use crate::receive_imf::receive_imf;
    use crate::sql::housekeeping;
    use crate::test_utils;
    use crate::test_utils::E2EE_INFO_MSGS;
    use crate::test_utils::TestContext;
    use crate::test_utils::TestContextManager;
    use crate::tools::SystemTime;
    use std::time::Duration;

    impl Reactions {
        fn contacts(&self) -> Vec<ContactId> {
            self.by_contact.keys().copied().collect()
        }

        // Returns reaction of a given contact to message or an empty reaction.
        fn get(&self, contact_id: ContactId) -> Reaction {
            self.by_contact
                .get(&contact_id)
                .cloned()
                .unwrap_or_default()
        }
    }

    #[test]
    fn test_parse_reaction() {
        // Check that basic set of emojis from RFC 9078 is supported.
        assert_eq!(Reaction::new("👍").as_str(), "👍");
        assert_eq!(Reaction::new("👎").as_str(), "👎");
        assert_eq!(Reaction::new("😀").as_str(), "😀");
        assert_eq!(Reaction::new("☹").as_str(), "☹");
        assert_eq!(Reaction::new("😢").as_str(), "😢");

        // Empty string can be used to remove all reactions.
        assert!(Reaction::new("").is_empty());

        // Short strings can be used as emojis, could be used to add
        // support for custom emojis via emoji shortcodes.
        assert_eq!(Reaction::new(":deltacat:").as_str(), ":deltacat:");

        // Check that long strings are not valid emojis.
        assert!(
            Reaction::new(":foobarbazquuxaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:").is_empty()
        );

        // Multiple reactions separated by spaces or tabs are not supported.
        assert_eq!(Reaction::new("👍 ❤").as_str(), "👍");
        assert_eq!(Reaction::new("👍\t❤").as_str(), "👍");

        assert_eq!(Reaction::new("👍\t:foo: ❤").as_str(), "👍");
        assert_eq!(Reaction::new("👍\t:foo: ❤").as_str(), "👍");

        assert_eq!(Reaction::new("👍 👍").as_str(), "👍");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_receive_reaction() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        // Alice receives BCC-self copy of a message sent to Bob.
        let encrypted_message = test_utils::encrypt_raw_message(
            alice,
            &[alice, bob],
            b"To: bob@example.net\r\n\
From: alice@example.org\r\n\
Date: Today, 29 February 2021 00:00:00 -800\r\n\
Message-ID: 12345@example.org\r\n\
Subject: Meeting\r\n\
\r\n\
Can we chat at 1pm pacific, today?",
        )
        .await?;
        receive_imf(alice, encrypted_message.as_bytes(), false).await?;
        let msg = alice.get_last_msg().await;
        assert_eq!(msg.state, MessageState::OutDelivered);
        let reactions = get_msg_reactions(alice, msg.id).await?;
        let contacts = reactions.contacts();
        assert_eq!(contacts.len(), 0);

        let bob_id = alice.add_or_lookup_contact_id(bob).await;
        let bob_reaction = reactions.get(bob_id);
        assert!(bob_reaction.is_empty()); // Bob has not reacted to message yet.

        // Alice receives reaction to her message from Bob.
        test_utils::receive_encrypted_imf(
            alice,
            bob,
            "To: alice@example.org\r\n\
From: bob@example.net\r\n\
Date: Today, 29 February 2021 00:00:10 -800\r\n\
Message-ID: 56789@example.net\r\n\
In-Reply-To: 12345@example.org\r\n\
Subject: Meeting\r\n\
Mime-Version: 1.0 (1.0)\r\n\
Content-Type: text/plain; charset=utf-8\r\n\
Content-Disposition: reaction\r\n\
\r\n\
\u{1F44D}"
                .as_bytes(),
        )
        .await?;

        let reactions = get_msg_reactions(alice, msg.id).await?;
        assert_eq!(reactions.to_string(), "👍1");

        let contacts = reactions.contacts();
        assert_eq!(contacts.len(), 1);

        assert_eq!(contacts.first(), Some(&bob_id));
        let bob_reaction = reactions.get(bob_id);
        assert_eq!(bob_reaction.is_empty(), false);
        assert_eq!(bob_reaction.as_str(), "👍");
        assert_eq!(bob_reaction.as_str(), "👍");

        // Alice receives reaction to her message from Bob with a footer.
        test_utils::receive_encrypted_imf(
            alice,
            bob,
            "To: alice@example.org\n\
From: bob@example.net\n\
Date: Today, 29 February 2021 00:00:10 -800\n\
Message-ID: 56790@example.net\n\
In-Reply-To: 12345@example.org\n\
Subject: Meeting\n\
Mime-Version: 1.0 (1.0)\n\
Content-Type: text/plain; charset=utf-8\n\
Content-Disposition: reaction\n\
\n\
😀\n\
\n\
--\n\
_______________________________________________\n\
Here's my footer -- bob@example.net"
                .as_bytes(),
        )
        .await?;

        let reactions = get_msg_reactions(alice, msg.id).await?;
        assert_eq!(reactions.to_string(), "😀1");

        // Alice receives a message with reaction to her message from Bob.
        let msg_bob = test_utils::receive_encrypted_imf(
            alice,
            bob,
            "To: alice@example.org\n\
From: bob@example.net\n\
Date: Today, 29 February 2021 00:00:10 -800\n\
Message-ID: 56791@example.net\n\
In-Reply-To: 12345@example.org\n\
Mime-Version: 1.0\n\
Content-Type: multipart/mixed; boundary=\"YiEDa0DAkWCtVeE4\"\n\
Content-Disposition: inline\n\
\n\
--YiEDa0DAkWCtVeE4\n\
Content-Type: text/plain; charset=utf-8\n\
Content-Disposition: inline\n\
\n\
Reply + reaction\n\
\n\
--YiEDa0DAkWCtVeE4\n\
Content-Type: text/plain; charset=utf-8\n\
Content-Disposition: reaction\n\
\n\
\u{1F44D}\n\
\n\
--YiEDa0DAkWCtVeE4--"
                .as_bytes(),
        )
        .await?;
        let msg_bob = Message::load_from_db(alice, msg_bob.msg_ids[0]).await?;
        assert_eq!(msg_bob.from_id, bob_id);
        assert_eq!(msg_bob.chat_id, msg.chat_id);
        assert_eq!(msg_bob.viewtype, Viewtype::Text);
        assert_eq!(msg_bob.state, MessageState::InFresh);
        assert_eq!(msg_bob.hidden, false);
        assert_eq!(msg_bob.text, "Reply + reaction");
        let reactions = get_msg_reactions(alice, msg.id).await?;
        assert_eq!(reactions.to_string(), "👍1");

        Ok(())
    }

    async fn expect_reactions_changed_event(
        t: &TestContext,
        expected_chat_id: ChatId,
        expected_msg_id: MsgId,
        expected_contact_id: ContactId,
    ) -> Result<()> {
        let event = t
            .evtracker
            .get_matching(|evt| {
                matches!(
                    evt,
                    EventType::ReactionsChanged { .. } | EventType::IncomingMsg { .. }
                )
            })
            .await;
        match event {
            EventType::ReactionsChanged {
                chat_id,
                msg_id,
                contact_id,
            } => {
                assert_eq!(chat_id, expected_chat_id);
                assert_eq!(msg_id, expected_msg_id);
                assert_eq!(contact_id, expected_contact_id);
            }
            _ => panic!("Unexpected event {event:?}."),
        }
        Ok(())
    }

    async fn expect_incoming_reactions_event(
        t: &TestContext,
        expected_chat_id: ChatId,
        expected_msg_id: MsgId,
        expected_contact_id: ContactId,
        expected_reaction: &str,
    ) -> Result<()> {
        let event = t
            .evtracker
            // Check for absence of `IncomingMsg` events -- it appeared that it's quite easy to make
            // bugs when `IncomingMsg` is issued for reactions.
            .get_matching(|evt| {
                matches!(
                    evt,
                    EventType::IncomingReaction { .. } | EventType::IncomingMsg { .. }
                )
            })
            .await;
        match event {
            EventType::IncomingReaction {
                chat_id,
                msg_id,
                contact_id,
                reaction,
                note: _,
            } => {
                assert_eq!(chat_id, expected_chat_id);
                assert_eq!(msg_id, expected_msg_id);
                assert_eq!(contact_id, expected_contact_id);
                assert_eq!(reaction, Reaction::new(expected_reaction));
            }
            _ => panic!("Unexpected event {event:?}."),
        }
        Ok(())
    }

    /// Checks that no unwanted events remain after expecting "wanted" reaction events.
    async fn expect_no_unwanted_events(t: &TestContext) {
        let ev = t
            .evtracker
            .get_matching_opt(t, |evt| {
                matches!(
                    evt,
                    EventType::IncomingReaction { .. }
                        | EventType::IncomingMsg { .. }
                        | EventType::MsgsChanged { .. }
                )
            })
            .await;
        if let Some(ev) = ev {
            panic!("Unwanted event {ev:?}.")
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_send_reaction() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let bob = TestContext::new_bob().await;

        // Test that the status does not get mixed up into reactions.
        alice
            .set_config(
                Config::Selfstatus,
                Some("Buy Delta Chat today and make this banner go away!"),
            )
            .await?;
        bob.set_config(Config::Selfstatus, Some("Sent from my Delta Chat Pro. 👍"))
            .await?;

        let chat_alice = alice.create_chat(&bob).await;
        let alice_msg = alice.send_text(chat_alice.id, "Hi!").await;
        let bob_msg = bob.recv_msg(&alice_msg).await;
        assert_eq!(
            get_chat_msgs(&alice, chat_alice.id).await?.len(),
            E2EE_INFO_MSGS + 1
        );
        assert_eq!(
            get_chat_msgs(&bob, bob_msg.chat_id).await?.len(),
            E2EE_INFO_MSGS + 1
        );

        let alice_msg2 = alice.send_text(chat_alice.id, "Hi again!").await;
        bob.recv_msg(&alice_msg2).await;
        assert_eq!(
            get_chat_msgs(&alice, chat_alice.id).await?.len(),
            E2EE_INFO_MSGS + 2
        );
        assert_eq!(
            get_chat_msgs(&bob, bob_msg.chat_id).await?.len(),
            E2EE_INFO_MSGS + 2
        );

        bob_msg.chat_id.accept(&bob).await?;

        bob.evtracker.clear_events();
        send_reaction(&bob, bob_msg.id, "👍").await.unwrap();
        expect_reactions_changed_event(&bob, bob_msg.chat_id, bob_msg.id, ContactId::SELF).await?;
        expect_no_unwanted_events(&bob).await;
        assert_eq!(
            get_chat_msgs(&bob, bob_msg.chat_id).await?.len(),
            E2EE_INFO_MSGS + 2
        );

        let bob_reaction_msg = bob.pop_sent_msg().await;
        let alice_reaction_msg = alice.recv_msg_hidden(&bob_reaction_msg).await;
        assert_eq!(alice_reaction_msg.state, MessageState::InFresh);
        assert_eq!(
            get_chat_msgs(&alice, chat_alice.id).await?.len(),
            E2EE_INFO_MSGS + 2
        );

        let reactions = get_msg_reactions(&alice, alice_msg.sender_msg_id).await?;
        assert_eq!(reactions.to_string(), "👍1");
        let contacts = reactions.contacts();
        assert_eq!(contacts.len(), 1);
        let bob_id = contacts.first().unwrap();
        let bob_reaction = reactions.get(*bob_id);
        assert_eq!(bob_reaction.is_empty(), false);
        assert_eq!(bob_reaction.as_str(), "👍");
        assert_eq!(bob_reaction.as_str(), "👍");
        expect_reactions_changed_event(&alice, chat_alice.id, alice_msg.sender_msg_id, *bob_id)
            .await?;
        expect_incoming_reactions_event(
            &alice,
            chat_alice.id,
            alice_msg.sender_msg_id,
            *bob_id,
            "👍",
        )
        .await?;
        expect_no_unwanted_events(&alice).await;

        marknoticed_chat(&alice, chat_alice.id).await?;
        assert_eq!(
            alice_reaction_msg.id.get_state(&alice).await?,
            MessageState::InSeen
        );
        // Reactions don't request MDNs, but an MDN to self is sent.
        assert_eq!(
            alice
                .sql
                .count("SELECT COUNT(*) FROM smtp_mdns", ())
                .await?,
            1
        );
        assert_eq!(
            alice
                .sql
                .count(
                    "SELECT COUNT(*) FROM smtp_mdns WHERE from_id=?",
                    (ContactId::SELF,)
                )
                .await?,
            1
        );

        // Alice reacts to own message.
        // Trying to set multiple reactions at once is not allowed.
        send_reaction(&alice, alice_msg.sender_msg_id, "👍 😀")
            .await
            .unwrap();
        let reactions = get_msg_reactions(&alice, alice_msg.sender_msg_id).await?;
        assert_eq!(reactions.to_string(), "👍2");
        assert_eq!(reactions.frequencies.len(), 1);
        assert_eq!(reactions.frequencies[0].reaction.as_str(), "👍");
        assert_eq!(reactions.frequencies[0].count, 2);

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_send_out_of_order_reaction() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let charlie = tcm.charlie().await;

        tcm.send_recv_accept(&alice, &bob, "hi").await;
        tcm.send_recv_accept(&alice, &charlie, "hi").await;

        let chat_alice = alice.create_chat(&bob).await;
        let groupchat_alice = alice
            .create_group_with_members("test", &[&bob, &charlie])
            .await;

        // one to one

        {
            let alice_msg = alice.send_text(chat_alice.id, "test").await;

            send_reaction(&alice, alice_msg.sender_msg_id, "👍").await?;
            let reaction_msg = alice.pop_sent_msg().await;

            bob.recv_msg_hidden(&reaction_msg).await;
            let msg = bob.recv_msg(&alice_msg).await;
            assert_eq!(get_msg_reactions(&bob, msg.id).await?.by_contact.len(), 1);
        }

        // group

        {
            let alice_msg = alice.send_text(groupchat_alice, "test").await;

            send_reaction(&alice, alice_msg.sender_msg_id, "👍").await?;
            let reaction_msg_alice = alice.pop_sent_msg().await;

            let charlie_msg = charlie.recv_msg(&alice_msg).await;
            send_reaction(&charlie, charlie_msg.id, "👍").await?;
            let reaction_msg_charlie = charlie.pop_sent_msg().await;

            bob.recv_msg_hidden(&reaction_msg_alice).await;
            bob.recv_msg_hidden(&reaction_msg_charlie).await;
            let msg = bob.recv_msg(&alice_msg).await;
            assert_eq!(get_msg_reactions(&bob, msg.id).await?.by_contact.len(), 2);
        }

        // react and remove reaction

        {
            let alice_msg = alice.send_text(chat_alice.id, "test").await;

            send_reaction(&alice, alice_msg.sender_msg_id, "👍").await?;
            let reaction_msg = alice.pop_sent_msg().await;

            send_reaction(&alice, alice_msg.sender_msg_id, "").await?;
            let remove_reaction_msg = alice.pop_sent_msg().await;

            bob.recv_msg_hidden(&reaction_msg).await;
            bob.recv_msg_hidden(&remove_reaction_msg).await;
            let msg = bob.recv_msg(&alice_msg).await;
            assert!(get_msg_reactions(&bob, msg.id).await?.is_empty());
        }
        Ok(())
    }

    async fn assert_summary(t: &TestContext, expected: &str) {
        let chatlist = Chatlist::try_load(t, 0, None, None).await.unwrap();
        let summary = chatlist.get_summary(t, 0, None).await.unwrap();
        assert_eq!(summary.text, expected);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_summary() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        alice.set_config(Config::Displayname, Some("ALICE")).await?;
        bob.set_config(Config::Displayname, Some("BOB")).await?;
        let alice_bob_id = alice.add_or_lookup_contact_id(&bob).await;

        // Alice sends message to Bob
        let alice_chat = alice.create_chat(&bob).await;
        let alice_msg1 = alice.send_text(alice_chat.id, "Party?").await;
        let bob_msg1 = bob.recv_msg(&alice_msg1).await;

        // Bob reacts to Alice's message, this is shown in the summaries
        SystemTime::shift(Duration::from_secs(10));
        bob_msg1.chat_id.accept(&bob).await?;
        send_reaction(&bob, bob_msg1.id, "👍").await?;
        let bob_send_reaction = bob.pop_sent_msg().await;
        alice.recv_msg_hidden(&bob_send_reaction).await;
        expect_incoming_reactions_event(
            &alice,
            alice_chat.id,
            alice_msg1.sender_msg_id,
            alice_bob_id,
            "👍",
        )
        .await?;
        expect_no_unwanted_events(&alice).await;

        let chatlist = Chatlist::try_load(&bob, 0, None, None).await?;
        let summary = chatlist.get_summary(&bob, 0, None).await?;
        assert_eq!(summary.text, "You reacted 👍 to \"Party?\"");
        assert_eq!(summary.timestamp, bob_msg1.get_timestamp()); // time refers to message, not to reaction
        assert_eq!(summary.state, MessageState::InFresh); // state refers to message, not to reaction
        assert!(summary.prefix.is_none());
        assert_summary(&alice, "BOB reacted 👍 to \"Party?\"").await;

        // Alice reacts to own message as well
        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice, alice_msg1.sender_msg_id, "🍿").await?;
        let alice_send_reaction = alice.pop_sent_msg().await;
        bob.evtracker.clear_events();
        bob.recv_msg_opt(&alice_send_reaction).await;
        expect_no_unwanted_events(&bob).await;

        assert_summary(&alice, "You reacted 🍿 to \"Party?\"").await;
        assert_summary(&bob, "ALICE reacted 🍿 to \"Party?\"").await;

        // Alice sends a newer message, this overwrites reaction summaries
        SystemTime::shift(Duration::from_secs(10));
        let alice_msg2 = alice.send_text(alice_chat.id, "kewl").await;
        bob.recv_msg(&alice_msg2).await;

        assert_summary(&alice, "kewl").await;
        assert_summary(&bob, "kewl").await;

        // Reactions to older messages still overwrite newer messages
        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice, alice_msg1.sender_msg_id, "🤘").await?;
        let alice_send_reaction = alice.pop_sent_msg().await;
        bob.recv_msg_opt(&alice_send_reaction).await;

        assert_summary(&alice, "You reacted 🤘 to \"Party?\"").await;
        assert_summary(&bob, "ALICE reacted 🤘 to \"Party?\"").await;

        // Retracted reactions remove all summary reactions
        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice, alice_msg1.sender_msg_id, "").await?;
        let alice_remove_reaction = alice.pop_sent_msg().await;
        bob.recv_msg_opt(&alice_remove_reaction).await;

        assert_summary(&alice, "kewl").await;
        assert_summary(&bob, "kewl").await;

        // Alice adds another reaction and then deletes the message reacted to; this will also delete reaction summary
        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice, alice_msg1.sender_msg_id, "🧹").await?;
        assert_summary(&alice, "You reacted 🧹 to \"Party?\"").await;

        delete_msgs(&alice, &[alice_msg1.sender_msg_id]).await?; // this will leave a tombstone
        assert_summary(&alice, "kewl").await;
        housekeeping(&alice).await?; // this will delete the tombstone
        assert_summary(&alice, "kewl").await;

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_forwarded_summary() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;

        // Alice adds a message to "Saved Messages"
        let self_chat = alice.get_self_chat().await;
        let msg_id = send_text_msg(&alice, self_chat.id, "foo".to_string()).await?;
        assert_summary(&alice, "foo").await;

        // Alice reacts to that message
        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice, msg_id, "🐫").await?;
        assert_summary(&alice, "You reacted 🐫 to \"foo\"").await;
        let reactions = get_msg_reactions(&alice, msg_id).await?;
        assert_eq!(reactions.by_contact.len(), 1);

        // Alice forwards that message to Bob: Reactions are not forwarded, the message is prefixed by "Forwarded".
        let bob_chat_id = alice.create_chat(&bob).await.id;
        forward_msgs(&alice, &[msg_id], bob_chat_id).await?;
        assert_summary(&alice, "Forwarded: foo").await; // forwarded messages are prefixed
        let chatlist = Chatlist::try_load(&alice, 0, None, None).await.unwrap();
        let forwarded_msg_id = chatlist.get_msg_id(0)?.unwrap();
        let reactions = get_msg_reactions(&alice, forwarded_msg_id).await?;
        assert!(reactions.is_empty()); // reactions are not forwarded

        // Alice reacts to forwarded message:
        // For reaction summary neither original message author nor "Forwarded" prefix is shown
        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice, forwarded_msg_id, "🐳").await?;
        assert_summary(&alice, "You reacted 🐳 to \"foo\"").await;
        let reactions = get_msg_reactions(&alice, msg_id).await?;
        assert_eq!(reactions.by_contact.len(), 1);

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_self_chat_multidevice_summary() -> Result<()> {
        let alice0 = TestContext::new_alice().await;
        let alice1 = TestContext::new_alice().await;
        let chat = alice0.get_self_chat().await;

        let msg_id = send_text_msg(&alice0, chat.id, "mom's birthday!".to_string()).await?;
        alice1.recv_msg(&alice0.pop_sent_msg().await).await;

        SystemTime::shift(Duration::from_secs(10));
        send_reaction(&alice0, msg_id, "👆").await?;
        let sync = alice0.pop_sent_msg().await;
        receive_imf(&alice1, sync.payload().as_bytes(), false).await?;

        assert_summary(&alice0, "You reacted 👆 to \"mom's birthday!\"").await;
        assert_summary(&alice1, "You reacted 👆 to \"mom's birthday!\"").await;

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_send_reaction_multidevice() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice0 = tcm.alice().await;
        let alice1 = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_id = alice0.create_chat(&bob).await.id;

        let alice0_msg_id = send_text_msg(&alice0, chat_id, "foo".to_string()).await?;
        let alice1_msg = alice1.recv_msg(&alice0.pop_sent_msg().await).await;

        send_reaction(&alice0, alice0_msg_id, "👀").await?;
        alice1.recv_msg_hidden(&alice0.pop_sent_msg().await).await;

        expect_reactions_changed_event(&alice0, chat_id, alice0_msg_id, ContactId::SELF).await?;
        expect_reactions_changed_event(&alice1, alice1_msg.chat_id, alice1_msg.id, ContactId::SELF)
            .await?;
        for a in [&alice0, &alice1] {
            expect_no_unwanted_events(a).await;
        }
        Ok(())
    }

    /// Tests that if reaction requests a read receipt,
    /// no read receipt is sent when the chat is marked as noticed.
    ///
    /// Reactions create hidden messages in the chat,
    /// and when marking the chat as noticed marks
    /// such messages as seen, read receipts should never be sent
    /// to avoid the sender of reaction from learning
    /// that receiver opened the chat.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_request_mdn() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        let alice_chat_id = alice.create_chat_id(bob).await;
        let alice_sent_msg = alice.send_text(alice_chat_id, "Hello!").await;

        let bob_msg = bob.recv_msg(&alice_sent_msg).await;
        bob_msg.chat_id.accept(bob).await?;
        assert_eq!(bob_msg.state, MessageState::InFresh);
        let bob_chat_id = bob_msg.chat_id;
        bob_chat_id.accept(bob).await?;

        markseen_msgs(bob, vec![bob_msg.id]).await?;
        assert_eq!(
            bob.sql
                .count(
                    "SELECT COUNT(*) FROM smtp_mdns WHERE from_id!=?",
                    (ContactId::SELF,)
                )
                .await?,
            1
        );
        bob.sql.execute("DELETE FROM smtp_mdns", ()).await?;

        // Construct reaction with an MDN request.
        // Note the `Chat-Disposition-Notification-To` header.
        let known_id = bob_msg.rfc724_mid;
        let new_id = "e2b6e69e-4124-4e2a-b79f-e4f1be667165@localhost";

        let plain_text = format!(
            "Content-Type: text/plain; charset=\"utf-8\"; protected-headers=\"v1\"; \r
        hp=\"cipher\"\r
Content-Disposition: reaction\r
From: \"Alice\" <alice@example.org>\r
To: \"Bob\" <bob@example.net>\r
Subject: Message from Alice\r
Date: Sat, 14 Mar 2026 01:02:03 +0000\r
In-Reply-To: <{known_id}>\r
References: <{known_id}>\r
Chat-Version: 1.0\r
Chat-Disposition-Notification-To: alice@example.org\r
Message-ID: <{new_id}>\r
HP-Outer: From: <alice@example.org>\r
HP-Outer: To: \"hidden-recipients\": ;\r
HP-Outer: Subject: [...]\r
HP-Outer: Date: Sat, 14 Mar 2026 01:02:03 +0000\r
HP-Outer: Message-ID: <{new_id}>\r
HP-Outer: In-Reply-To: <{known_id}>\r
HP-Outer: References: <{known_id}>\r
HP-Outer: Chat-Version: 1.0\r
Content-Transfer-Encoding: base64\r
\r
8J+RgA==\r
"
        );

        let alice_public_key = load_self_public_key(alice).await?;
        let bob_public_key = load_self_public_key(bob).await?;
        let alice_secret_key = load_self_secret_key(alice).await?;
        let public_keys_for_encryption = vec![alice_public_key, bob_public_key];
        let compress = true;
        let encrypted_payload = pk_encrypt(
            pgp_time(),
            plain_text.as_bytes().to_vec(),
            public_keys_for_encryption,
            Some(&alice_secret_key),
            compress,
            SeipdVersion::V2,
        )?;

        let boundary = "boundary123";
        let rcvd_mail = format!(
            "From: <alice@example.org>\r
To: \"hidden-recipients\": ;\r
Subject: [...]\r
Date: Sat, 14 Mar 2026 01:02:03 +0000\r
Message-ID: <{new_id}>\r
In-Reply-To: <{known_id}>\r
References: <{known_id}>\r
Content-Type: multipart/encrypted; protocol=\"application/pgp-encrypted\";\r
        boundary=\"{boundary}\"\r
MIME-Version: 1.0\r
\r
--{boundary}\r
Content-Type: application/pgp-encrypted; charset=\"utf-8\"\r
Content-Description: PGP/MIME version identification\r
Content-Transfer-Encoding: 7bit\r
\r
Version: 1\r
\r
--{boundary}\r
Content-Type: application/octet-stream; name=\"encrypted.asc\";\r
        charset=\"utf-8\"\r
Content-Description: OpenPGP encrypted message\r
Content-Disposition: inline; filename=\"encrypted.asc\";\r
Content-Transfer-Encoding: 7bit\r
\r
{encrypted_payload}
--{boundary}--\r
"
        );

        let received = receive_imf(bob, rcvd_mail.as_bytes(), false)
            .await?
            .unwrap();
        let bob_hidden_msg = Message::load_from_db(bob, *received.msg_ids.last().unwrap())
            .await
            .unwrap();
        assert!(bob_hidden_msg.hidden);
        assert_eq!(bob_hidden_msg.chat_id, bob_chat_id);

        // Bob does not see new message and cannot mark it as seen directly,
        // but can mark the chat as noticed when opening it.
        marknoticed_chat(bob, bob_chat_id).await?;

        assert_eq!(
            bob.sql
                .count(
                    "SELECT COUNT(*) FROM smtp_mdns WHERE from_id!=?",
                    (ContactId::SELF,)
                )
                .await?,
            0,
            "Bob should not send MDN to Alice"
        );

        // MDN request was ignored, but reaction was not.
        let reactions = get_msg_reactions(bob, bob_msg.id).await?;
        assert_eq!(reactions.by_contact.len(), 1);
        assert_eq!(reactions.frequencies.len(), 1);
        assert_eq!(reactions.frequencies[0].reaction.as_str(), "👀");
        assert_eq!(reactions.frequencies[0].count, 1);

        Ok(())
    }

    #[test]
    fn test_reaction_note_sanitize_bounds() {
        assert_eq!(sanitize_reaction_note(""), None);
        assert_eq!(sanitize_reaction_note("   \r\n\t  "), None);
        assert_eq!(
            sanitize_reaction_note("  hello\n\tworld\x07!  "),
            Some("hello world !".to_string())
        );
        let long = "a".repeat(MAX_REACTION_NOTE_CHARS + 50);
        let cleaned = sanitize_reaction_note(&long).unwrap();
        assert_eq!(cleaned.chars().count(), MAX_REACTION_NOTE_CHARS);
    }

    #[test]
    fn test_encode_reaction_with_note_rfc9078() {
        // ASCII note with spaces -> U+00A0, fits within 29 UTF-8 bytes
        let en = encode_reaction_with_note("👍", Some("  love   it  "));
        assert_eq!(en, "👍\u{00A0}love\u{00A0}it");
        assert!(en.len() <= MAX_REACTION_WIRE_BYTES);
        assert_eq!(Reaction::new(&en).as_str(), en);

        // Cyrillic note (2 bytes per char): 4 + 2 + 22 = 28 bytes <= 29
        let ru = encode_reaction_with_note("🔥", Some("супер круто"));
        assert_eq!(ru, "🔥\u{00A0}супер\u{00A0}круто");
        assert_eq!(ru.len(), 28);
        assert_eq!(Reaction::new(&ru).as_str(), ru);

        // Truncates cleanly at a UTF-8 char boundary when over 29 bytes
        let ru_long = encode_reaction_with_note("🔥", Some("абвгдежзийклмноп"));
        assert_eq!(ru_long, "🔥\u{00A0}абвгдежзийк");
        assert_eq!(ru_long.len(), 28);
        assert_eq!(Reaction::new(&ru_long).as_str(), ru_long);

        // Trailing NBSP after truncation is trimmed
        let trailing = encode_reaction_with_note("👍", Some("abcdefghijklmnopqrstuv wx"));
        assert!(!trailing.ends_with(REACTION_NOTE_NBSP));
        assert!(trailing.len() <= MAX_REACTION_WIRE_BYTES);
        assert_eq!(Reaction::new(&trailing).as_str(), trailing);

        // Empty reaction stays empty
        assert_eq!(encode_reaction_with_note("", Some("ignored")), "");

        // No note passes through Reaction::new unchanged
        assert_eq!(encode_reaction_with_note("🚀", None), "🚀");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_note_mime_roundtrip_and_clear() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        let alice_chat = alice.create_chat(bob).await;
        let sent_msg = alice.send_text(alice_chat.id, "Hello Bob").await;
        let bob_msg = bob.recv_msg(&sent_msg).await;
        bob_msg.chat_id.accept(bob).await?;

        // 1. Plain reaction omits Chat-Reaction-Note header (upstream-compatible).
        send_reaction(bob, bob_msg.id, "👍").await?;
        let plain_sent = bob.pop_sent_msg().await;
        let plain_mime =
            crate::mimeparser::MimeMessage::from_bytes(alice, plain_sent.payload().as_bytes())
                .await?;
        assert!(
            plain_mime
                .get_header(crate::headerdef::HeaderDef::ChatReactionNote)
                .is_none(),
            "plain reaction must not emit Chat-Reaction-Note header"
        );
        assert!(plain_mime.reaction_note.is_none());
        receive_imf(alice, plain_sent.payload().as_bytes(), false).await?;
        let ev1 = alice
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::IncomingReaction { .. }))
            .await;
        assert!(matches!(
            ev1,
            EventType::IncomingReaction { note: None, .. }
        ));
        let r = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert!(r.notes_by_contact.is_empty());

        // 2. New reaction note encodes <emoji>\u{00A0}<note> into a single
        //    <= 29-byte hidden RFC 9078 reaction without custom headers or
        //    visible chat messages, so every Delta Chat client shows the note
        //    inside the reaction chip.
        let msgs_before = crate::chat::get_chat_msgs(alice, alice_chat.id)
            .await?
            .len();
        send_reaction_with_note(bob, bob_msg.id, "🔥", Some("  Love   this!\nSo clean  ")).await?;
        let rx_sent = bob.pop_sent_msg().await;
        assert!(
            bob.pop_sent_msg_opt().await.is_none(),
            "note send must produce only a single hidden RFC 9078 reaction"
        );
        let rx_mime =
            crate::mimeparser::MimeMessage::from_bytes(alice, rx_sent.payload().as_bytes()).await?;
        assert!(rx_mime.parts.iter().any(|part| part.is_reaction));
        assert!(rx_mime.reaction_note.is_none());
        assert!(
            rx_mime
                .get_header(crate::headerdef::HeaderDef::ChatReactionNote)
                .is_none(),
            "new sends must not emit Chat-Reaction-Note header"
        );

        receive_imf(alice, rx_sent.payload().as_bytes(), false).await?;
        let expected_chip = "🔥\u{00A0}Love\u{00A0}this!\u{00A0}So\u{00A0}clean";
        let ev = alice
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::IncomingReaction { .. }))
            .await;
        match ev {
            EventType::IncomingReaction { reaction, note, .. } => {
                assert_eq!(reaction.as_str(), expected_chip);
                assert_eq!(note, None);
            }
            _ => panic!("expected IncomingReaction"),
        }

        let bob_contact_id = alice.add_or_lookup_contact_id(bob).await;
        let alice_r = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert_eq!(
            alice_r.by_contact.get(&bob_contact_id).map(|x| x.as_str()),
            Some(expected_chip)
        );
        assert!(alice_r.notes_by_contact.is_empty());
        assert_eq!(
            crate::chat::get_chat_msgs(alice, alice_chat.id)
                .await?
                .len(),
            msgs_before,
            "reaction note must not add a visible chat message"
        );

        // 2b. Cyrillic note roundtrip replaces previous chip cleanly.
        send_reaction_with_note(bob, bob_msg.id, "👍", Some("супер круто")).await?;
        let ru_sent = bob.pop_sent_msg().await;
        assert!(bob.pop_sent_msg_opt().await.is_none());
        receive_imf(alice, ru_sent.payload().as_bytes(), false).await?;
        let alice_ru = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert_eq!(
            alice_ru.by_contact.get(&bob_contact_id).map(|x| x.as_str()),
            Some("👍\u{00A0}супер\u{00A0}круто")
        );

        // 3. Legacy Chat-Reaction-Note headers from older Velta builds are still
        //    accepted and shown on the reaction chip (backward compat).
        let orig = Message::load_from_db(bob, bob_msg.id).await?;
        let mut legacy_rx = Message::new_text("🚀".to_string());
        legacy_rx.set_reaction();
        legacy_rx
            .param
            .set(Param::VeltaReactionNote, "Legacy chip note");
        legacy_rx.in_reply_to = Some(orig.rfc724_mid.clone());
        legacy_rx.hidden = true;
        send_msg(bob, bob_msg.chat_id, &mut legacy_rx).await?;
        let legacy_sent = bob.pop_sent_msg().await;
        receive_imf(alice, legacy_sent.payload().as_bytes(), false).await?;
        let alice_rl = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert_eq!(
            alice_rl
                .notes_by_contact
                .get(&bob_contact_id)
                .map(String::as_str),
            Some("Legacy chip note")
        );

        // 4. Retracting reaction clears reaction and sends no note message.
        send_reaction_with_note(bob, bob_msg.id, "", Some("ignored")).await?;
        let retract = bob.pop_sent_msg().await;
        assert!(
            bob.pop_sent_msg_opt().await.is_none(),
            "retract must not send a note text message"
        );
        receive_imf(alice, retract.payload().as_bytes(), false).await?;
        let alice_r3 = get_msg_reactions(alice, sent_msg.sender_msg_id).await?;
        assert!(alice_r3.is_empty());
        assert!(alice_r3.notes_by_contact.is_empty());

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_reaction_note_pending_out_of_order() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = &tcm.alice().await;
        let bob = &tcm.bob().await;

        let alice_chat = alice.create_chat(bob).await;
        let sent_msg = alice.send_text(alice_chat.id, "Hello out of order").await;

        // Legacy header-only note arrives before the target message and is
        // buffered in the pending table until the message lands. New-format
        // notes are normal messages and do not depend on this table.
        let orig = Message::load_from_db(alice, sent_msg.sender_msg_id).await?;
        let mut legacy_rx = Message::new_text("👏".to_string());
        legacy_rx.set_reaction();
        legacy_rx.param.set(Param::VeltaReactionNote, "First!");
        legacy_rx.in_reply_to = Some(orig.rfc724_mid.clone());
        legacy_rx.hidden = true;
        send_msg(alice, alice_chat.id, &mut legacy_rx).await?;
        let alice_reaction = alice.pop_sent_msg().await;

        // Bob receives Alice's reaction first (stored as pending), then Alice's message.
        bob.recv_msg_trash(&alice_reaction).await;
        let bob_msg = bob.recv_msg(&sent_msg).await;

        let bob_r = get_msg_reactions(bob, bob_msg.id).await?;
        let alice_id = bob.add_or_lookup_contact_id(alice).await;
        assert_eq!(
            bob_r.by_contact.get(&alice_id).map(|x| x.as_str()),
            Some("👏")
        );
        assert_eq!(
            bob_r.notes_by_contact.get(&alice_id).map(String::as_str),
            Some("First!")
        );
        Ok(())
    }

    /// Velta patch (#852): loading reactions must not wait for the write
    /// connection, otherwise any long write stalls loading messages.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn test_velta_reaction_note_reads_not_blocked_by_writer() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;

        let (locked_tx, locked_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        let writer = {
            let ctx = alice.ctx.clone();
            tokio::spawn(async move {
                ctx.sql
                    .call_write(move |_conn| {
                        locked_tx.send(()).ok();
                        release_rx.recv().ok();
                        Ok(())
                    })
                    .await
            })
        };
        locked_rx.await?;

        let reads = tokio::time::timeout(Duration::from_secs(5), async {
            let reactions = get_msg_reactions(&alice, msg_id).await?;
            let note = get_msg_reaction_note(&alice, msg_id, ContactId::SELF).await?;
            anyhow::Ok((reactions, note))
        })
        .await;
        release_tx.send(())?;
        writer.await??;

        let (reactions, note) = reads.expect("reading reactions waited for the writer")?;
        assert_eq!(
            reactions
                .notes_by_contact
                .get(&ContactId::SELF)
                .map(String::as_str),
            Some("Nice")
        );
        assert_eq!(note.as_deref(), Some("Nice"));
        Ok(())
    }

    /// Velta patch (#852): a database from before reaction notes gets both
    /// tables when it is opened or imported, without a dbversion step.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_note_tables_created_by_migrations() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        let dbversion = alice.sql.get_raw_config_int("dbversion").await?;

        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            alice
                .sql
                .execute(&format!("DROP TABLE IF EXISTS {table}"), ())
                .await?;
        }
        alice.sql.run_migrations(&alice).await?;
        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            assert!(alice.sql.table_exists(table).await?, "{table} is missing");
        }
        assert_eq!(alice.sql.get_raw_config_int("dbversion").await?, dbversion);

        // Running them again keeps existing notes.
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        alice.sql.run_migrations(&alice).await?;
        assert_eq!(
            get_msg_reaction_note(&alice, msg_id, ContactId::SELF)
                .await?
                .as_deref(),
            Some("Nice")
        );
        Ok(())
    }

    /// Velta patch (#852): counts stored notes of `msg_id`.
    async fn count_velta_reaction_notes(context: &Context, msg_id: MsgId) -> Result<i64> {
        let count: Option<i64> = context
            .sql
            .query_get_value(
                "SELECT COUNT(*) FROM velta_reaction_notes WHERE msg_id=?",
                (msg_id,),
            )
            .await?;
        Ok(count.unwrap_or_default())
    }

    /// Velta patch (#852): deleting a message removes its reaction notes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_notes_removed_on_message_delete() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 1);

        delete_msgs(&alice, &[msg_id]).await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 0);
        Ok(())
    }

    /// Velta patch (#852): an expired disappearing message removes its reaction notes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_notes_removed_on_message_expiry() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        chat.id
            .set_ephemeral_timer(
                &alice,
                crate::ephemeral::Timer::Enabled {
                    duration: std::num::NonZeroU32::new(60).unwrap(),
                },
            )
            .await?;
        let msg_id = alice.send_text(chat.id, "Hello").await.sender_msg_id;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat.id,
            ContactId::SELF,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 1);

        SystemTime::shift(Duration::from_secs(61));
        crate::ephemeral::delete_expired_messages(&alice, crate::tools::time()).await?;
        let chat_id: Option<ChatId> = alice
            .sql
            .query_get_value("SELECT chat_id FROM msgs WHERE id=?", (msg_id,))
            .await?;
        assert!(chat_id.is_none_or(|c| c == ChatId::TRASH));
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 0);
        Ok(())
    }

    /// Velta patch (#852): deleting a contact removes its reaction notes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_notes_removed_on_contact_delete() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_id = alice.create_chat_id(&bob).await;
        let msg_id = alice.send_text(chat_id, "Hello").await.sender_msg_id;
        let bob_id = alice.add_or_lookup_contact_id(&bob).await;
        set_msg_id_reaction(
            &alice,
            msg_id,
            chat_id,
            bob_id,
            crate::tools::time(),
            &Reaction::new("👍"),
            Some("Nice"),
        )
        .await?;
        assert_eq!(count_velta_reaction_notes(&alice, msg_id).await?, 1);

        // Removing the contact row, as `Contact::delete` does once the
        // contact is not in any chat.
        alice
            .sql
            .execute("DELETE FROM contacts WHERE id=?", (bob_id,))
            .await?;
        let notes = count_velta_reaction_notes(&alice, msg_id).await?;
        // Put the contact row back so the test context can print its chats.
        alice
            .sql
            .execute(
                "INSERT INTO contacts (id, name, addr) VALUES (?, 'Bob', 'bob@example.net')",
                (bob_id,),
            )
            .await?;
        assert_eq!(notes, 0);
        Ok(())
    }

    /// Velta patch (#852): the 90-day pending-reaction cleanup removes
    /// pending notes whose pending reaction is gone.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_pending_reaction_notes_removed_by_cleanup() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let now = crate::tools::time();
        for (mid, timestamp) in [
            ("old@example.org", now - 60 * 60 * 24 * 91),
            ("recent@example.org", now),
        ] {
            alice
                .sql
                .execute(
                    "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                     VALUES (?, ?, '👍', ?)",
                    (mid, ContactId::SELF, timestamp),
                )
                .await?;
            alice
                .sql
                .execute(
                    "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                     VALUES (?, ?, 'Nice')",
                    (mid, ContactId::SELF),
                )
                .await?;
        }
        // A note left behind by an earlier cleanup.
        alice
            .sql
            .execute(
                "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                 VALUES ('orphan@example.org', ?, 'Gone')",
                (ContactId::SELF,),
            )
            .await?;

        housekeeping(&alice).await?;

        let mids: Vec<String> = alice
            .sql
            .query_map_collect(
                "SELECT rfc724_mid FROM velta_pending_reaction_notes ORDER BY rfc724_mid",
                (),
                |row| Ok(row.get::<_, String>(0)?),
            )
            .await?;
        assert_eq!(mids, vec!["recent@example.org".to_string()]);
        Ok(())
    }

    /// Velta patch (#852): migrating note tables created without foreign keys
    /// keeps valid notes and drops notes of deleted messages and contacts.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_reaction_note_fk_migration() -> Result<()> {
        let alice = TestContext::new_alice().await;
        let chat = alice.get_self_chat().await;
        let kept_id = alice.send_text(chat.id, "Keep").await.sender_msg_id;
        let trashed_id = alice.send_text(chat.id, "Delete").await.sender_msg_id;

        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            alice
                .sql
                .execute(&format!("DROP TABLE IF EXISTS {table}"), ())
                .await?;
        }
        alice
            .sql
            .execute(
                "CREATE TABLE velta_reaction_notes (
                    msg_id INTEGER NOT NULL,
                    contact_id INTEGER NOT NULL,
                    note TEXT NOT NULL,
                    PRIMARY KEY (msg_id, contact_id)
                )",
                (),
            )
            .await?;
        alice
            .sql
            .execute(
                "CREATE TABLE velta_pending_reaction_notes (
                    rfc724_mid TEXT NOT NULL,
                    contact_id INTEGER NOT NULL,
                    note TEXT NOT NULL,
                    PRIMARY KEY (rfc724_mid, contact_id)
                )",
                (),
            )
            .await?;
        delete_msgs(&alice, &[trashed_id]).await?;
        for (msg_id, contact_id, note) in [
            (kept_id.to_u32(), ContactId::SELF.to_u32(), "Kept"),
            (trashed_id.to_u32(), ContactId::SELF.to_u32(), "Trashed"),
            (999_999, ContactId::SELF.to_u32(), "No message"),
            (kept_id.to_u32(), 999_999, "No contact"),
        ] {
            alice
                .sql
                .execute(
                    "INSERT INTO velta_reaction_notes (msg_id, contact_id, note) VALUES (?, ?, ?)",
                    (msg_id, contact_id, note),
                )
                .await?;
        }
        alice
            .sql
            .execute(
                "INSERT INTO pending_reactions (rfc724_mid, contact_id, reaction, timestamp)
                 VALUES ('pending@example.org', ?, '👍', ?)",
                (ContactId::SELF, crate::tools::time()),
            )
            .await?;
        for (mid, note) in [
            ("pending@example.org", "Pending"),
            ("gone@example.org", "Gone"),
        ] {
            alice
                .sql
                .execute(
                    "INSERT INTO velta_pending_reaction_notes (rfc724_mid, contact_id, note)
                     VALUES (?, ?, ?)",
                    (mid, ContactId::SELF, note),
                )
                .await?;
        }

        alice.sql.run_migrations(&alice).await?;

        let notes: Vec<(u32, String)> = alice
            .sql
            .query_map_collect(
                "SELECT msg_id, note FROM velta_reaction_notes ORDER BY msg_id, contact_id",
                (),
                |row| Ok((row.get::<_, u32>(0)?, row.get::<_, String>(1)?)),
            )
            .await?;
        assert_eq!(notes, vec![(kept_id.to_u32(), "Kept".to_string())]);
        let pending: Vec<String> = alice
            .sql
            .query_map_collect("SELECT note FROM velta_pending_reaction_notes", (), |row| {
                Ok(row.get::<_, String>(0)?)
            })
            .await?;
        assert_eq!(pending, vec!["Pending".to_string()]);
        for table in ["velta_reaction_notes", "velta_pending_reaction_notes"] {
            let schema: Option<String> = alice
                .sql
                .query_get_value(
                    "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
                    (table,),
                )
                .await?;
            assert!(
                schema.is_some_and(|s| s.contains("ON DELETE CASCADE")),
                "{table} has no foreign keys"
            );
        }

        // The migrated table cascades too, and running migrations again keeps the note.
        alice.sql.run_migrations(&alice).await?;
        assert_eq!(
            get_msg_reaction_note(&alice, kept_id, ContactId::SELF)
                .await?
                .as_deref(),
            Some("Kept")
        );
        delete_msgs(&alice, &[kept_id]).await?;
        assert_eq!(count_velta_reaction_notes(&alice, kept_id).await?, 0);
        Ok(())
    }
}

use std::collections::BTreeMap;

use deltachat::reaction::Reactions;
use serde::Serialize;
use typescript_type_def::TypeDef;

/// Velta patch (#852): a short text note attached to a reaction by one contact.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "ReactionNote", rename_all = "camelCase")]
pub struct JsonrpcReactionNote {
    /// Contact who attached the note.
    contact_id: u32,

    /// Short text note.
    note: String,

    /// True if we wrote this note.
    is_from_self: bool,
}

/// A single reaction emoji.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "Reaction", rename_all = "camelCase")]
pub struct JsonrpcReaction {
    /// Emoji.
    emoji: String,

    /// Emoji frequency.
    count: u32,

    /// True if we reacted with this emoji.
    is_from_self: bool,

    /// Velta patch (#852): optional short text notes attached to this emoji.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    notes: Vec<JsonrpcReactionNote>,
}

/// Structure representing all reactions to a particular message.
#[derive(Serialize, TypeDef, schemars::JsonSchema)]
#[serde(rename = "Reactions", rename_all = "camelCase")]
pub struct JsonrpcReactions {
    /// Map from a contact to it's reaction to message.
    ///
    /// There is only a single reaction per contact,
    /// but this contains a list of reactions for historical reasons.
    ///
    /// For channels subscribers, this map is empty or contains `ContactId::SELF` only.
    reactions_by_contact: BTreeMap<u32, Vec<String>>,
    /// Unique reactions and their count, sorted in descending order.
    reactions: Vec<JsonrpcReaction>,
    /// Velta patch (#852): map from a contact ID to their optional short reaction note.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    notes_by_contact: BTreeMap<u32, String>,
}

impl From<Reactions> for JsonrpcReactions {
    fn from(reactions: Reactions) -> Self {
        let reactions_by_contact: BTreeMap<u32, Vec<String>> = reactions
            .by_contact
            .iter()
            .map(|(key, value)| (key.to_u32(), vec![value.as_str().to_string()]))
            .collect();

        let notes_by_contact: BTreeMap<u32, String> = reactions
            .notes_by_contact
            .iter()
            .map(|(key, value)| (key.to_u32(), value.clone()))
            .collect();

        let reactions = reactions
            .frequencies
            .into_iter()
            .map(|entry| {
                let emoji = entry.reaction.as_str().to_string();
                let mut notes: Vec<JsonrpcReactionNote> = reactions
                    .by_contact
                    .iter()
                    .filter(|(_, r)| r.as_str() == emoji)
                    .filter_map(|(cid, _)| {
                        reactions
                            .notes_by_contact
                            .get(cid)
                            .map(|note| JsonrpcReactionNote {
                                contact_id: cid.to_u32(),
                                note: note.clone(),
                                is_from_self: *cid == deltachat::contact::ContactId::SELF,
                            })
                    })
                    .collect();
                // Show own note first so the sender sees their note immediately.
                notes.sort_by_key(|n| (!n.is_from_self, n.contact_id));
                JsonrpcReaction {
                    emoji,
                    count: entry.count,
                    is_from_self: entry.is_from_self,
                    notes,
                }
            })
            .collect();

        JsonrpcReactions {
            reactions_by_contact,
            reactions,
            notes_by_contact,
        }
    }
}

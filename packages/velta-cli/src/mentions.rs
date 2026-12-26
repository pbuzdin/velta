//! @mention composer matching for Velta TUI, mirroring `app/js/mentions.js`
//! and `docs/mentions.md`: wire text is `@Display Name (C0FE)` (trailing space
//! included) or `@Name` when no key fingerprint is known.

/// ContactId::SELF in core.
pub const SELF_ID: u32 = 1;
/// Bare `@` lists everyone only when the other-member count is at most this.
pub const BARE_AT_MAX: usize = 10;
pub const MAX_RESULTS: usize = 8;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub id: u32,
    pub name: String,
    pub code: String,
}

/// Inserted token, with trailing space (`@Name (C0FE) ` or `@Name `).
pub fn mention_token(member: &Member) -> String {
    let name = member.name.trim();
    if member.code.is_empty() {
        format!("@{name} ")
    } else {
        format!("@{name} ({}) ", member.code)
    }
}

fn is_query_boundary(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '(' | '[' | '{' | '"' | '\'' | '\u{ab}')
}

fn has_double_ws(q: &str) -> bool {
    let mut prev_ws = false;
    for c in q.chars() {
        if c.is_whitespace() {
            if prev_ws {
                return true;
            }
            prev_ws = true;
        } else {
            prev_ws = false;
        }
    }
    false
}

/// The `@query` being typed at the end of the composer, as `(start_byte, query)`.
pub fn mention_query(text: &str) -> Option<(usize, String)> {
    let at = text.rfind('@')?;
    if at > 0 {
        let prev = text[..at].chars().next_back()?;
        if !is_query_boundary(prev) {
            return None;
        }
    }
    let q = &text[at + 1..];
    if q.chars().count() > 40
        || q.starts_with(char::is_whitespace)
        || q.contains('\n')
        || has_double_ws(q)
        || q.contains('@')
        || q.contains('(')
    {
        return None;
    }
    Some((at, q.to_string()))
}

/// Filtered member list: prefix match, then word prefix, then substring;
/// self excluded; at most `MAX_RESULTS`. Bare `@` in a chat with more than
/// `BARE_AT_MAX` other members waits for at least one character.
pub fn mention_candidates(members: &[Member], query: &str) -> Vec<Member> {
    if query.is_empty() {
        let others = members.iter().filter(|m| m.id != SELF_ID).count();
        if others > BARE_AT_MAX {
            return Vec::new();
        }
    }
    let q = query.trim().to_lowercase();
    let mut scored: Vec<(u8, String, Member)> = Vec::new();
    for m in members {
        if m.id == SELF_ID || m.name.trim().is_empty() {
            continue;
        }
        let n = m.name.to_lowercase();
        let rank = if q.is_empty() {
            1
        } else if n.starts_with(&q) {
            0
        } else if n.split_whitespace().any(|w| w.starts_with(&q)) {
            1
        } else if n.contains(&q) {
            2
        } else {
            continue;
        };
        scored.push((rank, m.name.clone(), m.clone()));
    }
    scored.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    scored
        .into_iter()
        .take(MAX_RESULTS)
        .map(|(_, _, m)| m)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(id: u32, name: &str, code: &str) -> Member {
        Member {
            id,
            name: name.into(),
            code: code.into(),
        }
    }

    #[test]
    fn token_format_matches_web() {
        assert_eq!(
            mention_token(&m(2, "Ada Byron", "C0FE")),
            "@Ada Byron (C0FE) "
        );
        assert_eq!(mention_token(&m(3, "Ada NoKey", "")), "@Ada NoKey ");
    }

    #[test]
    fn query_respects_word_boundary_and_allows_single_space() {
        assert_eq!(
            mention_query("hi @ad").map(|(_, q)| q).as_deref(),
            Some("ad")
        );
        assert_eq!(
            mention_query("@Ada B").map(|(_, q)| q).as_deref(),
            Some("Ada B")
        );
        assert!(mention_query("me@example.org").is_none());
        assert!(mention_query("@@x").is_none());
        assert!(mention_query("@ leading").is_none());
        assert!(mention_query("@two  spaces").is_none());
        assert!(mention_query("@x\ny").is_none());
        assert!(mention_query("(@a").is_some());
    }

    #[test]
    fn bare_at_lists_small_groups_only() {
        let small: Vec<Member> = (2..=6)
            .map(|i| m(i, &format!("User {i}"), "ABCD"))
            .collect();
        assert_eq!(mention_candidates(&small, "").len(), 5);

        let big: Vec<Member> = (2..=14)
            .map(|i| m(i, &format!("User {i}"), "ABCD"))
            .collect();
        assert!(
            mention_candidates(&big, "").is_empty(),
            "bare @ waits in >10-member chat"
        );
        assert_eq!(
            mention_candidates(&big, "u").len(),
            MAX_RESULTS.min(10),
            "one char opens filtered list"
        );
    }

    #[test]
    fn filter_ranks_prefix_then_word_then_substring_and_skips_self() {
        let members = vec![
            m(SELF_ID, "Al Self", "1111"),
            m(2, "Xal Substring", "2222"),
            m(3, "Zed AlWord", "3333"),
            m(4, "Al Prefix", "4444"),
        ];
        let names: Vec<String> = mention_candidates(&members, "al")
            .into_iter()
            .map(|x| x.name)
            .collect();
        assert_eq!(names, vec!["Al Prefix", "Zed AlWord", "Xal Substring"]);
    }
}

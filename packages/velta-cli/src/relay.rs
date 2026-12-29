//! Relay input for account creation: the same normalization as the desktop
//! and KMP onboarding (`normalizeRelayLink`), plus full `dclogin:` links.

use anyhow::{bail, Result};

/// Longest relay input accepted (a pasted link with credentials).
const MAX_INPUT: usize = 2048;

/// Where a new account gets its first relay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayChoice {
    /// Core autorelay: probe the public pool and use the fastest responder
    /// (`init_transports`, `core/src/autorelay.rs`). No hostnames here.
    Auto,
    /// A normalized `dcaccount:` link or a `dclogin:` link, passed to the core.
    Link(String),
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &s[prefix.len()..])
}

/// `^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(:\d+)?$`, case-insensitive, as in app.js.
fn valid_relay_host(host: &str) -> bool {
    let (name, port) = match host.rsplit_once(':') {
        Some((n, p)) => (n, Some(p)),
        None => (host, None),
    };
    if let Some(p) = port {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    let bytes = name.as_bytes();
    let Some(&first) = bytes.first() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'.' || *b == b'-')
    {
        return false;
    }
    let Some((labels, tld)) = name.rsplit_once('.') else {
        return false;
    };
    !labels.is_empty() && tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic())
}

/// Normalize user relay input:
/// - `nine.testrun.org`, `https://nine.testrun.org`, `https://nine.testrun.org/new`
///   → `dcaccount:https://nine.testrun.org/new`
/// - `dcaccount:…` and `dclogin:…` (any scheme case) → unchanged
///
/// `None` for empty or invalid input. The error never repeats the input,
/// because a `dclogin:` link can carry a password.
pub fn normalize_relay_link(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() || s.len() > MAX_INPUT {
        return None;
    }
    if strip_prefix_ci(s, "dcaccount:").is_some_and(|rest| !rest.trim().is_empty())
        || strip_prefix_ci(s, "dclogin:").is_some_and(|rest| !rest.trim().is_empty())
    {
        return Some(s.to_string());
    }
    let mut host = s;
    for scheme in ["https://", "http://"] {
        if let Some(rest) = strip_prefix_ci(host, scheme) {
            host = rest;
            break;
        }
    }
    let host = host.split('/').next().unwrap_or("").trim();
    if !valid_relay_host(host) {
        return None;
    }
    Some(format!("dcaccount:https://{host}/new"))
}

/// Parse and validate `--relay` input.
pub fn parse_relay(raw: &str) -> Result<RelayChoice> {
    match normalize_relay_link(raw) {
        Some(link) => Ok(RelayChoice::Link(link)),
        None if raw.trim().is_empty() => {
            bail!("the relay is empty; give a relay domain or a dcaccount:/dclogin: link")
        }
        None => bail!(
            "that does not look like a chatmail relay: use a domain such as nine.testrun.org, \
             an https:// URL, or a dcaccount:/dclogin: link"
        ),
    }
}

/// Display form of a relay link being typed: hides the query string (where
/// `dclogin:` carries `p=` / `password=`) and any `user:pass@` password.
pub fn mask_relay_display(raw: &str) -> String {
    let (head, has_query) = match raw.split_once('?') {
        Some((h, _)) => (h, true),
        None => (raw, false),
    };
    let head = match head.split_once(':') {
        Some((scheme, rest)) => match rest.rsplit_once('@') {
            Some((userinfo, host)) => match userinfo.split_once(':') {
                Some((user, _)) => format!("{scheme}:{user}:***@{host}"),
                None => format!("{scheme}:{userinfo}@{host}"),
            },
            None => format!("{scheme}:{rest}"),
        },
        None => head.to_string(),
    };
    if has_query {
        format!("{head}?…")
    } else {
        head
    }
}

/// Host part of a normalized link, for display. Never shows `dclogin:`
/// credentials: only the domain after `@` (or the dcaccount host).
pub fn relay_label(link: &str) -> String {
    if let Some(rest) = strip_prefix_ci(link, "dcaccount:") {
        let rest = strip_prefix_ci(rest, "https://")
            .or_else(|| strip_prefix_ci(rest, "http://"))
            .unwrap_or(rest);
        return rest.split(['/', '?', '#']).next().unwrap_or("").to_string();
    }
    if let Some(rest) = strip_prefix_ci(link, "dclogin:") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        return authority
            .rsplit_once('@')
            .map(|(_, h)| h.to_string())
            .unwrap_or_default();
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_domains_and_urls() {
        for input in [
            "nine.testrun.org",
            " nine.testrun.org ",
            "https://nine.testrun.org",
            "https://nine.testrun.org/new",
            "HTTPS://nine.testrun.org/new",
            "http://nine.testrun.org/",
            "nine.testrun.org/new",
        ] {
            assert_eq!(
                normalize_relay_link(input).as_deref(),
                Some("dcaccount:https://nine.testrun.org/new"),
                "{input}"
            );
        }
        assert_eq!(
            normalize_relay_link("Relay.Example.ORG:8443").as_deref(),
            Some("dcaccount:https://Relay.Example.ORG:8443/new")
        );
    }

    #[test]
    fn passes_full_links_through() {
        assert_eq!(
            normalize_relay_link("DCACCOUNT:https://a.example/new").as_deref(),
            Some("DCACCOUNT:https://a.example/new")
        );
        assert_eq!(
            normalize_relay_link("dclogin:me@example.org/?p=secret").as_deref(),
            Some("dclogin:me@example.org/?p=secret")
        );
        assert_eq!(
            normalize_relay_link("DcLogin:me@example.org/?p=x").as_deref(),
            Some("DcLogin:me@example.org/?p=x")
        );
    }

    #[test]
    fn rejects_invalid_input() {
        for input in [
            "",
            "   ",
            "not a host",
            "localhost",
            "-bad.example",
            "example.c",
            "exa_mple.org",
            "dcaccount:",
            "dclogin:  ",
            "https://",
            "nine.testrun.org:12a",
            "user@nine.testrun.org",
        ] {
            assert_eq!(normalize_relay_link(input), None, "{input:?}");
            assert!(parse_relay(input).is_err(), "{input:?}");
        }
        let err = parse_relay("bad dclogin:me@secret")
            .unwrap_err()
            .to_string();
        assert!(!err.contains("secret"), "{err}");
    }

    #[test]
    fn mask_relay_display_hides_query_and_password() {
        assert_eq!(
            mask_relay_display("dclogin:example.org?email=a%40b.example&password=TOPSECRETPW"),
            "dclogin:example.org?…"
        );
        assert_eq!(
            mask_relay_display("dclogin:me@example.org/?p=secret"),
            "dclogin:me@example.org/?…"
        );
        assert_eq!(
            mask_relay_display("dclogin:user:secretpw@example.org"),
            "dclogin:user:***@example.org"
        );
        assert_eq!(
            mask_relay_display("dclogin:me@example.org"),
            "dclogin:me@example.org"
        );
        assert_eq!(mask_relay_display("nine.testrun.org"), "nine.testrun.org");
    }

    #[test]
    fn labels_hide_credentials() {
        assert_eq!(
            relay_label("dcaccount:https://nine.testrun.org/new"),
            "nine.testrun.org"
        );
        assert_eq!(
            relay_label("dclogin:me@example.org/?p=secret"),
            "example.org"
        );
    }
}

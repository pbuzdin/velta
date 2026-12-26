//! Local `/` command menu for Velta TUI. Selecting a suggestion inserts the
//! command token (never auto-runs); Enter executes a parsed local command only
//! once the menu is closed. Unrecognized `/...` text (e.g. bot `/start`) is
//! sent as ordinary message text.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SlashCmd {
    pub name: &'static str,
    pub args_hint: &'static str,
    pub summary: &'static str,
}

pub const SLASH_COMMANDS: &[SlashCmd] = &[
    SlashCmd {
        name: "new",
        args_hint: "<email> [name]",
        summary: "start a chat by address",
    },
    SlashCmd {
        name: "group",
        args_hint: "<name>",
        summary: "create a group chat",
    },
    SlashCmd {
        name: "add",
        args_hint: "<email>",
        summary: "add member to this group",
    },
    SlashCmd {
        name: "invite",
        args_hint: "",
        summary: "show invite QR for this chat",
    },
    SlashCmd {
        name: "join",
        args_hint: "<invite>",
        summary: "join via invite link or QR",
    },
    SlashCmd {
        name: "receive",
        args_hint: "",
        summary: "receive profile from phone",
    },
    SlashCmd {
        name: "help",
        args_hint: "",
        summary: "show keys and commands help",
    },
    SlashCmd {
        name: "welcome",
        args_hint: "",
        summary: "show version and features card",
    },
    SlashCmd {
        name: "attach",
        args_hint: "<path> [caption]",
        summary: "send a file or image to this chat",
    },
    SlashCmd {
        name: "say",
        args_hint: "<text>",
        summary: "send literal text starting with /",
    },
];

/// Command query after `/` while the composer starts with `/` and no space
/// has been typed yet. None once arguments begin (menu closes).
pub fn slash_query(text: &str) -> Option<String> {
    let rest = text.strip_prefix('/')?;
    if rest.chars().any(char::is_whitespace) || rest.chars().count() > 32 {
        return None;
    }
    Some(rest.to_string())
}

pub fn filter_commands(query: &str) -> Vec<SlashCmd> {
    let q = query.to_lowercase();
    SLASH_COMMANDS
        .iter()
        .copied()
        .filter(|c| c.name.starts_with(&q))
        .collect()
}

/// Text inserted by Tab/Enter on a menu suggestion (trailing space included).
pub fn completion_text(cmd: &SlashCmd) -> String {
    format!("/{} ", cmd.name)
}

#[derive(Debug, PartialEq, Eq)]
pub enum LocalCmd {
    NewChat { addr: String, name: String },
    NewGroup { name: String },
    AddMember { addr: String },
    Invite,
    Join { code: String },
    Receive,
    Help,
    About,
    Say { text: String },
    Attach { path: String, caption: String },
}

/// Split `/attach` arguments into the path and the optional caption. The path
/// may be wrapped in `"` or `'` so it can contain spaces.
fn parse_attach_args(rest: &str) -> Result<(String, String), String> {
    let usage = || "usage: /attach <path> [caption]".to_string();
    let rest = rest.trim();
    let (path, caption) = match rest.chars().next() {
        Some(q @ ('"' | '\'')) => {
            let body = &rest[1..];
            let end = body.find(q).ok_or_else(usage)?;
            (&body[..end], body[end + 1..].trim())
        }
        Some(_) => match rest.find(char::is_whitespace) {
            Some(i) => (&rest[..i], rest[i..].trim()),
            None => (rest, ""),
        },
        None => return Err(usage()),
    };
    if path.is_empty() {
        return Err(usage());
    }
    Ok((path.to_string(), caption.to_string()))
}

/// Parse a line starting with `/` as a local TUI command. `Ok(None)` means
/// the command token is not a local command and must be sent as message text.
pub fn parse_local_command(text: &str) -> Option<Result<LocalCmd, String>> {
    let body = text.strip_prefix('/')?;
    let (cmd, rest) = match body.find(char::is_whitespace) {
        Some(i) => (&body[..i], body[i..].trim()),
        None => (body, ""),
    };
    let usage = |u: &str| Some(Err(format!("usage: {u}")));
    match cmd.to_ascii_lowercase().as_str() {
        "new" => {
            let mut parts = rest.splitn(2, char::is_whitespace);
            let Some(addr) = parts.next().filter(|s| !s.is_empty()) else {
                return usage("/new <email> [name]");
            };
            let name = parts.next().unwrap_or("").trim().to_string();
            Some(Ok(LocalCmd::NewChat {
                addr: addr.to_string(),
                name,
            }))
        }
        "group" => {
            if rest.is_empty() {
                return usage("/group <name>");
            }
            Some(Ok(LocalCmd::NewGroup {
                name: rest.to_string(),
            }))
        }
        "add" => {
            if rest.is_empty() {
                return usage("/add <email>");
            }
            let addr = rest.split_whitespace().next().unwrap_or(rest).to_string();
            Some(Ok(LocalCmd::AddMember { addr }))
        }
        "invite" => {
            if !rest.is_empty() {
                return usage("/invite");
            }
            Some(Ok(LocalCmd::Invite))
        }
        "join" => {
            if rest.is_empty() {
                return usage("/join <invite link or QR code>");
            }
            Some(Ok(LocalCmd::Join {
                code: rest.to_string(),
            }))
        }
        "receive" => {
            if !rest.is_empty() {
                return usage("/receive");
            }
            Some(Ok(LocalCmd::Receive))
        }
        "help" => {
            if !rest.is_empty() {
                return usage("/help");
            }
            Some(Ok(LocalCmd::Help))
        }
        "welcome" | "about" => {
            if !rest.is_empty() {
                return usage("/welcome");
            }
            Some(Ok(LocalCmd::About))
        }
        "say" => {
            if rest.is_empty() {
                return usage("/say <text>");
            }
            Some(Ok(LocalCmd::Say {
                text: rest.to_string(),
            }))
        }
        "attach" => match parse_attach_args(rest) {
            Ok((path, caption)) => Some(Ok(LocalCmd::Attach { path, caption })),
            Err(e) => Some(Err(e)),
        },
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slash_query_only_while_first_token() {
        assert_eq!(slash_query("/").as_deref(), Some(""));
        assert_eq!(slash_query("/ne").as_deref(), Some("ne"));
        assert!(slash_query("hello /ne").is_none());
        assert!(slash_query("/new a@b").is_none());
    }

    #[test]
    fn filter_and_completion() {
        let hits = filter_commands("in");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].name, "invite");
        assert_eq!(completion_text(&hits[0]), "/invite ");
        assert_eq!(filter_commands("").len(), SLASH_COMMANDS.len());
    }

    #[test]
    fn parses_local_commands_and_lets_bot_commands_pass_through() {
        assert_eq!(
            parse_local_command("/new ada@example.org Ada Lovelace"),
            Some(Ok(LocalCmd::NewChat {
                addr: "ada@example.org".into(),
                name: "Ada Lovelace".into()
            }))
        );
        assert_eq!(
            parse_local_command("/group  Weekend Trip "),
            Some(Ok(LocalCmd::NewGroup {
                name: "Weekend Trip".into()
            }))
        );
        assert_eq!(parse_local_command("/invite"), Some(Ok(LocalCmd::Invite)));
        assert_eq!(
            parse_local_command("/say /new literal"),
            Some(Ok(LocalCmd::Say {
                text: "/new literal".into()
            }))
        );
        assert!(matches!(
            parse_local_command("/new"),
            Some(Err(e)) if e.contains("usage:")
        ));
        assert_eq!(parse_local_command("/start"), None);
        assert_eq!(parse_local_command("/giphy cats"), None);
        assert_eq!(parse_local_command("/"), None);
        assert_eq!(parse_local_command("ordinary text"), None);
    }

    #[test]
    fn parses_attach_with_caption_quotes_and_missing_path() {
        let attach = |path: &str, caption: &str| {
            Some(Ok(LocalCmd::Attach {
                path: path.into(),
                caption: caption.into(),
            }))
        };
        assert_eq!(
            parse_local_command("/attach photo.png"),
            attach("photo.png", "")
        );
        assert_eq!(
            parse_local_command("/attach photo.png look at  this "),
            attach("photo.png", "look at  this")
        );
        assert_eq!(
            parse_local_command(r#"/attach "my photos/a b.png" nice shot"#),
            attach("my photos/a b.png", "nice shot")
        );
        assert_eq!(
            parse_local_command("/attach 'my photos/a b.png'"),
            attach("my photos/a b.png", "")
        );
        assert_eq!(
            parse_local_command("/attach ~/a.png hi"),
            attach("~/a.png", "hi")
        );
        for bad in [
            "/attach",
            "/attach   ",
            r#"/attach """#,
            r#"/attach "open.png"#,
        ] {
            assert!(
                matches!(parse_local_command(bad), Some(Err(e)) if e.contains("usage: /attach")),
                "{bad}"
            );
        }
        assert!(filter_commands("at").iter().any(|c| c.name == "attach"));
    }
}

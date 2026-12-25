//! In-process adapter over the vendored Delta Chat core (`deltachat::accounts::Accounts`).

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context as _, Result};
use deltachat::accounts::Accounts;
use deltachat::blob::open_blob;
use deltachat::chat::{get_chat_msgs, send_text_msg, Chat, ChatId};
use deltachat::chatlist::Chatlist;
use deltachat::config::Config;
use deltachat::constants::DC_GCL_NO_SPECIALS;
use deltachat::contact::Contact;
use deltachat::context::Context;
use deltachat::message::{Message, MessageState, MsgId, Viewtype};
use deltachat::securejoin::get_securejoin_qr;
use deltachat::{EventEmitter, EventType};
use serde_json::{json, Value};

use crate::security::{self, sanitize_line, sanitize_terminal_text, DbKey};

/// Resolve the accounts root that holds `accounts.toml`, accepting either the
/// Velta data dir (`<data>`), its `accounts/` dir, or the legacy nested
/// `<data>/accounts/accounts/` layout (same rule as the Tauri shell).
pub fn resolve_accounts_root(data_dir: &Path) -> PathBuf {
    if data_dir.join("accounts.toml").is_file() {
        return data_dir.to_path_buf();
    }
    let shallow = data_dir.join("accounts");
    if shallow.join("accounts.toml").is_file() {
        return shallow;
    }
    let deep = shallow.join("accounts");
    if deep.join("accounts.toml").is_file() {
        return deep;
    }
    shallow
}

/// Default Velta data dir for this platform (Tauri `AppLocalData` of `org.velta`).
pub fn default_data_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    {
        home.map(|h| h.join("Library/Application Support/org.velta"))
            .unwrap_or_else(|| PathBuf::from("org.velta"))
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(|d| PathBuf::from(d).join("org.velta"))
            .unwrap_or_else(|| PathBuf::from("org.velta"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| home.map(|h| h.join(".local/share")))
            .unwrap_or_else(|| PathBuf::from("."))
            .join("org.velta")
    }
}

pub struct Client {
    pub accounts: Accounts,
    root: PathBuf,
}

/// Where the database key came from / how to get it.
pub struct UnlockOptions {
    pub db_key_stdin: bool,
    /// Allow the masked prompt when no key is found elsewhere.
    pub interactive: bool,
    /// Allow creating a brand-new profile directory when accounts.toml does not exist yet.
    pub allow_new: bool,
}

/// Obtain the DEK without ever taking it from argv or the environment.
fn obtain_key(root: &Path, opts: &UnlockOptions) -> Result<Option<DbKey>> {
    if opts.db_key_stdin {
        let key = security::key_from_stdin()?;
        if !security::key_opens_all(root, &key) {
            bail!("the database key from stdin does not open this profile");
        }
        return Ok(Some(key));
    }
    if !security::has_encrypted_db(root) {
        return Ok(None);
    }
    if let Some(key) = security::key_from_keyring() {
        if security::key_opens_all(root, &key) {
            return Ok(Some(key));
        }
    }
    if opts.interactive {
        if let Some(key) = security::key_from_prompt("Velta database key (64 hex chars): ")? {
            if !security::key_opens_all(root, &key) {
                bail!("that database key does not open this profile");
            }
            return Ok(Some(key));
        }
    }
    bail!(
        "This profile's databases are encrypted and no key was found in the OS keyring.\n\
         Pipe the key with --db-key-stdin, or run interactively to be prompted."
    )
}

/// Hand the key to the core the only way it accepts it: `VELTA_DB_KEY` in
/// this process (#178). Any inherited value is dropped first, so the key is
/// never taken from the environment. Must run before threads that read the
/// environment start and before `Accounts::new`.
fn install_core_key(key: Option<&DbKey>) {
    // SAFETY: called from `main` before the tokio runtime (and any other
    // thread) is created.
    unsafe {
        match key {
            Some(k) => std::env::set_var("VELTA_DB_KEY", &*k.core_form()),
            None => std::env::remove_var("VELTA_DB_KEY"),
        }
    }
}

/// Obtain or initialize a DEK for a brand-new profile directory.
fn obtain_new_profile_key(opts: &UnlockOptions) -> Result<Option<DbKey>> {
    if opts.db_key_stdin {
        return Ok(Some(security::key_from_stdin()?));
    }
    if let Some(key) = security::key_from_keyring() {
        return Ok(Some(key));
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let key = DbKey::generate()?;
        if security::save_key_to_keyring(&key).is_ok() {
            return Ok(Some(key));
        }
        eprintln!("velta: OS keyring unavailable; new profile will be stored unencrypted (pass --db-key-stdin to encrypt).");
        Ok(None)
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        if opts.interactive {
            if let Some(key) = security::key_from_prompt(
                "Optional 64-hex database key for this new profile (Enter to skip): ",
            )? {
                return Ok(Some(key));
            }
        }
        Ok(None)
    }
}

/// Resolve the key before the async runtime starts.
pub fn prepare_key(data_dir: &Path, opts: &UnlockOptions) -> Result<Option<DbKey>> {
    let root = resolve_accounts_root(data_dir);
    if !root.join("accounts.toml").is_file() {
        if !opts.allow_new {
            bail!(
                "No Velta profile found at {} (no accounts.toml). Pass --data-dir <path>.",
                sanitize_line(&root.display().to_string())
            );
        }
        std::fs::create_dir_all(&root)
            .with_context(|| format!("creating profile directory {}", root.display()))?;
        security::ensure_profile_free(&root)?;
        let key = obtain_new_profile_key(opts)?;
        install_core_key(key.as_ref());
        return Ok(key);
    }
    security::ensure_profile_free(&root)?;
    security::ensure_upgrade_finished(&root)?;
    let key = obtain_key(&root, opts)?;
    install_core_key(key.as_ref());
    Ok(key)
}

impl Client {
    pub async fn open(data_dir: &Path) -> Result<Self> {
        let root = resolve_accounts_root(data_dir);
        let accounts = Accounts::new(root.clone(), true).await.map_err(|e| {
            let msg = format!("{e:#}");
            if msg.contains("accounts.lock") {
                anyhow!("This Velta profile is in use by another Velta process. Close it and try again.")
            } else {
                anyhow!("opening the profile: {msg}")
            }
        })?;
        Ok(Self { accounts, root })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn context(&self, account: Option<u32>) -> Result<Context> {
        match account {
            Some(id) => self
                .accounts
                .get_account(id)
                .ok_or_else(|| anyhow!("no account with id {id}")),
            None => self
                .accounts
                .get_selected_account()
                .or_else(|| {
                    self.accounts
                        .get_all()
                        .first()
                        .and_then(|id| self.accounts.get_account(*id))
                })
                .ok_or_else(|| anyhow!("this profile has no accounts")),
        }
    }

    pub async fn list_accounts(&self) -> Result<Vec<Value>> {
        let selected = self.accounts.get_selected_account_id();
        let mut out = Vec::new();
        for id in self.accounts.get_all() {
            let Some(ctx) = self.accounts.get_account(id) else {
                continue;
            };
            // Sanitized here so `--json` output is clean too.
            let addr = sanitize_line(&ctx.get_config(Config::Addr).await?.unwrap_or_default());
            let name = sanitize_line(
                &ctx.get_config(Config::Displayname)
                    .await?
                    .unwrap_or_default(),
            );
            out.push(json!({
                "id": id,
                "addr": addr,
                "name": name,
                "selected": selected == Some(id),
                "open": ctx.is_open().await,
            }));
        }
        Ok(out)
    }
}

pub fn chat_id(raw: u32) -> ChatId {
    ChatId::new(raw)
}

fn viewtype_label(v: Viewtype) -> Option<&'static str> {
    match v {
        Viewtype::Image => Some("image"),
        Viewtype::Gif => Some("gif"),
        Viewtype::Sticker => Some("sticker"),
        Viewtype::Audio => Some("audio"),
        Viewtype::Voice => Some("voice"),
        Viewtype::Video => Some("video"),
        Viewtype::File => Some("file"),
        Viewtype::Webxdc => Some("app"),
        _ => None,
    }
}

fn human_size(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    let b = bytes as f64;
    if b < KB {
        format!("{bytes} B")
    } else if b < KB * KB {
        format!("{:.0} KB", b / KB)
    } else {
        format!("{:.1} MB", b / (KB * KB))
    }
}

/// `[image: photo.jpg, 120 KB]`-style placeholder for an attachment.
pub fn attachment_placeholder(msg: &Message, ctx: &Context) -> Option<String> {
    let label = viewtype_label(msg.get_viewtype())?;
    let name = msg
        .get_filename()
        .map(|n| sanitize_line(&n))
        .unwrap_or_else(|| "unnamed".into());
    let size = msg
        .get_file(ctx)
        .and_then(|p| open_blob(ctx, &p).ok())
        .map(|blob| blob.len());
    Some(match size {
        Some(s) => format!("[{label}: {name}, {}]", human_size(s)),
        None => format!("[{label}: {name}]"),
    })
}

#[derive(Clone, Debug)]
pub struct ChatRow {
    pub id: u32,
    pub name: String,
    pub preview: String,
    pub contact_request: bool,
}

pub async fn list_chats(ctx: &Context) -> Result<Vec<ChatRow>> {
    let list = Chatlist::try_load(ctx, DC_GCL_NO_SPECIALS, None, None).await?;
    let mut rows = Vec::with_capacity(list.len());
    for i in 0..list.len() {
        let id = list.get_chat_id(i)?;
        if id.is_special() {
            continue;
        }
        let chat = Chat::load_from_db(ctx, id).await?;
        let summary = list.get_summary(ctx, i, Some(&chat)).await?;
        let preview = match summary.prefix {
            Some(p) => format!("{}: {}", p, summary.text),
            None => summary.text,
        };
        rows.push(ChatRow {
            id: id.to_u32(),
            name: sanitize_line(chat.get_name()),
            preview: sanitize_line(&preview.replace('\n', " ")),
            contact_request: chat.is_contact_request(),
        });
    }
    Ok(rows)
}

#[derive(Clone, Debug)]
pub struct MsgRow {
    pub id: u32,
    pub chat_id: u32,
    pub from: String,
    pub outgoing: bool,
    pub timestamp: i64,
    pub text: String,
    pub attachment: Option<String>,
    pub image_path: Option<PathBuf>,
    pub is_image: bool,
    /// `#m<8hex>` message mention (#924), when the message has an RFC 724 Message-ID.
    pub mention: Option<String>,
}

async fn sender_name(ctx: &Context, msg: &Message) -> String {
    if msg.get_state().is_outgoing() {
        return "me".into();
    }
    match Contact::get_by_id(ctx, msg.get_from_id()).await {
        Ok(c) => sanitize_line(c.get_display_name()),
        Err(_) => "?".into(),
    }
}

pub async fn msg_row(ctx: &Context, msg: &Message) -> MsgRow {
    let vt = msg.get_viewtype();
    let is_image = matches!(vt, Viewtype::Image | Viewtype::Gif | Viewtype::Sticker);
    MsgRow {
        id: msg.get_id().to_u32(),
        chat_id: msg.get_chat_id().to_u32(),
        from: sender_name(ctx, msg).await,
        outgoing: msg.get_state().is_outgoing(),
        timestamp: msg.get_timestamp(),
        text: sanitize_terminal_text(&msg.get_text(), true),
        attachment: attachment_placeholder(msg, ctx),
        image_path: if is_image { msg.get_file(ctx) } else { None },
        is_image,
        mention: deltachat::message::get_message_ref(ctx, msg.get_id())
            .await
            .ok()
            .flatten()
            .map(|r| format!("#m{r}")),
    }
}

/// The newest `limit` messages of a chat (or the `limit` messages ending
/// just before `before`, for paging backwards). Only those bodies are loaded.
pub async fn messages(
    ctx: &Context,
    chat: u32,
    limit: usize,
    before: Option<u32>,
) -> Result<Vec<MsgRow>> {
    let cid = ChatId::new(chat);
    if cid.is_special() {
        bail!("{chat} is not a chat id");
    }
    Chat::load_from_db(ctx, cid)
        .await
        .with_context(|| format!("no chat with id {chat}"))?;
    let items = get_chat_msgs(ctx, cid).await?;
    let ids: Vec<MsgId> = items
        .into_iter()
        .filter_map(|it| match it {
            deltachat::chat::ChatItem::Message { msg_id } => Some(msg_id),
            _ => None,
        })
        .collect();
    let end = match before {
        Some(b) => ids
            .iter()
            .position(|m| m.to_u32() == b)
            .unwrap_or(ids.len()),
        None => ids.len(),
    };
    let start = end.saturating_sub(limit);
    let mut rows = Vec::with_capacity(end - start);
    for id in &ids[start..end] {
        if let Some(msg) = Message::load_from_db_optional(ctx, *id).await? {
            rows.push(msg_row(ctx, &msg).await);
        }
    }
    Ok(rows)
}

async fn chat_msg_ids(ctx: &Context, chat: u32) -> Result<Vec<MsgId>> {
    let cid = ChatId::new(chat);
    if cid.is_special() {
        bail!("{chat} is not a chat id");
    }
    Chat::load_from_db(ctx, cid)
        .await
        .with_context(|| format!("no chat with id {chat}"))?;
    Ok(get_chat_msgs(ctx, cid)
        .await?
        .into_iter()
        .filter_map(|it| match it {
            deltachat::chat::ChatItem::Message { msg_id } => Some(msg_id),
            _ => None,
        })
        .collect())
}

async fn rows_for(ctx: &Context, ids: &[MsgId]) -> Result<Vec<MsgRow>> {
    let mut rows = Vec::with_capacity(ids.len());
    for id in ids {
        if let Some(msg) = Message::load_from_db_optional(ctx, *id).await? {
            rows.push(msg_row(ctx, &msg).await);
        }
    }
    Ok(rows)
}

/// The `limit` messages just before `anchor` in chat order (timestamp, id).
/// If `anchor` was deleted meanwhile, the messages before where it was are
/// returned, so paging back never repeats messages already shown.
pub async fn older_messages(
    ctx: &Context,
    chat: u32,
    limit: usize,
    anchor: &MsgRow,
) -> Result<Vec<MsgRow>> {
    let ids = chat_msg_ids(ctx, chat).await?;
    let end = match ids.iter().position(|m| m.to_u32() == anchor.id) {
        Some(i) => i,
        None => {
            // Sorted by (timestamp, id): find the first message after the anchor.
            let key = (anchor.timestamp, anchor.id);
            let (mut lo, mut hi) = (0, ids.len());
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                let ts = Message::load_from_db_optional(ctx, ids[mid])
                    .await?
                    .map(|m| m.get_timestamp())
                    .unwrap_or(i64::MIN);
                if (ts, ids[mid].to_u32()) <= key {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            lo
        }
    };
    let start = end.saturating_sub(limit);
    rows_for(ctx, &ids[start..end]).await
}

pub async fn send_text(ctx: &Context, chat: u32, text: String) -> Result<u32> {
    let cid = ChatId::new(chat);
    Chat::load_from_db(ctx, cid)
        .await
        .with_context(|| format!("no chat with id {chat}"))?;
    let id = send_text_msg(ctx, cid, text).await?;
    Ok(id.to_u32())
}

/// What became of a message handed to [`send_text`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SendOutcome {
    /// The relay accepted it.
    Delivered,
    /// The core gave up on it.
    Failed(String),
    /// Still in the core's queue, which survives a restart.
    Queued,
}

pub async fn send_outcome(ctx: &Context, msg: u32) -> Result<SendOutcome> {
    let msg = Message::load_from_db(ctx, MsgId::new(msg)).await?;
    Ok(match msg.get_state() {
        MessageState::OutDelivered | MessageState::OutMdnRcvd => SendOutcome::Delivered,
        MessageState::OutFailed => {
            SendOutcome::Failed(msg.error().unwrap_or_else(|| "unknown error".into()))
        }
        _ => SendOutcome::Queued,
    })
}

/// Wait until the core has delivered `msg` or given up on it, at most
/// `timeout`. IO must be running. Create `events` before sending.
pub async fn wait_sent(
    ctx: &Context,
    events: &EventEmitter,
    msg: u32,
    timeout: Duration,
) -> Result<SendOutcome> {
    let settled = async {
        while let Some(ev) = events.recv().await {
            if let EventType::MsgDelivered { msg_id, .. } | EventType::MsgFailed { msg_id, .. } =
                ev.typ
            {
                if ev.id == ctx.get_id() && msg_id.to_u32() == msg {
                    break;
                }
            }
        }
    };
    // The database has the answer; the events only say when to look.
    if send_outcome(ctx, msg).await? == SendOutcome::Queued {
        let _ = tokio::time::timeout(timeout, settled).await;
    }
    send_outcome(ctx, msg).await
}

pub async fn invite_qr(ctx: &Context, chat: Option<u32>) -> Result<String> {
    let cid = match chat {
        Some(c) => {
            let cid = ChatId::new(c);
            Chat::load_from_db(ctx, cid)
                .await
                .with_context(|| format!("no chat with id {c}"))?;
            Some(cid)
        }
        None => None,
    };
    get_securejoin_qr(ctx, cid).await
}

/// Is this chat a contact request (auto-preview stays off there)?
pub async fn is_contact_request(ctx: &Context, chat: u32) -> bool {
    Chat::load_from_db(ctx, ChatId::new(chat))
        .await
        .map(|c| c.is_contact_request())
        .unwrap_or(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_layouts() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        assert_eq!(resolve_accounts_root(p), p.join("accounts"));
        std::fs::create_dir_all(p.join("accounts/accounts")).unwrap();
        std::fs::write(p.join("accounts/accounts/accounts.toml"), b"").unwrap();
        assert_eq!(resolve_accounts_root(p), p.join("accounts/accounts"));
        std::fs::write(p.join("accounts/accounts.toml"), b"").unwrap();
        assert_eq!(resolve_accounts_root(p), p.join("accounts"));
        assert_eq!(
            resolve_accounts_root(&p.join("accounts")),
            p.join("accounts")
        );
    }

    #[test]
    fn sizes() {
        assert_eq!(human_size(512), "512 B");
        assert_eq!(human_size(120 * 1024), "120 KB");
    }
}

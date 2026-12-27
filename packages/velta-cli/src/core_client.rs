//! In-process adapter over the vendored Delta Chat core (`deltachat::accounts::Accounts`).

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{anyhow, bail, Context as _, Result};
use deltachat::accounts::Accounts;
use deltachat::blob::open_blob;
use deltachat::chat::{
    add_contact_to_chat, create_group, get_chat_contacts, get_chat_msgs, send_msg, Chat, ChatId,
    ChatVisibility,
};
use deltachat::chatlist::Chatlist;
use deltachat::config::Config;
use deltachat::constants::DC_GCL_NO_SPECIALS;
use deltachat::contact::{Contact, ContactId};
use deltachat::context::Context;
use deltachat::message::{Message, MessageState, MsgId, Viewtype};
use deltachat::securejoin::{get_securejoin_qr, join_securejoin};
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

fn platform_data_dir(app_name: &str) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join("Library/Application Support").join(app_name))
            .unwrap_or_else(|| PathBuf::from(app_name))
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA")
            .map(|d| PathBuf::from(d).join(app_name))
            .unwrap_or_else(|| PathBuf::from(app_name))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let home = std::env::var_os("HOME").map(PathBuf::from);
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| home.map(|h| h.join(".local/share")))
            .unwrap_or_else(|| PathBuf::from("."))
            .join(app_name)
    }
}

/// Default Velta CLI data dir: its own sibling directory, never Tauri's profile.
pub fn cli_default_data_dir() -> PathBuf {
    platform_data_dir("org.velta.cli")
}

/// Tauri desktop data dir (`AppLocalData` of `org.velta`), opened only on request.
pub fn desktop_data_dir() -> PathBuf {
    platform_data_dir("org.velta")
}

pub struct Client {
    pub accounts: Accounts,
    root: PathBuf,
}

/// Where the database key came from / how to get it.
pub struct UnlockOptions {
    pub db_key_stdin: bool,
    /// `--db-key-file <PATH>`: read the key from this file.
    pub db_key_file: Option<PathBuf>,
    /// Allow the masked prompt when no key is found elsewhere.
    pub interactive: bool,
    /// Target is the desktop app's profile (`--desktop-profile`): use only the
    /// desktop keyring entries, never write the CLI's keyring entry or the
    /// CLI's per-user key file.
    pub desktop_profile: bool,
}

/// The per-user key file, only for CLI profiles.
fn default_keyfile(opts: &UnlockOptions) -> Option<PathBuf> {
    if opts.desktop_profile {
        None
    } else {
        security::default_keyfile_path()
    }
}

fn keyring_read_services(desktop_profile: bool) -> Vec<&'static str> {
    if desktop_profile {
        security::DESKTOP_KEYRING_SERVICES.to_vec()
    } else {
        std::iter::once(security::CLI_KEYRING_SERVICE)
            .chain(security::DESKTOP_KEYRING_SERVICES)
            .collect()
    }
}

/// Fresh profile creation checks only its own namespace before minting a key.
fn keyring_create_services(desktop_profile: bool) -> Vec<&'static str> {
    if desktop_profile {
        security::DESKTOP_KEYRING_SERVICES.to_vec()
    } else {
        vec![security::CLI_KEYRING_SERVICE]
    }
}

fn keyring_store_service(desktop_profile: bool) -> &'static str {
    if desktop_profile {
        security::DESKTOP_KEYRING_SERVICES[0]
    } else {
        security::CLI_KEYRING_SERVICE
    }
}

/// The first keyring candidate that actually opens the profile's databases —
/// not the first parseable entry. A stale or foreign entry (the CLI's own,
/// after bare `velta create` populated it) must not mask a desktop entry
/// that opens the profile (#961). `lookup` is injected so tests can stand
/// in for the OS keyring.
fn keyring_key_that_opens(
    root: &Path,
    services: &[&str],
    lookup: &dyn Fn(&str) -> Option<security::DbKey>,
) -> Option<security::DbKey> {
    services
        .iter()
        .find_map(|&service| lookup(service).filter(|key| security::key_opens_all(root, key)))
}

/// The key in the per-user key file `path`, if the file exists, passes the
/// private-file checks and opens every encrypted database under `root`.
/// A key file that belongs to another profile is simply not used; an
/// unusable one (loose permissions, symlink, not a key) is reported on stderr.
fn default_keyfile_key_that_opens(root: &Path, path: &Path) -> Option<DbKey> {
    if !security::keyfile_exists(path) {
        return None;
    }
    match security::key_from_file(path, security::KeyFileCheck::Private) {
        Ok(key) => security::key_opens_all(root, &key).then_some(key),
        Err(e) => {
            eprintln!("velta: {e:#}");
            None
        }
    }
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
    // An explicit key file must open the profile; never fall back silently.
    if let Some(path) = &opts.db_key_file {
        let key = security::key_from_file(path, security::KeyFileCheck::Explicit)?;
        if !security::key_opens_all(root, &key) {
            bail!(
                "the database key from {} does not open this profile",
                sanitize_line(&path.display().to_string())
            );
        }
        return Ok(Some(key));
    }
    if !security::has_encrypted_db(root) {
        return Ok(None);
    }
    if let Some(key) = keyring_key_that_opens(
        root,
        &keyring_read_services(opts.desktop_profile),
        &|service| security::key_from_keyring(&[service]),
    ) {
        return Ok(Some(key));
    }
    // The per-user key file is shared by the user's CLI profiles: if it does
    // not open this one (another profile with another key), keep looking.
    if let Some(path) = default_keyfile(opts) {
        if let Some(key) = default_keyfile_key_that_opens(root, &path) {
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
        "This profile's databases are encrypted and no key was found in the OS keyring\n\
         or the per-user key file.\n\
         Pass a key file with --db-key-file <path>, pipe the key with --db-key-stdin,\n\
         or run interactively to be prompted."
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

/// Where a new profile's database key comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NewKeyPlan {
    /// `--db-key-stdin`.
    Stdin,
    /// `--db-key-file <PATH>`.
    KeyFile,
    /// The OS keyring already holds Velta's key: reuse it, never replace it.
    KeyringExisting,
    /// The OS keyring works but is empty: generate a key and store it there.
    KeyringCreate,
    /// No OS keyring, but the per-user key file exists: reuse its key.
    DefaultKeyFile,
    /// No keyring: ask on the terminal (a typed key, or Enter to generate one
    /// that is shown once).
    Prompt,
    /// No keyring, and prompting is off or impossible.
    Impossible,
}

/// `default_keyfile`: the per-user key file exists and may be used (never for
/// `--desktop-profile`).
pub fn plan_new_key(
    db_key_stdin: bool,
    db_key_file: bool,
    keyring_has_key: Option<bool>,
    default_keyfile: bool,
    can_prompt: bool,
) -> NewKeyPlan {
    if db_key_stdin {
        NewKeyPlan::Stdin
    } else if db_key_file {
        NewKeyPlan::KeyFile
    } else {
        match keyring_has_key {
            Some(true) => NewKeyPlan::KeyringExisting,
            Some(false) => NewKeyPlan::KeyringCreate,
            None if default_keyfile => NewKeyPlan::DefaultKeyFile,
            None if can_prompt => NewKeyPlan::Prompt,
            None => NewKeyPlan::Impossible,
        }
    }
}

fn no_keyring_error() -> anyhow::Error {
    anyhow!(
        "Creating an encrypted profile needs a database key, and no OS keyring is available.\n\
         Run interactively to enter or generate a key, pass a key file with --db-key-file <path>,\n\
         or pipe one with --db-key-stdin \
         (64 hex characters, for example from `head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'`).\n\
         Keep that key: it is needed every time this profile is opened."
    )
}

/// Key for a profile that has no account database yet (brand-new data dir,
/// or an accounts root without accounts). The new account is then encrypted
/// at creation by the core, like in the desktop app.
fn new_profile_key(opts: &UnlockOptions) -> Result<DbKey> {
    if opts.db_key_stdin {
        return security::key_from_stdin();
    }
    if let Some(path) = &opts.db_key_file {
        return security::key_from_file(path, security::KeyFileCheck::Explicit);
    }
    let lookup = security::keyring_lookup(&keyring_create_services(opts.desktop_profile));
    let has = match &lookup {
        security::KeyringLookup::Found(_) => Some(true),
        security::KeyringLookup::Empty => Some(false),
        security::KeyringLookup::Unavailable => None,
    };
    let can_prompt = opts.interactive
        && (std::io::IsTerminal::is_terminal(&std::io::stdin())
            || std::fs::File::open("/dev/tty").is_ok());
    let keyfile = default_keyfile(opts);
    let keyfile_exists = keyfile.as_deref().is_some_and(security::keyfile_exists);
    match plan_new_key(false, false, has, keyfile_exists, can_prompt) {
        NewKeyPlan::Stdin | NewKeyPlan::KeyFile => unreachable!(),
        NewKeyPlan::DefaultKeyFile => {
            let path = keyfile.as_deref().expect("checked above");
            match security::key_from_file(path, security::KeyFileCheck::Private) {
                Ok(key) => {
                    eprintln!(
                        "velta: using database key from {}.",
                        sanitize_line(&path.display().to_string())
                    );
                    Ok(key)
                }
                // Unusable (permissions, symlink, not a key): say why, then
                // fall back to the terminal if we can.
                Err(e) => {
                    eprintln!("velta: {e:#}");
                    if can_prompt {
                        prompt_new_key(keyfile.as_deref())
                    } else {
                        Err(e.context(format!("{:#}", no_keyring_error())))
                    }
                }
            }
        }
        NewKeyPlan::KeyringExisting => match lookup {
            security::KeyringLookup::Found(k) => Ok(k),
            _ => unreachable!(),
        },
        NewKeyPlan::KeyringCreate => {
            let key = security::generate_key()?;
            if security::keyring_store(keyring_store_service(opts.desktop_profile), &key) {
                eprintln!("velta: generated a database key and saved it in the OS keyring.");
                return Ok(key);
            }
            // Keyring refused the write: fall back to the terminal if we can.
            if can_prompt {
                prompt_new_key(keyfile.as_deref())
            } else {
                Err(no_keyring_error())
            }
        }
        NewKeyPlan::Prompt => prompt_new_key(keyfile.as_deref()),
        NewKeyPlan::Impossible => Err(no_keyring_error()),
    }
}

/// Show a generated key once and wait, so it can be saved before the TUI's
/// alternate screen hides it.
fn show_generated_key(key: &DbKey) -> Result<()> {
    // Shown once, on stderr, never written to logs.
    eprintln!(
        "\nGenerated database key (shown only now, save it somewhere safe):\n{}\n\
         Velta asks for this key whenever it opens this profile and no OS keyring has it.\n",
        key.hex()
    );
    // The answer is discarded.
    let _ = security::read_masked_line("Press Enter once you have saved the key: ")?;
    Ok(())
}

/// Offer to keep `key` in the per-user key file. Returns true when saved.
/// `keyfile` is `None` when the file must not be used (`--desktop-profile`).
fn offer_save_to_keyfile(keyfile: Option<&Path>, key: &DbKey) -> Result<bool> {
    let Some(path) = keyfile else {
        return Ok(false);
    };
    let shown = sanitize_line(&path.display().to_string());
    let Some(answer) = security::read_plain_line(&format!(
        "Save this key to {shown} (mode 0600, unencrypted on disk)? [Y/n]: "
    ))?
    else {
        return Ok(false);
    };
    if !matches!(
        answer.trim().to_ascii_lowercase().as_str(),
        "" | "y" | "yes"
    ) {
        return Ok(false);
    }
    match security::save_key_to_file(path, key) {
        Ok(()) => {
            eprintln!("Saved to {shown} (mode 0600).");
            Ok(true)
        }
        Err(e) => {
            eprintln!("velta: could not save the database key: {e:#}");
            Ok(false)
        }
    }
}

fn prompt_new_key(keyfile: Option<&Path>) -> Result<DbKey> {
    let Some(answer) = security::read_masked_line(
        "New profile database key (64 hex chars, input hidden; press Enter to generate one): ",
    )?
    else {
        return Err(no_keyring_error());
    };
    if answer.trim().is_empty() {
        let key = security::generate_key()?;
        if !offer_save_to_keyfile(keyfile, &key)? {
            show_generated_key(&key)?;
        }
        return Ok(key);
    }
    let key = security::DbKey::parse(&answer)
        .ok_or_else(|| anyhow!("that is not a 256-bit hex database key; nothing was created"))?;
    offer_save_to_keyfile(keyfile, &key)?;
    Ok(key)
}

/// A missing profile can be created only by `create` and `tui`, and only
/// where the core itself would create one: the root is missing or empty.
fn creatable_root(root: &Path) -> Result<()> {
    match std::fs::read_dir(root) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).with_context(|| format!("reading {}", root.display())),
        Ok(mut rd) => {
            if rd.next().is_none() {
                Ok(())
            } else {
                bail!(
                    "{} exists but has no accounts.toml; refusing to create a profile there.",
                    sanitize_line(&root.display().to_string())
                )
            }
        }
    }
}

/// Resolve the key before the async runtime starts.
///
/// `allow_create`: `create`, `receive` and `tui` may set up a brand-new profile.
/// Returns the key, if any.
pub fn prepare_key(
    data_dir: &Path,
    opts: &UnlockOptions,
    allow_create: bool,
) -> Result<Option<DbKey>> {
    let root = resolve_accounts_root(data_dir);
    let exists = root.join("accounts.toml").is_file();
    if !exists {
        if !allow_create {
            bail!(
                "No Velta profile found at {} (no accounts.toml). Pass --data-dir <path> or \
                 --desktop-profile to open an existing profile, or create one with `velta create --auto`.",
                sanitize_line(&root.display().to_string())
            );
        }
        creatable_root(&root)?;
        let key = new_profile_key(opts)?;
        install_core_key(Some(&key));
        return Ok(Some(key));
    }
    security::ensure_profile_free(&root)?;
    security::ensure_upgrade_finished(&root)?;
    // An existing profile without any account database gets its first
    // account encrypted too, when this command may create accounts.
    if allow_create && !security::has_account_db(&root) {
        let key = new_profile_key(opts)?;
        install_core_key(Some(&key));
        return Ok(Some(key));
    }
    let key = obtain_key(&root, opts)?;
    install_core_key(key.as_ref());
    Ok(key)
}

/// Mark a freshly created accounts root as Velta-encrypted storage, as the
/// desktop app does. Only when the marker is absent.
pub fn mark_encrypted_storage(root: &Path) {
    if velta_dbkey::read_storage_mode(root).is_none() {
        let _ = velta_dbkey::write_storage_mode(root, velta_dbkey::StorageMode::VeltaEncrypted);
    }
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
            let addr = sanitize_line(&self_addr(&ctx).await);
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
    pub can_send: bool,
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
        let can_send = chat.can_send(ctx).await.unwrap_or(false);
        rows.push(ChatRow {
            id: id.to_u32(),
            name: sanitize_line(chat.get_name()),
            preview: sanitize_line(&preview.replace('\n', " ")),
            contact_request: chat.is_contact_request(),
            can_send,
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
    /// `#V<8hex>` message mention (#924), when the message has an RFC 724 Message-ID.
    pub mention: Option<String>,
    /// Quoted/replied-to text (`Param::Quote`), when this is a reply.
    pub quote: Option<String>,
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
            .map(|r| format!("#V{r}")),
        quote: msg.quoted_text().map(|t| sanitize_terminal_text(&t, true)),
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
    send_reply(ctx, chat, text, None).await
}

/// Send text with an optional reply target message id from the same chat.
pub async fn send_reply(
    ctx: &Context,
    chat: u32,
    text: String,
    reply_to: Option<u32>,
) -> Result<u32> {
    let cid = ChatId::new(chat);
    Chat::load_from_db(ctx, cid)
        .await
        .with_context(|| format!("no chat with id {chat}"))?;
    let mut m = Message::new_text(text);
    if let Some(rid) = reply_to {
        let target = Message::load_from_db_optional(ctx, MsgId::new(rid))
            .await?
            .context("the message to reply to no longer exists")?;
        if target.get_chat_id() != cid {
            bail!("cannot reply to a message from another chat");
        }
        m.set_quote(ctx, Some(&target)).await?;
    }
    let id = send_msg(ctx, cid, &mut m).await?;
    Ok(id.to_u32())
}

/// Image extensions sent as `Viewtype::Image`; anything else goes as a file.
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];

pub fn attachment_viewtype(path: &Path) -> Viewtype {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if IMAGE_EXTENSIONS.contains(&ext.as_str()) {
        Viewtype::Image
    } else {
        Viewtype::File
    }
}

/// Expand a leading `~/` to the home directory (the TUI composer has no shell).
pub fn expand_tilde(path: &str) -> PathBuf {
    let home = || std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    match (path.strip_prefix("~/"), path == "~") {
        (Some(rest), _) => {
            home().map_or_else(|| PathBuf::from(path), |h| PathBuf::from(h).join(rest))
        }
        (None, true) => home().map_or_else(|| PathBuf::from(path), PathBuf::from),
        (None, false) => PathBuf::from(path),
    }
}

/// Send a file or image from `path`, with an optional caption and reply target.
pub async fn send_file(
    ctx: &Context,
    chat: u32,
    path: &Path,
    caption: Option<String>,
    reply_to: Option<u32>,
) -> Result<u32> {
    let path = expand_tilde(&path.to_string_lossy());
    let shown = sanitize_line(&path.display().to_string());
    let meta =
        std::fs::metadata(&path).with_context(|| format!("cannot read attachment {shown}"))?;
    if !meta.is_file() {
        bail!("attachment is not a file: {shown}");
    }
    std::fs::File::open(&path).with_context(|| format!("cannot read attachment {shown}"))?;

    let cid = ChatId::new(chat);
    Chat::load_from_db(ctx, cid)
        .await
        .with_context(|| format!("no chat with id {chat}"))?;
    let mut m = Message::new(attachment_viewtype(&path));
    m.set_file_and_deduplicate(ctx, &path, None)
        .with_context(|| format!("cannot attach {shown}"))?;
    if let Some(text) = caption.filter(|t| !t.trim().is_empty()) {
        m.set_text(text);
    }
    if let Some(rid) = reply_to {
        let target = Message::load_from_db_optional(ctx, MsgId::new(rid))
            .await?
            .context("the message to reply to no longer exists")?;
        if target.get_chat_id() != cid {
            bail!("cannot reply to a message from another chat");
        }
        m.set_quote(ctx, Some(&target)).await?;
    }
    let id = send_msg(ctx, cid, &mut m).await?;
    Ok(id.to_u32())
}

/// Group members for `@` mention suggestions (self excluded; code = first
/// 4 hex chars of fingerprint when a public key exists, else empty).
pub async fn chat_mention_members(
    ctx: &Context,
    chat: u32,
) -> Result<Vec<crate::mentions::Member>> {
    let cid = ChatId::new(chat);
    let chat_obj = Chat::load_from_db(ctx, cid).await?;
    if chat_obj.get_type() != deltachat::constants::Chattype::Group {
        return Ok(Vec::new());
    }
    let ids = get_chat_contacts(ctx, cid).await?;
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        if id == ContactId::SELF {
            continue;
        }
        let c = Contact::get_by_id(ctx, id).await?;
        let has_key = c.public_key(ctx).await.ok().flatten().is_some();
        let code = if has_key {
            c.fingerprint()
                .map(|f| {
                    let h = f.hex();
                    if h.len() >= 40 {
                        h[..4].to_string()
                    } else {
                        String::new()
                    }
                })
                .unwrap_or_default()
        } else {
            String::new()
        };
        out.push(crate::mentions::Member {
            id: id.to_u32(),
            name: sanitize_line(c.get_display_name()),
            code,
        });
    }
    Ok(out)
}

/// Start (or open) a 1:1 chat with an address (`/new`).
pub async fn start_chat_by_addr(ctx: &Context, addr: &str, name: &str) -> Result<u32> {
    let contact_id = Contact::create(ctx, name.trim(), addr.trim()).await?;
    let chat_id = ChatId::create_for_contact(ctx, contact_id).await?;
    Ok(chat_id.to_u32())
}

/// Move an archived chat back to the chat list. Pinned and normal chats keep
/// their place.
pub async fn unarchive_chat(ctx: &Context, chat: u32) -> Result<()> {
    let cid = ChatId::new(chat);
    if Chat::load_from_db(ctx, cid).await?.get_visibility() == ChatVisibility::Archived {
        cid.set_visibility(ctx, ChatVisibility::Normal).await?;
    }
    Ok(())
}

/// Create a group chat (`/group`).
pub async fn new_group(ctx: &Context, name: &str) -> Result<u32> {
    let clean = sanitize_line(name);
    let clean = clean.trim();
    if clean.is_empty() {
        bail!("group name is empty");
    }
    Ok(create_group(ctx, clean).await?.to_u32())
}

/// Add a member by address to a group (`/add`; core checks group and key-contact).
pub async fn add_member_to_chat(ctx: &Context, chat: u32, addr: &str) -> Result<()> {
    let addr = addr.trim();
    // Reuse an existing (e.g. securejoin) contact so its key/contact flag is kept;
    // `Contact::create` can mint a bare address-contact without a fingerprint.
    let contact_id =
        match Contact::lookup_id_by_addr(ctx, addr, deltachat::contact::Origin::IncomingReplyTo)
            .await?
        {
            Some(id) => id,
            None => Contact::create(ctx, "", addr).await?,
        };
    add_contact_to_chat(ctx, ChatId::new(chat), contact_id).await?;
    Ok(())
}

const CORE_INVITE_PREFIX: &str = "https://i.delta.chat/#";
const CORE_INVITE_NOSLASH_PREFIX: &str = "https://i.delta.chat#";

/// Invite QR links share as Velta's `/join/` landing URL; the query holds the
/// byte-identical fragment payload (same rule as app/js/invite-domains.js).
fn velta_share_link(qr: &str) -> String {
    if let Some(rest) = qr
        .strip_prefix(CORE_INVITE_PREFIX)
        .or_else(|| qr.strip_prefix(CORE_INVITE_NOSLASH_PREFIX))
    {
        format!("https://velta.cc/join/?{rest}")
    } else {
        qr.to_string()
    }
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let head = s.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &s[prefix.len()..])
}

fn percent_decode(input: &str) -> String {
    fn hex(b: u8) -> Option<u8> {
        Some(match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            b'A'..=b'F' => b - b'A' + 10,
            _ => return None,
        })
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn extract_openpgp_invite(raw: &str) -> Option<String> {
    let mut s = raw.trim().trim_start_matches(['?', '#']);
    if s.starts_with("https://") || s.starts_with("http://") {
        let cut = s.find(['#', '?'])?;
        s = &s[cut + 1..];
    }
    if let Some(rest) = strip_prefix_ci(s, "openpgp4fpr:") {
        s = rest;
    }
    let unescaped = s.replace("%23", "#");
    let s = unescaped.trim_start_matches(['?', '#']);
    let (fp, params) = match s.split_once(['#', '&']) {
        Some((f, p)) => (f, p),
        None => (s, ""),
    };
    if fp.len() != 40 || !fp.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if params.is_empty() {
        Some(format!("OPENPGP4FPR:{fp}"))
    } else {
        Some(format!("OPENPGP4FPR:{fp}#{params}"))
    }
}

/// Core's `qr.rs` only parses `i.delta.chat` and `OPENPGP4FPR:` strings, so
/// convert `velta.cc/join/?…` links (also `?invite=`) before joining.
fn normalize_invite_code(code: &str) -> String {
    let s = code.trim();
    let Some(rest) = strip_prefix_ci(s, "https://velta.cc/join/")
        .or_else(|| strip_prefix_ci(s, "http://velta.cc/join/"))
    else {
        return s.to_string();
    };
    let rest = rest.trim_start_matches(['?', '#']);
    if let Some(value) = rest.strip_prefix("invite=") {
        return extract_openpgp_invite(&percent_decode(value)).unwrap_or_else(|| s.to_string());
    }
    extract_openpgp_invite(rest).unwrap_or_else(|| s.to_string())
}

/// Join via invite link or QR string (`/join`).
pub async fn join_invite_link(ctx: &Context, code: &str) -> Result<u32> {
    Ok(join_securejoin(ctx, &normalize_invite_code(code))
        .await?
        .to_u32())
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
    Ok(velta_share_link(&get_securejoin_qr(ctx, cid).await?))
}

/// Is this chat a contact request (auto-preview stays off there)?
pub async fn is_contact_request(ctx: &Context, chat: u32) -> bool {
    Chat::load_from_db(ctx, ChatId::new(chat))
        .await
        .map(|c| c.is_contact_request())
        .unwrap_or(true)
}

/// The account's address: the first transport's address. The legacy
/// `addr` config is no longer written by the core for new accounts.
pub(crate) async fn self_addr(ctx: &Context) -> String {
    ctx.get_primary_self_addr().await.unwrap_or_default()
}

/// A newly created, configured account.
#[derive(Debug, Clone)]
pub struct CreatedAccount {
    pub id: u32,
    pub addr: String,
    pub name: String,
    pub relay: String,
}

/// Progress and cancellation for account creation.
pub struct CreateControl {
    /// Receives short progress lines (already safe to show).
    pub progress: Option<tokio::sync::mpsc::UnboundedSender<String>>,
    /// Set to true to cancel; creation then rolls the new account back.
    pub cancel: Option<tokio::sync::watch::Receiver<bool>>,
}

impl CreateControl {
    pub fn none() -> Self {
        Self {
            progress: None,
            cancel: None,
        }
    }

    fn report(&self, msg: impl Into<String>) {
        if let Some(tx) = &self.progress {
            let _ = tx.send(msg.into());
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.as_ref().is_some_and(|c| *c.borrow())
    }
}

/// Longest display name accepted.
const MAX_NAME: usize = 200;

pub fn clean_display_name(name: Option<&str>) -> Result<Option<String>> {
    let Some(n) = name else { return Ok(None) };
    let n = sanitize_line(n).trim().to_string();
    if n.is_empty() {
        return Ok(None);
    }
    if n.chars().count() > MAX_NAME {
        bail!("the display name is longer than {MAX_NAME} characters");
    }
    Ok(Some(n))
}

async fn relay_of(ctx: &Context) -> String {
    if let Ok(transports) = ctx.list_transports().await {
        if let Some(t) = transports.first() {
            if let Some((_, host)) = t.addr.rsplit_once('@') {
                return sanitize_line(host);
            }
        }
    }
    String::new()
}

/// Create and configure a new account. On any failure or cancellation the
/// newly added account is removed again, so no unconfigured account is left.
pub async fn create_account(
    client: &mut Client,
    relay: &crate::relay::RelayChoice,
    display_name: Option<&str>,
    control: &CreateControl,
) -> Result<CreatedAccount> {
    let display_name = clean_display_name(display_name)?;
    let id = client
        .accounts
        .add_account()
        .await
        .context("adding an account")?;
    let result = configure_new(client, id, relay, display_name.as_deref(), control).await;
    match result {
        Ok(created) => {
            let _ = client.accounts.select_account(id).await;
            Ok(created)
        }
        Err(e) => {
            if let Some(ctx) = client.accounts.get_account(id) {
                ctx.stop_io().await;
            }
            match client.accounts.remove_account(id).await {
                Ok(()) => Err(e),
                Err(r) => Err(e.context(format!(
                    "also failed to remove the unfinished account {id}: {r:#}"
                ))),
            }
        }
    }
}

async fn configure_new(
    client: &Client,
    id: u32,
    relay: &crate::relay::RelayChoice,
    display_name: Option<&str>,
    control: &CreateControl,
) -> Result<CreatedAccount> {
    let ctx = client
        .accounts
        .get_account(id)
        .ok_or_else(|| anyhow!("the new account {id} disappeared"))?;
    if let Some(name) = display_name {
        ctx.set_config(Config::Displayname, Some(name))
            .await
            .context("setting the display name")?;
    }
    if control.cancelled() {
        bail!("account creation cancelled");
    }
    control.report(match relay {
        crate::relay::RelayChoice::Auto => "Looking for the fastest relay…".to_string(),
        crate::relay::RelayChoice::Link(l) => {
            format!("Creating the account on {}…", crate::relay::relay_label(l))
        }
    });

    // Forward ConfigureProgress of this account as progress lines.
    let emitter = ctx.get_event_emitter();
    let progress_tx = control.progress.clone();
    let progress_task = tokio::spawn(async move {
        let Some(tx) = progress_tx else { return };
        while let Some(ev) = emitter.recv().await {
            if ev.id != id {
                continue;
            }
            if let EventType::ConfigureProgress { progress, comment } = ev.typ {
                let line = match comment {
                    Some(c) if !c.trim().is_empty() => sanitize_line(&c),
                    _ if progress == 0 => "configuration failed".to_string(),
                    _ => format!("Configuring… {}%", progress / 10),
                };
                let _ = tx.send(line);
            }
        }
    });

    let configure = async {
        match relay {
            crate::relay::RelayChoice::Auto => ctx.init_transports(None).await,
            crate::relay::RelayChoice::Link(link) => ctx.add_transport_from_qr(link).await,
        }
    };
    let mut configure = std::pin::pin!(configure);
    // Cancellation is polled, not only awaited: a cancel that lands before
    // the core registers its ongoing process would otherwise be missed.
    let outcome: Result<()> = loop {
        tokio::select! {
            r = &mut configure => break r,
            _ = tokio::time::sleep(Duration::from_millis(200)), if control.cancel.is_some() => {
                if control.cancelled() {
                    ctx.stop_ongoing().await;
                }
            }
        }
    };
    progress_task.abort();

    if control.cancelled() {
        bail!("account creation cancelled");
    }
    outcome.context("configuring the new account")?;
    if !ctx.is_configured().await? {
        bail!("the new account was not configured");
    }
    control.report("Configured.");
    Ok(CreatedAccount {
        id,
        addr: sanitize_line(&self_addr(&ctx).await),
        name: sanitize_line(
            &ctx.get_config(Config::Displayname)
                .await?
                .unwrap_or_default(),
        ),
        relay: relay_of(&ctx).await,
    })
}

/// Ids of accounts that have at least one transport.
pub async fn configured_account_ids(client: &Client) -> Vec<u32> {
    let mut out = Vec::new();
    for id in client.accounts.get_all() {
        if let Some(ctx) = client.accounts.get_account(id) {
            if ctx.is_configured().await.unwrap_or(false) {
                out.push(id);
            }
        }
    }
    out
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
    fn cli_and_desktop_data_dirs_are_separate_siblings() {
        let cli = cli_default_data_dir();
        let desktop = desktop_data_dir();
        assert_ne!(cli, desktop);
        assert_eq!(cli.file_name().unwrap(), "org.velta.cli");
        assert_eq!(desktop.file_name().unwrap(), "org.velta");
        assert_eq!(cli.parent(), desktop.parent());
    }

    #[test]
    fn keyring_lookup_falls_through_to_a_key_that_opens() {
        // Issue #961: the CLI's own keyring entry exists (bare `velta create`
        // populated it) but does not open this `--data-dir` profile; the
        // desktop entry after it does. First-parseable-wins used to stop at
        // the CLI entry and head for the prompt.
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"acc1\"\n",
        )
        .unwrap();
        std::fs::create_dir(root.join("acc1")).unwrap();
        let db = root.join("acc1/dc.db");
        // A real plaintext db with the tables convert() row-counts; convert
        // then encrypts it with `right` so only that key opens the profile.
        let plain = rusqlite::Connection::open(&db).unwrap();
        for table in ["msgs", "chats", "contacts", "config", "keypairs"] {
            plain
                .execute(
                    &format!("CREATE TABLE {table} (id INTEGER PRIMARY KEY)"),
                    [],
                )
                .unwrap();
        }
        drop(plain);
        let wrong_hex = "ab".repeat(32);
        let right_hex = "cd".repeat(32);
        let wrong = security::DbKey::parse(&wrong_hex).unwrap();
        let right = security::DbKey::parse(&right_hex).unwrap();
        velta_dbkey::convert(&db, None, right.hex(), "plain.bak", "migrating", &|_| {}).unwrap();
        assert!(!security::key_opens_all(root, &wrong));

        let services = keyring_read_services(false);
        let lookup = |service: &str| {
            if service == security::CLI_KEYRING_SERVICE {
                security::DbKey::parse(&wrong_hex)
            } else if service == security::DESKTOP_KEYRING_SERVICES[0] {
                security::DbKey::parse(&right_hex)
            } else {
                None
            }
        };
        let found = keyring_key_that_opens(root, &services, &lookup).unwrap();
        assert_eq!(found.hex(), right.hex());

        // And the old behavior's failure mode: if no candidate opens, we get
        // None (the caller prompts), never a key that does not open.
        assert!(
            keyring_key_that_opens(root, &services, &|service| if service
                == security::CLI_KEYRING_SERVICE
            {
                security::DbKey::parse(&wrong_hex)
            } else {
                None
            })
            .is_none()
        );
    }

    #[test]
    fn keyring_services_separate_cli_from_desktop() {
        assert_eq!(
            keyring_create_services(false),
            vec![security::CLI_KEYRING_SERVICE]
        );
        assert_eq!(keyring_store_service(false), security::CLI_KEYRING_SERVICE);
        assert_eq!(
            keyring_read_services(false),
            vec![
                security::CLI_KEYRING_SERVICE,
                security::DESKTOP_KEYRING_SERVICES[0],
                security::DESKTOP_KEYRING_SERVICES[1],
            ]
        );
        assert_eq!(
            keyring_read_services(true),
            security::DESKTOP_KEYRING_SERVICES.to_vec()
        );
        assert_eq!(
            keyring_create_services(true),
            security::DESKTOP_KEYRING_SERVICES.to_vec()
        );
        assert_eq!(
            keyring_store_service(true),
            security::DESKTOP_KEYRING_SERVICES[0]
        );
    }

    #[test]
    fn missing_profile_error_points_to_flags() {
        let d = tempfile::tempdir().unwrap();
        let err = prepare_key(
            &d.path().join("absent"),
            &UnlockOptions {
                db_key_stdin: false,
                db_key_file: None,
                interactive: false,
                desktop_profile: false,
            },
            false,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("--data-dir <path>"), "{err}");
        assert!(err.contains("--desktop-profile"), "{err}");
        assert!(err.contains("velta create --auto"), "{err}");
    }

    #[test]
    fn new_profile_key_plan() {
        use NewKeyPlan::*;
        assert_eq!(plan_new_key(true, false, None, false, false), Stdin);
        assert_eq!(plan_new_key(true, false, Some(true), true, true), Stdin);
        assert_eq!(
            plan_new_key(false, false, Some(true), false, false),
            KeyringExisting
        );
        assert_eq!(
            plan_new_key(false, false, Some(false), false, false),
            KeyringCreate
        );
        assert_eq!(plan_new_key(false, false, None, false, true), Prompt);
        assert_eq!(plan_new_key(false, false, None, false, false), Impossible);
    }

    #[test]
    fn new_profile_key_plan_with_key_files() {
        use NewKeyPlan::*;
        // An explicit key file wins over the keyring and the default key file.
        assert_eq!(plan_new_key(false, true, Some(true), true, true), KeyFile);
        assert_eq!(plan_new_key(false, true, None, false, false), KeyFile);
        // stdin still wins if both were somehow set.
        assert_eq!(plan_new_key(true, true, None, false, false), Stdin);
        // No keyring, existing per-user key file: reuse it, prompting or not.
        assert_eq!(plan_new_key(false, false, None, true, true), DefaultKeyFile);
        assert_eq!(
            plan_new_key(false, false, None, true, false),
            DefaultKeyFile
        );
        // A working keyring comes before the per-user key file.
        assert_eq!(
            plan_new_key(false, false, Some(true), true, false),
            KeyringExisting
        );
        assert_eq!(
            plan_new_key(false, false, Some(false), true, false),
            KeyringCreate
        );
    }

    fn encrypted_profile(root: &Path, key: &security::DbKey) {
        std::fs::write(
            root.join("accounts.toml"),
            "[[accounts]]\nid = 1\ndir = \"acc1\"\n",
        )
        .unwrap();
        std::fs::create_dir(root.join("acc1")).unwrap();
        let db = root.join("acc1/dc.db");
        let plain = rusqlite::Connection::open(&db).unwrap();
        for table in ["msgs", "chats", "contacts", "config", "keypairs"] {
            plain
                .execute(
                    &format!("CREATE TABLE {table} (id INTEGER PRIMARY KEY)"),
                    [],
                )
                .unwrap();
        }
        drop(plain);
        velta_dbkey::convert(&db, None, key.hex(), "plain.bak", "migrating", &|_| {}).unwrap();
    }

    #[test]
    fn default_keyfile_for_another_profile_falls_through() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("profile");
        std::fs::create_dir(&root).unwrap();
        let right = security::DbKey::parse(&"cd".repeat(32)).unwrap();
        let other = security::DbKey::parse(&"ab".repeat(32)).unwrap();
        encrypted_profile(&root, &right);

        let keyfile = dir.path().join("config/velta/db.key");
        security::save_key_to_file(&keyfile, &other).unwrap();
        // Belongs to another profile: not used, and not an error by itself.
        assert!(default_keyfile_key_that_opens(&root, &keyfile).is_none());

        security::save_key_to_file(&dir.path().join("right.key"), &right).unwrap();
        std::fs::rename(dir.path().join("right.key"), &keyfile).unwrap();
        let got = default_keyfile_key_that_opens(&root, &keyfile).unwrap();
        assert_eq!(got.hex(), right.hex());

        // Missing file: nothing.
        std::fs::remove_file(&keyfile).unwrap();
        assert!(default_keyfile_key_that_opens(&root, &keyfile).is_none());
    }

    #[test]
    fn desktop_profile_never_uses_the_cli_key_file() {
        let opts = |desktop_profile| UnlockOptions {
            db_key_stdin: false,
            db_key_file: None,
            interactive: false,
            desktop_profile,
        };
        assert!(default_keyfile(&opts(true)).is_none());
        assert_eq!(
            default_keyfile(&opts(false)),
            security::default_keyfile_path()
        );
    }

    #[test]
    fn unlocks_with_an_explicit_db_key_file() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let key = security::DbKey::parse(&"cd".repeat(32)).unwrap();
        encrypted_profile(root, &key);
        let keyfile = root.join("secret.key");
        // Group-readable and no trailing newline: fine for an explicit file.
        std::fs::write(&keyfile, key.hex()).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&keyfile, std::fs::Permissions::from_mode(0o440)).unwrap();
        }
        let mut opts = UnlockOptions {
            db_key_stdin: false,
            db_key_file: Some(keyfile.clone()),
            interactive: false,
            desktop_profile: false,
        };
        let got = obtain_key(root, &opts).unwrap().unwrap();
        assert_eq!(got.hex(), key.hex());

        // A wrong key in the explicit file is an error, not a fallback.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&keyfile, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        std::fs::write(&keyfile, "ab".repeat(32)).unwrap();
        let err = obtain_key(root, &opts).unwrap_err().to_string();
        assert!(err.contains("does not open this profile"), "{err}");

        opts.db_key_file = Some(root.join("missing.key"));
        let err = format!("{:#}", obtain_key(root, &opts).unwrap_err());
        assert!(err.contains("missing.key"), "{err}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_creation_leaves_no_account() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let root = client.root().to_path_buf();
        assert!(root.join("accounts.toml").is_file());
        // Rejected by the core before any network traffic.
        let bad = crate::relay::RelayChoice::Link("dclogin:nobody@invalid.invalid/?p=x".into());
        let err = create_account(&mut client, &bad, Some("Nobody"), &CreateControl::none())
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("configuring"), "{err:#}");
        assert!(client.accounts.get_all().is_empty());
        assert!(configured_account_ids(&client).await.is_empty());
        let toml = std::fs::read_to_string(root.join("accounts.toml")).unwrap();
        assert!(!toml.contains("dir ="), "{toml}");
        let dirs = std::fs::read_dir(&root)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().is_dir())
            .count();
        assert_eq!(dirs, 0, "account directory left behind");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_creation_leaves_no_account() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(&d.path().join("accounts")).await.unwrap();
        let (_tx, rx) = tokio::sync::watch::channel(true);
        let control = CreateControl {
            progress: None,
            cancel: Some(rx),
        };
        let err = create_account(
            &mut client,
            &crate::relay::RelayChoice::Auto,
            None,
            &control,
        )
        .await
        .unwrap_err();
        assert!(format!("{err:#}").contains("cancelled"), "{err:#}");
        assert!(client.accounts.get_all().is_empty());
    }

    #[test]
    fn display_names() {
        assert_eq!(clean_display_name(None).unwrap(), None);
        assert_eq!(clean_display_name(Some("  ")).unwrap(), None);
        assert_eq!(
            clean_display_name(Some(" A\x1b[31mb ")).unwrap().as_deref(),
            Some("Ab")
        );
        assert!(clean_display_name(Some(&"x".repeat(201))).is_err());
    }

    #[test]
    fn sizes() {
        assert_eq!(human_size(512), "512 B");
        assert_eq!(human_size(120 * 1024), "120 KB");
    }

    #[test]
    fn velta_qr_link_rewrites_core_hosts() {
        let fpr = "0123456789ABCDEF0123456789ABCDEF01234567";
        let params = "v=3&i=inv1&s=auth1&a=ada%40example.org&n=Ada";
        let expected = format!("https://velta.cc/join/?{fpr}&{params}");
        assert_eq!(
            velta_share_link(&format!("{CORE_INVITE_PREFIX}{fpr}&{params}")),
            expected
        );
        assert_eq!(
            velta_share_link(&format!("{CORE_INVITE_NOSLASH_PREFIX}{fpr}&{params}")),
            expected
        );
        assert_eq!(
            velta_share_link("OPENPGP4FPR:ABCD#v=3"),
            "OPENPGP4FPR:ABCD#v=3"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn velta_invite_link_normalizes_to_core_qr() {
        let fpr = "0123456789ABCDEF0123456789ABCDEF01234567";
        let params = "v=3&i=9JEXlxAqGM0&s=0V7LzL9cxRL&a=ada%40example.org&n=Ada";
        let share = format!("https://velta.cc/join/?{fpr}&{params}");
        let canonical = format!("https://i.delta.chat/#{fpr}&{params}");
        assert_eq!(normalize_invite_code(&canonical), canonical);

        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let id = client.accounts.add_account().await.unwrap();
        let ctx = client.accounts.get_account(id).unwrap();

        let wrapped = format!(
            "https://velta.cc/join/?invite=OPENPGP4FPR%3A{fpr}%23v%3D3%26i%3D9JEXlxAqGM0%26s%3D0V7LzL9cxRL%26a%3Dada%2540example.org%26n%3DAda"
        );
        for input in [share.clone(), wrapped] {
            let normalized = normalize_invite_code(&input);
            assert_eq!(normalized, format!("OPENPGP4FPR:{fpr}#{params}"));
            let parsed = deltachat::qr::check_qr(&ctx, &normalized).await.unwrap();
            match parsed {
                deltachat::qr::Qr::AskVerifyContact {
                    fingerprint, addrs, ..
                } => {
                    assert_eq!(fingerprint.hex().to_uppercase(), fpr);
                    assert!(addrs.iter().any(|a| a == "ada@example.org"), "{addrs:?}");
                }
                other => panic!("expected contact invite, got {other:?}"),
            }
        }
    }

    async fn group_with_msg(ctx: &Context, name: &str) -> (u32, u32) {
        let chat_id = deltachat::chat::create_group(ctx, name)
            .await
            .unwrap()
            .to_u32();
        let msgs = get_chat_msgs(ctx, ChatId::new(chat_id)).await.unwrap();
        let msg_id = msgs
            .iter()
            .find_map(|it| match it {
                deltachat::chat::ChatItem::Message { msg_id } => Some(msg_id.to_u32()),
                _ => None,
            })
            .expect("group info message");
        (chat_id, msg_id)
    }

    #[test]
    fn attachment_viewtype_follows_image_extensions() {
        for p in ["a.png", "a.JPG", "b.jpeg", "c.gif", "d.webp", "e.BMP"] {
            assert_eq!(attachment_viewtype(Path::new(p)), Viewtype::Image, "{p}");
        }
        for p in ["a.pdf", "b.txt", "c.mp4", "noext", "d.png.txt"] {
            assert_eq!(attachment_viewtype(Path::new(p)), Viewtype::File, "{p}");
        }
    }

    #[test]
    fn tilde_expands_only_as_a_home_prefix() {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .unwrap();
        assert_eq!(expand_tilde("~/pics/a.png"), home.join("pics/a.png"));
        assert_eq!(expand_tilde("~"), home);
        assert_eq!(expand_tilde("/tmp/~a"), PathBuf::from("/tmp/~a"));
        assert_eq!(expand_tilde("~bob/a"), PathBuf::from("~bob/a"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_file_attaches_images_and_files_with_caption_and_quote() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let id = client.accounts.add_account().await.unwrap();
        let ctx = client.accounts.get_account(id).unwrap();
        deltachat::transport::add_pseudo_transport(&ctx, "me@example.org")
            .await
            .unwrap();
        let (chat, info_msg) = group_with_msg(&ctx, "Files").await;

        let png = d.path().join("photo.PNG");
        std::fs::write(&png, b"\x89\x50\x4e\x47\x0d\x0a\x1a\x0a\x00\x00\x00\x0d\x49\x48\x44\x52\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\x0d\x49\x44\x41\x54\x78\xda\x63\xfc\xcf\xc0\x50\x0f\x00\x04\x85\x01\x80\x84\xa9\x8c\x21\x00\x00\x00\x00\x49\x45\x4e\x44\xae\x42\x60\x82").unwrap();
        let mid = send_file(&ctx, chat, &png, Some("look".into()), Some(info_msg))
            .await
            .unwrap();
        let m = Message::load_from_db(&ctx, MsgId::new(mid)).await.unwrap();
        assert_eq!(m.get_viewtype(), Viewtype::Image);
        // Core renames sent images to image_<timestamp>.<ext>.
        assert!(m.get_filename().unwrap().ends_with(".PNG"));
        assert_eq!(m.get_text(), "look");
        assert!(m.quoted_message(&ctx).await.unwrap().is_some());

        let txt = d.path().join("notes.txt");
        std::fs::write(&txt, b"hello").unwrap();
        let mid = send_file(&ctx, chat, &txt, None, None).await.unwrap();
        let m = Message::load_from_db(&ctx, MsgId::new(mid)).await.unwrap();
        assert_eq!(m.get_viewtype(), Viewtype::File);
        assert_eq!(m.get_filename().as_deref(), Some("notes.txt"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn send_file_rejects_missing_paths_and_directories() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let id = client.accounts.add_account().await.unwrap();
        let ctx = client.accounts.get_account(id).unwrap();
        let (chat, _) = group_with_msg(&ctx, "Files").await;
        let before = get_chat_msgs(&ctx, ChatId::new(chat)).await.unwrap().len();

        let missing = d.path().join("missing.png");
        let err = send_file(&ctx, chat, &missing, None, None)
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("cannot read attachment"),
            "{err:#}"
        );

        let err = send_file(&ctx, chat, d.path(), None, None)
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("attachment is not a file"),
            "{err:#}"
        );
        assert_eq!(
            get_chat_msgs(&ctx, ChatId::new(chat)).await.unwrap().len(),
            before
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reply_to_other_chat_message_is_rejected() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let id = client.accounts.add_account().await.unwrap();
        let ctx = client.accounts.get_account(id).unwrap();
        let (chat_a, msg_a) = group_with_msg(&ctx, "Group A").await;
        let (chat_b, _) = group_with_msg(&ctx, "Group B").await;
        assert_ne!(chat_a, chat_b);
        let before_b = get_chat_msgs(&ctx, ChatId::new(chat_b))
            .await
            .unwrap()
            .len();

        let err = send_reply(&ctx, chat_b, "cross-chat quote".into(), Some(msg_a))
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("cannot reply to a message from another chat"),
            "{err:#}"
        );
        assert_eq!(
            get_chat_msgs(&ctx, ChatId::new(chat_b))
                .await
                .unwrap()
                .len(),
            before_b,
            "rejected cross-chat reply must not add a message"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reply_to_deleted_message_is_rejected() {
        let d = tempfile::tempdir().unwrap();
        let mut client = Client::open(d.path()).await.unwrap();
        let id = client.accounts.add_account().await.unwrap();
        let ctx = client.accounts.get_account(id).unwrap();
        let (chat_a, msg_a) = group_with_msg(&ctx, "Group A").await;

        deltachat::message::delete_msgs(&ctx, &[MsgId::new(msg_a)])
            .await
            .unwrap();
        assert!(Message::load_from_db_optional(&ctx, MsgId::new(msg_a))
            .await
            .unwrap()
            .is_none());
        let after_delete = get_chat_msgs(&ctx, ChatId::new(chat_a))
            .await
            .unwrap()
            .len();

        let err = send_reply(&ctx, chat_a, "quote deleted".into(), Some(msg_a))
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("the message to reply to no longer exists"),
            "{err:#}"
        );
        assert_eq!(
            get_chat_msgs(&ctx, ChatId::new(chat_a))
                .await
                .unwrap()
                .len(),
            after_delete,
            "rejected deleted-target reply must not add a message"
        );
    }
}

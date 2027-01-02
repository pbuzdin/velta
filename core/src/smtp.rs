//! # SMTP transport module.

mod connect;
pub(crate) mod queue;
pub mod send;

use std::collections::BTreeSet;

use anyhow::{Context as _, Error, Result, bail, format_err};
use async_smtp::response::{Category, Code, Detail};
use async_smtp::{EmailAddress, SmtpTransport};
use rusqlite::OptionalExtension as _;
use tokio::task;

use crate::contact::{Contact, ContactId};
use crate::context::Context;
use crate::events::EventType;
use crate::key;
use crate::log::{LogExt, warn};
use crate::message::Message;
use crate::message::{self, MsgId};
use crate::mimefactory;
use crate::net::proxy::ProxyConfig;
use crate::net::session::SessionBufStream;
use crate::scheduler::connectivity::{Connectivity, ConnectivityStore};
use crate::smtp::queue::QueuedMail;
use crate::tools::{self, time_elapsed};
use crate::transport::{
    ConfiguredLoginParam, ConfiguredServerLoginParam, prioritize_server_login_params,
};

/// SMTP connection with information about it.
#[derive(Debug)]
struct Connection {
    transport: SmtpTransport<Box<dyn SessionBufStream>>,

    /// Email address that should be put into the From field when sending over this connection.
    from: EmailAddress,

    /// ID of the transport from which SMTP connection configuration comes from.
    transport_id: u32,

    /// Timestamp of last successful send/receive network interaction
    /// (eg connect or send succeeded).
    last_success: tools::Time,
}

#[derive(Default)]
pub(crate) struct Smtp {
    /// SMTP connection.
    connection: Option<Connection>,

    pub(crate) connectivity: ConnectivityStore,

    /// Velta patch (#79, re-apply on core upgrades): the transport the SMTP
    /// loop is currently bound to, shared so the connectivity HTML (which
    /// only sees `SmtpConnectionState`) can report failover. 0 = not
    /// connected. Written on connect/disconnect, read by
    /// `get_connectivity_html`.
    pub(crate) sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,

    /// If sending the last message failed, contains the error message.
    pub(crate) last_send_error: Option<String>,

    /// Velta patch (#11): when each transport last failed to connect (cleared
    /// on success). A pinned send transport that failed within
    /// `VELTA_PIN_BACKOFF` is tried last, not first.
    pub(crate) velta_connect_failed: std::collections::BTreeMap<u32, tools::Time>,

    /// Velta patch (#391): transports already tried for the message in
    /// flight. `connect_configured` skips them so a rejection rotates now.
    pub(crate) velta_skip: std::collections::BTreeSet<u32>,

    /// Transport `smtp_send` just used. Survives `disconnect`.
    pub(crate) velta_last_id: Option<u32>,

    /// Velta patch (#394): when set, `connect_configured` dials only this
    /// address, so a retry onto one relay does not rotate away from it.
    pub(crate) velta_only: Option<String>,

    /// Velta patch (#391): how the last send attempt asked to be retried.
    /// `None` when it was not a reply the rotation classifies.
    pub(crate) velta_attempt: Option<VeltaAttempt>,

    /// Relays `connect_configured` dialed on its last call. Zero when every
    /// candidate was already tried or skipped.
    pub(crate) velta_connect_attempts: u32,

    /// Velta patch (#391): consecutive connect failures per transport (cleared
    /// on a successful connect). A transport is demoted persistently only
    /// after `VELTA_CONNECT_DEMOTE_AFTER` in a row.
    pub(crate) velta_connect_streak: std::collections::BTreeMap<u32, u32>,

    /// SMTP status class of the last reply: 400 or 500. None when the
    /// connection dropped without a reply (#896).
    pub(crate) velta_reply_code: Option<u16>,

    /// An unbound row of this pass dialed every candidate and none accepted.
    /// The other unbound rows would dial the same relays, so they wait (#898).
    pub(crate) velta_no_relay: bool,

    /// Unix time of the first of the passes in a row that ended with
    /// `velta_no_relay`. The pause between them grows with it.
    pub(crate) velta_no_relay_since: Option<i64>,
}

/// Velta patch (#11, re-apply on core upgrades): ui config key holding the
/// address of the transport the user chose for sending ("Use for sending").
/// Velta-owned so upstream's removal of `ConfiguredAddr` (#8711) can't break
/// it. Unset, empty, or naming a removed transport = no pin.
pub(crate) const VELTA_SEND_TRANSPORT_KEY: &str = "ui.velta.send_transport";

/// Velta patch (#30, #286): "1" = send only via the pinned transport, no
/// failover. Receiving stays multi-relay. Ignored without a pin.
pub(crate) const VELTA_SEND_STRICT_KEY: &str = "ui.velta.send_strict";

/// Velta patch (#11): how long a pinned transport that failed to connect
/// yields to the most recently successful one. Bounds the cost of a dead pin
/// to one connect timeout per window; after it the pin is tried first again.
pub(crate) const VELTA_PIN_BACKOFF: std::time::Duration = std::time::Duration::from_secs(300);

/// Velta patch (#11): id of the pinned send transport, if the pin names an
/// existing transport.
pub(crate) async fn velta_pinned_transport(context: &Context) -> Result<Option<u32>> {
    let Some(addr) = context
        .get_ui_config(VELTA_SEND_TRANSPORT_KEY)
        .await?
        .map(|addr| addr.trim().to_lowercase())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(None);
    };
    // Velta patch (#24, #189): a paused transport is never pinned.
    if crate::transport::velta_disabled_transports(context)
        .await?
        .contains(&addr)
    {
        return Ok(None);
    }
    context
        .sql
        .query_get_value("SELECT id FROM transports WHERE addr=?", (addr,))
        .await
}

/// Velta patch (#391): how many connect failures in a row (no successful
/// connect between) it takes to forget a transport's last success and persist
/// an `smtp_failure` row. One flaky connect must not make core forget a
/// working relay: the row survives restarts and, with a pin, backs it off for
/// `VELTA_PIN_BACKOFF` after every restart.
pub(crate) const VELTA_CONNECT_DEMOTE_AFTER: u32 = 3;

/// Velta patch (#391): count a failed connect to `transport_id`. Returns
/// whether the transport was demoted: only the `VELTA_CONNECT_DEMOTE_AFTER`-th
/// consecutive failure (and later ones) calls `record_failure`; earlier ones
/// leave `smtp_success` / `smtp_failure` untouched.
async fn velta_note_connect_failure(
    context: &Context,
    streak: &mut std::collections::BTreeMap<u32, u32>,
    transport_id: u32,
) -> Result<bool> {
    let count = streak.entry(transport_id).or_insert(0);
    *count = count.saturating_add(1);
    if *count < VELTA_CONNECT_DEMOTE_AFTER {
        return Ok(false);
    }
    record_failure(context, transport_id).await?;
    Ok(true)
}

/// Velta patch (#11): whether the pin is backing off after a recent connect
/// failure.
fn velta_pin_backed_off(
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
    pin: u32,
) -> bool {
    connect_failed
        .get(&pin)
        .is_some_and(|failed_at| time_elapsed(failed_at) < VELTA_PIN_BACKOFF)
}

/// Velta #1122: whether a live connection on `bound` should be dropped now to
/// switch to `pin`. Only a pin with no failure entry since its last success
/// (e.g. the user just pinned it) forces a reconnect off a live connection.
/// A pin that failed before — in or past VELTA_PIN_BACKOFF — is retried on the
/// next fresh connect (velta_pin_first puts it first once backoff expires),
/// not by dropping a healthy live session mid-wake every 5 minutes.
fn velta_reconnect_for_pin(
    pin: u32,
    bound: u32,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) -> bool {
    pin != bound && !connect_failed.contains_key(&pin)
}

/// Velta patch (#11, core 2.64+): the server rejected a send on this
/// transport. Upstream records an `smtp_failure` row and disconnects so the
/// next connect falls back to another transport; back the pin off for
/// VELTA_PIN_BACKOFF too, so the pin does not override that fallback. The
/// pin is retried once the backoff expires or after it connects again.
fn velta_note_send_failure(
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
    transport_id: u32,
) {
    let now = tools::Time::now();
    failed.insert(transport_id, now);
}

/// Velta patch (#11, core 2.64+): the in-memory backoff is lost on restart,
/// but upstream's `smtp_failure` row survives until the transport sends
/// successfully again. If the pin has an active failure row and no backoff
/// entry yet, start the backoff now instead of letting the pin win.
async fn velta_seed_send_failure(
    context: &Context,
    pin: Option<u32>,
    failed: &mut std::collections::BTreeMap<u32, tools::Time>,
) -> Result<()> {
    let Some(pin) = pin else { return Ok(()) };
    if failed.contains_key(&pin) {
        return Ok(());
    }
    if context
        .sql
        .exists(
            "SELECT COUNT(*) FROM smtp_failure WHERE transport_id=?",
            (pin,),
        )
        .await?
    {
        failed.insert(pin, tools::Time::now());
    }
    Ok(())
}

pub(crate) const VELTA_SMTP_LAST_ERROR_KEY: &str = "ui.velta.smtp_last_error";

/// 5.1.x / 5.2.x name the recipient. Other 5xx is the relay.
fn velta_smtp_recipient(response: &async_smtp::response::Response) -> bool {
    matches!(
        response.first_word(),
        Some(word) if word.starts_with("5.1.") || word.starts_with("5.2.")
    )
}

/// Velta #391: how a permanent reply sorts for the rotation.
#[derive(Debug, PartialEq, Eq)]
enum VeltaRejection {
    /// 5.1.x / 5.2.x names the recipient: the message fails.
    Recipient,
    /// 5.5.0 is a fake permanent: retry, on the same relay order.
    Retry,
    /// About the relay: try the next one in this burst.
    Rotate,
}

fn velta_rejection(
    response: &async_smtp::response::Response,
    maybe_transient: bool,
) -> VeltaRejection {
    if velta_smtp_recipient(response) {
        VeltaRejection::Recipient
    } else if maybe_transient {
        VeltaRejection::Retry
    } else {
        VeltaRejection::Rotate
    }
}

/// Velta #391: how the last send attempt asked to be retried.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VeltaAttempt {
    /// A permanent reply that is about the relay.
    PermanentRelay,
    /// A transient reply, a dropped connection, or the fake-permanent 5.5.0.
    Other,
}

/// Velta #391: what one wake tried, for the decision it makes when a
/// rotation runs out of relays.
#[derive(Debug)]
struct VeltaRotation {
    /// Every attempt of this wake was a permanent reply about the relay.
    only_permanent: bool,
    last_reply: Option<String>,
}

impl VeltaRotation {
    fn new() -> Self {
        Self {
            only_permanent: true,
            last_reply: None,
        }
    }

    fn note(&mut self, attempt: Option<VeltaAttempt>, error: Option<&str>) {
        match attempt {
            Some(VeltaAttempt::PermanentRelay) => self.last_reply = error.map(str::to_string),
            _ => self.only_permanent = false,
        }
    }

    /// The failure for a wake whose every relay was tried, or `None` to keep
    /// the message queued. Upstream fails a permanent error on the first
    /// reply; waiting out the retry limit instead only postponed that failure
    /// by up to half an hour, most visibly on a single-relay account.
    fn failure(&self) -> Option<Error> {
        if !self.only_permanent {
            return None;
        }
        self.last_reply
            .as_deref()
            .map(|reply| format_err!("Permanent SMTP error: {reply}"))
    }
}

async fn velta_relay_error_note(context: &Context, addr: &str, err: Option<&str>) {
    let key = addr.trim().to_lowercase();
    if key.is_empty() {
        return;
    }
    let prev = context
        .get_ui_config(VELTA_SMTP_LAST_ERROR_KEY)
        .await
        .ok()
        .flatten()
        .unwrap_or_default();
    let mut map: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(&prev).unwrap_or_default();
    match err.map(str::trim).filter(|text| !text.is_empty()) {
        Some(text) => {
            map.insert(
                key,
                serde_json::Value::String(text.chars().take(300).collect()),
            );
        }
        None => {
            map.remove(&key);
        }
    }
    let blob = if map.is_empty() {
        String::new()
    } else {
        serde_json::Value::Object(map).to_string()
    };
    if prev == blob {
        return;
    }
    let value = if blob.is_empty() {
        None
    } else {
        Some(blob.as_str())
    };
    if let Err(err) = context
        .set_ui_config(VELTA_SMTP_LAST_ERROR_KEY, value)
        .await
    {
        warn!(context, "Failed to store the relay error: {err:#}.");
    }
}

async fn velta_stamp_attempt(
    context: &Context,
    msg_id: Option<MsgId>,
    via: &str,
    err: Option<&str>,
) {
    velta_relay_error_note(context, via, err).await;
    let Some(msg_id) = msg_id else {
        return;
    };
    let Ok(mut msg) = Message::load_from_db(context, msg_id).await else {
        return;
    };
    msg.param.set(crate::param::Param::VeltaSmtpVia, via);
    if let Some(text) = err.map(str::trim).filter(|text| !text.is_empty()) {
        // Bounded like the per-relay note: the reply is remote text that the
        // clients show on the bubble.
        msg.param.set(
            crate::param::Param::VeltaSmtpErr,
            text.chars().take(300).collect::<String>(),
        );
    }
    if let Err(err) = msg.update_param(context).await {
        warn!(
            context,
            "Failed to stamp the SMTP attempt on {msg_id}: {err:#}."
        );
    }
}

/// Velta #391: fails the message for the rejection the rotation below turns
/// into a `Failure`. `smtp_send` does this for its own `Failure` results
/// only, and the queue entry goes away whatever returns one.
async fn velta_fail_queued_msg(context: &Context, msg_id: MsgId, err: &Error) {
    match Message::load_from_db(context, msg_id).await {
        Ok(mut msg) => {
            if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await {
                error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
            }
        }
        Err(err) => {
            error!(
                context,
                "Failed to load {msg_id} to mark it as failed: {err:#}."
            );
        }
    }
}

/// Velta #1164: a queued message rendered for one relay. Immediate failover
/// (#391) resends it through another relay, so it is rendered again for that
/// relay's address; the Message-ID is the stored `rfc724_mid` and stays.
struct VeltaRendered<'a> {
    queued_mail: &'a QueuedMail,
    public_key: &'a key::SignedPublicKey,
    secret_key: &'a key::SignedSecretKey,
    /// Address `body` was rendered for.
    from: String,
    body: String,
}

impl VeltaRendered<'_> {
    fn for_connection(&mut self, smtp: &Smtp) -> Result<()> {
        let Some(connection) = smtp.connection.as_ref() else {
            // Not connected: smtp_send returns Retry without sending.
            return Ok(());
        };
        let from = connection.from.to_string();
        if from != self.from {
            let rendered = mimefactory::render_queued_mail(
                self.queued_mail.clone(),
                self.public_key,
                self.secret_key,
                from.clone(),
            )?;
            self.body = rendered.message;
            self.from = from;
        }
        Ok(())
    }
}

/// On a relay-class rejection, connect the next transport and send this
/// chunk again before the 30s idle. A recipient 5.1/5.2 still fails the
/// message. Strict pin has one candidate, so it is tried once.
///
/// Velta patch (#391): when nothing is left to dial, a wake whose every
/// attempt was rejected for good fails the message with the last reply, as
/// upstream did on the first one. A relay that merely could not be reached
/// keeps the message queued for the next wake.
///
/// Velta #1164: `rendered` is re-rendered for the connected relay before
/// each attempt, keeping the stored Message-ID.
async fn velta_send_trying_relays(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    rendered: &mut VeltaRendered<'_>,
    smtp: &mut Smtp,
    msg_id: MsgId,
) -> SendResult {
    let mut rotation = VeltaRotation::new();
    loop {
        // Velta #1164: failover connects another relay, whose address must be
        // in the From and Autocrypt headers, or it rejects with Invalid FROM.
        if let Err(err) = rendered.for_connection(smtp) {
            velta_fail_queued_msg(context, msg_id, &err).await;
            return SendResult::Failure(err);
        }
        let status = smtp_send(context, recipients, &rendered.body, smtp, Some(msg_id)).await;
        if !matches!(status, SendResult::Retry) {
            return status;
        }
        rotation.note(smtp.velta_attempt.take(), smtp.last_send_error.as_deref());
        if let Some(id) = smtp.velta_last_id.take() {
            smtp.velta_skip.insert(id);
        }
        if smtp.connect_configured(context).await.is_err() {
            // The reply that caused the rotation stays the last send error:
            // the connectivity status and the bubble show that one.
            if smtp.velta_connect_attempts == 0
                && let Some(err) = rotation.failure()
            {
                velta_fail_queued_msg(context, msg_id, &err).await;
                return SendResult::Failure(err);
            }
            return SendResult::Retry;
        }
    }
}

/// Velta patch (#11, #391): moves the pinned transport to the front of
/// upstream's order — or to the end, after every other relay, while it is
/// backing off. Strict pin never reaches here with other candidates.
fn velta_pin_first(
    transports: &mut Vec<(u32, ConfiguredLoginParam)>,
    pin: Option<u32>,
    connect_failed: &std::collections::BTreeMap<u32, tools::Time>,
) {
    let Some(pin) = pin else { return };
    let Some(pos) = transports.iter().position(|(id, _)| *id == pin) else {
        return;
    };
    let entry = transports.remove(pos);
    let at = if velta_pin_backed_off(connect_failed, pin) {
        transports.len()
    } else {
        0
    };
    transports.insert(at, entry);
}

/// Returns transports with their IDs in the order in which they should be
/// tried: the user's pinned send transport first (Velta patch #11), then
/// upstream's most-recently-successful order. Test-only since the patch:
/// `connect_configured` also applies the connect-failure backoff.
#[cfg(test)]
async fn sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = upstream_sorted_transports(context).await?;
    // Velta patch (#24, #189): paused transports are excluded, so tests
    // exercise the send order the production path uses.
    let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
    transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));
    let pin = velta_pinned_transport(context).await?;
    velta_pin_first(&mut transports, pin, &Default::default());
    Ok(transports)
}

/// Velta patch (#393, #896): relay score for one SMTP endpoint on one
/// network. The row key is the transport (that endpoint's protocol and port)
/// plus a salted hash of the default-route local address. IMAP is not in
/// this table. 10h window. The stored weights are samples; the score read
/// back is a bounded recency average that fades toward 0, not a running
/// sum. A relay needs `VELTA_KARMA_MIN_SAMPLES` events before its score
/// moves it. Salt and rows are dropped from backups in imex.
pub(crate) const VELTA_KARMA_WINDOW_SECS: i64 = 10 * 60 * 60;
pub(crate) const VELTA_KARMA_MIN_SAMPLES: i64 = 3;
pub(crate) const VELTA_KARMA_OK: i32 = 1;
pub(crate) const VELTA_KARMA_LIGHT: i32 = -2;
pub(crate) const VELTA_KARMA_MED: i32 = -4;
pub(crate) const VELTA_KARMA_HEAVY: i32 = -8;
pub(crate) const VELTA_KARMA_SALT_KEY: &str = "ui.velta.karma_salt";
pub(crate) const VELTA_KARMA_KEY: &str = "ui.velta.karma";
pub(crate) const VELTA_KARMA_STICK_KEY: &str = "ui.velta.karma_stick";
/// Dwell after a switch. A hard gap (see `VELTA_KARMA_MARGIN`) still switches.
pub(crate) const VELTA_KARMA_DWELL_SECS: i64 = 300;
/// Near-equal scores, in milli-units of the bounded average. A larger gap
/// is a hard failure and switches during the dwell.
pub(crate) const VELTA_KARMA_MARGIN: i64 = 80;
/// Bound-row and reject budget, from the first spending failure. Middle of
/// the 30-60 minute window in #896.
pub(crate) const VELTA_RETRY_BUDGET_SECS: i64 = 45 * 60;
pub(crate) const VELTA_COOLDOWN_SECS: i64 = 60;

fn velta_karma_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

fn velta_karma_hash(salt: &str, token: &str) -> String {
    let mut hasher = <sha2::Sha256 as sha2::Digest>::new();
    sha2::Digest::update(&mut hasher, salt.as_bytes());
    sha2::Digest::update(&mut hasher, b"|");
    sha2::Digest::update(&mut hasher, token.as_bytes());
    velta_karma_hex(sha2::Digest::finalize(hasher).as_slice())
}

#[cfg(not(target_arch = "wasm32"))]
fn velta_route_ip(bind: &str, dest: &str) -> Option<String> {
    // UDP connect assigns the route and does not transmit.
    let sock = std::net::UdpSocket::bind(bind).ok()?;
    sock.connect(dest).ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_unspecified() {
        None
    } else {
        Some(ip.to_string())
    }
}

fn velta_route_token() -> String {
    #[cfg(target_arch = "wasm32")]
    {
        "unknown".to_string()
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        // 192.0.2.1 and 2001:db8::1 are documentation ranges.
        match (
            velta_route_ip("0.0.0.0:0", "192.0.2.1:9"),
            velta_route_ip("[::]:0", "[2001:db8::1]:9"),
        ) {
            (None, None) => "unknown".to_string(),
            (Some(v4), None) => v4,
            (None, Some(v6)) => v6,
            (Some(v4), Some(v6)) => format!("{v4}|{v6}"),
        }
    }
}

async fn velta_karma_salt(context: &Context) -> Result<String> {
    if let Some(salt) = context.get_ui_config(VELTA_KARMA_SALT_KEY).await?
        && salt.len() == 64
        && salt.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Ok(salt);
    }
    let mut raw = [0u8; 32];
    for chunk in raw.chunks_mut(8) {
        chunk.copy_from_slice(&rand::random::<u64>().to_le_bytes());
    }
    let salt = velta_karma_hex(&raw);
    context
        .set_ui_config(VELTA_KARMA_SALT_KEY, Some(&salt))
        .await?;
    Ok(salt)
}

async fn velta_karma_network_key(context: &Context) -> Result<String> {
    let salt = velta_karma_salt(context).await?;
    Ok(velta_karma_hash(&salt, &velta_route_token()))
}

async fn velta_karma_ensure(context: &Context) -> Result<()> {
    context
        .sql
        .execute(
            "CREATE TABLE IF NOT EXISTS velta_smtp_karma (\
                 transport_id INTEGER NOT NULL, \
                 network_key TEXT NOT NULL, \
                 at INTEGER NOT NULL, \
                 weight INTEGER NOT NULL)",
            (),
        )
        .await?;
    context
        .sql
        .execute(
            "CREATE INDEX IF NOT EXISTS velta_smtp_karma_idx \
             ON velta_smtp_karma (network_key, transport_id, at)",
            (),
        )
        .await?;
    Ok(())
}

async fn velta_karma_rows(
    context: &Context,
    network_key: &str,
) -> Result<Vec<(u32, String, i64, i64)>> {
    velta_karma_ensure(context).await?;
    let cutoff = crate::tools::time().saturating_sub(VELTA_KARMA_WINDOW_SECS);
    context
        .sql
        .execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))
        .await?;
    let raw = context
        .sql
        .query_map_vec(
            "SELECT transports.id, transports.addr, \
                    velta_smtp_karma.at, velta_smtp_karma.weight \
             FROM transports \
             LEFT JOIN velta_smtp_karma \
               ON velta_smtp_karma.transport_id = transports.id \
              AND velta_smtp_karma.network_key = ?1 \
              AND velta_smtp_karma.at >= ?2",
            (network_key, cutoff),
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<i32>>(3)?,
                ))
            },
        )
        .await?;
    let now = crate::tools::time();
    let mut grouped: std::collections::BTreeMap<u32, (String, Vec<(i64, i32)>)> =
        std::collections::BTreeMap::new();
    for (id, addr, at, weight) in raw {
        let entry = grouped.entry(id).or_insert_with(|| (addr, Vec::new()));
        if let (Some(at), Some(weight)) = (at, weight) {
            entry.1.push((at, weight));
        }
    }
    let mut rows = Vec::with_capacity(grouped.len());
    for (id, (addr, mut samples)) in grouped {
        samples.sort_by_key(|(at, _)| *at);
        let n = i64::try_from(samples.len()).unwrap_or(i64::MAX);
        rows.push((id, addr, velta_karma_ewma(&samples, now), n));
    }
    Ok(rows)
}

/// Bounded recency average in milli-units, neutral at 0. A fresh sample
/// keeps its full pull. An old one fades toward 0 with the time left in
/// the window, so a relay that has not been tried comes back without a
/// user clearing the table.
fn velta_karma_ewma(samples: &[(i64, i32)], now: i64) -> i64 {
    if samples.is_empty() {
        return 0;
    }
    let mut score: i64 = 0;
    let mut last = samples[0].0;
    for &(at, weight) in samples {
        let target: i64 = if weight > 0 { 1000 } else { -1000 };
        let pull = i64::from(weight.abs().clamp(1, 8));
        score = (score * (8 - pull) + target * pull) / 8;
        last = at;
    }
    let age = (now - last).clamp(0, VELTA_KARMA_WINDOW_SECS);
    score * (VELTA_KARMA_WINDOW_SECS - age) / VELTA_KARMA_WINDOW_SECS
}

/// True while the dwell has not finished and the challenger is not ahead
/// by `VELTA_KARMA_MARGIN`. A hard gap switches anyway.
fn velta_karma_gap_holds(gap: i64, dwell_left: bool) -> bool {
    dwell_left && gap < VELTA_KARMA_MARGIN
}

async fn velta_karma_publish(context: &Context, rows: &[(u32, String, i64, i64)]) -> Result<()> {
    let mut map = serde_json::Map::new();
    for (_id, addr, score, samples) in rows {
        if *samples <= 0 {
            continue;
        }
        map.insert(
            addr.clone(),
            serde_json::json!({ "s": score, "n": samples }),
        );
    }
    let blob = serde_json::Value::Object(map).to_string();
    let prev = context
        .get_ui_config(VELTA_KARMA_KEY)
        .await?
        .unwrap_or_default();
    if prev != blob {
        context.set_ui_config(VELTA_KARMA_KEY, Some(&blob)).await?;
    }
    Ok(())
}

/// Velta #393: whether a score can change an order at all: two relays or
/// more that may send. With one live relay there is nothing to reorder, so
/// no network key is made, nothing is stored and nothing is published.
async fn velta_karma_matters(context: &Context) -> Result<bool> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let live = ConfiguredLoginParam::load_all(context)
        .await?
        .into_iter()
        .filter(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()))
        .count();
    Ok(live >= 2)
}

async fn velta_karma_sort(
    context: &Context,
    transports: &mut [(u32, ConfiguredLoginParam)],
) -> Result<()> {
    if transports.len() < 2 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    let mut rank = std::collections::BTreeMap::<u32, i64>::new();
    let mut any = false;
    for (id, _addr, score, samples) in &rows {
        let scored = if *samples >= VELTA_KARMA_MIN_SAMPLES {
            *score
        } else {
            0
        };
        if scored != 0 {
            any = true;
        }
        rank.insert(*id, scored);
    }
    if any {
        transports.sort_by(|a, b| {
            rank.get(&b.0)
                .copied()
                .unwrap_or(0)
                .cmp(&rank.get(&a.0).copied().unwrap_or(0))
        });
        // A relay whose last sample is older than half the window is probed
        // into the second slot, never the first (#896). Fresh samples, and
        // a two-relay list, stay in score order.
        if transports.len() >= 3
            && let Ok(last) = velta_karma_last_seen(context, &key).await
        {
            let now = crate::tools::time();
            let half = VELTA_KARMA_WINDOW_SECS / 2;
            if let Some(pos) = transports.iter().position(|(id, _)| {
                last.get(id)
                    .is_some_and(|at| now.saturating_sub(*at) > half)
            }) && pos > 1
            {
                transports.swap(pos, 1);
            }
        }
        velta_karma_stick(context, transports, &rank).await?;
    }
    Ok(())
}

async fn velta_karma_last_seen(
    context: &Context,
    network_key: &str,
) -> Result<std::collections::BTreeMap<u32, i64>> {
    let rows = context
        .sql
        .query_map_vec(
            "SELECT transport_id, MAX(at) FROM velta_smtp_karma \
             WHERE network_key=?1 GROUP BY transport_id",
            (network_key,),
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .await?;
    Ok(rows.into_iter().collect())
}

async fn velta_karma_stick(
    context: &Context,
    transports: &mut [(u32, ConfiguredLoginParam)],
    rank: &std::collections::BTreeMap<u32, i64>,
) -> Result<()> {
    let Some((leader, _)) = transports.first() else {
        return Ok(());
    };
    let now = crate::tools::time();
    let (stick_id, stick_until) = context
        .get_ui_config(VELTA_KARMA_STICK_KEY)
        .await?
        .as_deref()
        .and_then(velta_parse_stick)
        .unwrap_or((None, 0));
    if let Some(id) = stick_id
        && now < stick_until
        && let Some(pos) = transports.iter().position(|(t, _)| *t == id)
        && pos != 0
    {
        let gap = rank.get(leader).copied().unwrap_or(0) - rank.get(&id).copied().unwrap_or(0);
        if velta_karma_gap_holds(gap, true) {
            transports.swap(0, pos);
        }
    }
    let leader = transports[0].0;
    let same = stick_id == Some(leader) && now < stick_until;
    if !same {
        let until = now + VELTA_KARMA_DWELL_SECS;
        context
            .set_ui_config(VELTA_KARMA_STICK_KEY, Some(&format!("{leader}:{until}")))
            .await?;
    }
    Ok(())
}

fn velta_parse_stick(raw: &str) -> Option<(Option<u32>, i64)> {
    let (id, until) = raw.split_once(':')?;
    Some((id.parse().ok(), until.parse().ok()?))
}

async fn velta_karma_note(context: &Context, transport_id: u32, weight: i32) -> Result<()> {
    if weight == 0 || !velta_karma_matters(context).await? {
        return Ok(());
    }
    let key = velta_karma_network_key(context).await?;
    velta_karma_ensure(context).await?;
    let at = crate::tools::time();
    let cutoff = at.saturating_sub(VELTA_KARMA_WINDOW_SECS);
    let stored = key.clone();
    context
        .sql
        .transaction(move |tx| {
            tx.execute("DELETE FROM velta_smtp_karma WHERE at < ?1", (cutoff,))?;
            tx.execute(
                "INSERT INTO velta_smtp_karma (transport_id, network_key, at, weight) \
                 VALUES (?1, ?2, ?3, ?4)",
                (transport_id, stored, at, weight),
            )?;
            Ok(())
        })
        .await?;
    if weight < 0 {
        velta_karma_cool(context, transport_id).await?;
    }
    let rows = velta_karma_rows(context, &key).await?;
    velta_karma_publish(context, &rows).await?;
    Ok(())
}

async fn velta_karma_cool(context: &Context, transport_id: u32) -> Result<()> {
    context
        .sql
        .execute(
            "CREATE TABLE IF NOT EXISTS velta_smtp_cooldown (\
                 transport_id INTEGER PRIMARY KEY, \
                 until INTEGER NOT NULL)",
            (),
        )
        .await?;
    let until = crate::tools::time() + VELTA_COOLDOWN_SECS;
    context
        .sql
        .execute(
            "INSERT OR REPLACE INTO velta_smtp_cooldown (transport_id, until) VALUES (?1, ?2)",
            (transport_id, until),
        )
        .await?;
    Ok(())
}

async fn velta_cooled_ids(context: &Context) -> Result<std::collections::BTreeSet<u32>> {
    let exists = context.sql.table_exists("velta_smtp_cooldown").await?;
    if !exists {
        return Ok(std::collections::BTreeSet::new());
    }
    let now = crate::tools::time();
    let ids = context
        .sql
        .query_map_vec(
            "SELECT transport_id FROM velta_smtp_cooldown WHERE until > ?1",
            (now,),
            |row| Ok(row.get(0)?),
        )
        .await?;
    Ok(ids.into_iter().collect())
}

/// Connect failures are inconclusive until some relay connected in this
/// wake, or connectivity says the network is up. An outage then stores
/// nothing (#896).
async fn velta_karma_flush_connect(context: &Context, notes: &[(u32, i32)], proved: bool) {
    if !proved {
        return;
    }
    for (id, weight) in notes {
        velta_karma_note_warn(context, *id, *weight).await;
    }
}

/// Drops the local score, the salt, the dwell, and cooldowns. Nothing here
/// is synced; backups already omit the table.
pub(crate) async fn velta_karma_reset(context: &Context) -> Result<()> {
    context
        .sql
        .execute("DROP TABLE IF EXISTS velta_smtp_karma", ())
        .await?;
    context
        .sql
        .execute("DROP TABLE IF EXISTS velta_smtp_cooldown", ())
        .await?;
    context.set_ui_config(VELTA_KARMA_SALT_KEY, None).await?;
    context.set_ui_config(VELTA_KARMA_KEY, None).await?;
    context.set_ui_config(VELTA_KARMA_STICK_KEY, None).await?;
    Ok(())
}

async fn velta_karma_note_warn(context: &Context, transport_id: u32, weight: i32) {
    if let Err(err) = velta_karma_note(context, transport_id, weight).await {
        warn!(
            context,
            "Failed to record relay karma for {transport_id}: {err:#}."
        );
    }
}

fn velta_karma_weight_permanent(resp: &async_smtp::response::Response) -> Option<i32> {
    let word = resp.first_word().unwrap_or("");
    // 5.1.x / 5.2.x are the recipient, not the relay.
    if word.starts_with("5.1.") || word.starts_with("5.2.") {
        return None;
    }
    // Upstream treats 5.5.0 as a fake permanent (retry).
    if word == "5.5.0" {
        return Some(VELTA_KARMA_LIGHT);
    }
    Some(VELTA_KARMA_HEAVY)
}

fn velta_karma_weight_smtp(err: &async_smtp::error::Error) -> Option<i32> {
    match err {
        async_smtp::error::Error::Permanent(resp) => velta_karma_weight_permanent(resp),
        async_smtp::error::Error::Transient(_) => Some(VELTA_KARMA_LIGHT),
        async_smtp::error::Error::Timeout(_) => Some(VELTA_KARMA_MED),
        _ => None,
    }
}

fn velta_karma_weight_text(text: &str) -> Option<i32> {
    let lower = text.to_ascii_lowercase();
    // Velta's resolver reports an empty answer as its own error and keeps
    // the resolver's reason in the log only, so a name that does not exist
    // and a resolver that is down look alike. Either way the relay is not
    // reachable from here: a timeout's weight, not the relay's own refusal.
    if lower.contains("could not find dns resolutions") {
        return Some(VELTA_KARMA_MED);
    }
    if lower.contains("certificate")
        || lower.contains("tls")
        || lower.contains("handshake")
        || lower.contains("connection refused")
    {
        Some(VELTA_KARMA_HEAVY)
    } else if lower.contains("timed out") || lower.contains("timeout") {
        Some(VELTA_KARMA_MED)
    } else {
        None
    }
}

fn velta_karma_weight_connect(err: &Error) -> Option<i32> {
    for cause in err.chain() {
        if let Some(smtp) = cause.downcast_ref::<async_smtp::error::Error>() {
            return velta_karma_weight_smtp(smtp);
        }
    }
    for cause in err.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::TimedOut => Some(VELTA_KARMA_MED),
                std::io::ErrorKind::ConnectionRefused => Some(VELTA_KARMA_HEAVY),
                // Velta #1122: errno-101 class by ErrorKind, not string. Local
                // outages still drop the note via velta_karma_flush_connect.
                std::io::ErrorKind::NetworkUnreachable | std::io::ErrorKind::HostUnreachable => {
                    Some(VELTA_KARMA_MED)
                }
                _ => velta_karma_weight_text(&io.to_string()),
            };
        }
    }
    velta_karma_weight_text(&format!("{err:#}"))
}

/// Upstream's order (most recently successful first), then Velta karma
/// (#393) once a relay has enough samples on this network.
async fn upstream_sorted_transports(context: &Context) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let mut transports = context
        .sql
        .query_map_vec(
            "SELECT transports.id, configured_param FROM transports
             LEFT JOIN smtp_success ON smtp_success.transport_id=transports.id
             LEFT JOIN smtp_failure ON smtp_failure.transport_id=transports.id
             ORDER BY IFNULL(smtp_success.id, 0) DESC,
                      IFNULL(smtp_failure.id, 0) ASC,
                      transports.id ASC",
            (),
            |row| {
                let id: u32 = row.get(0)?;
                let json: String = row.get(1)?;
                let param = ConfiguredLoginParam::from_json(&json)?;
                Ok((id, param))
            },
        )
        .await?;
    if let Err(err) = velta_karma_sort(context, &mut transports).await {
        warn!(context, "Relay karma sort skipped: {err:#}.");
    }
    Ok(transports)
}

/// Records successful use of SMTP transport so it is tried first next time we connect to SMTP.
async fn record_success(context: &Context, transport_id: u32) -> Result<()> {
    // INSERT OR REPLACE essentially replaces rowid of the row
    // if the row exists already, so it becomes the highest rowid in the table.
    context
        .sql
        .transaction(|t| {
            t.execute(
                "INSERT OR REPLACE INTO smtp_success (transport_id) VALUES (?)",
                (transport_id,),
            )?;
            t.execute(
                "DELETE FROM smtp_failure WHERE transport_id = ?",
                (transport_id,),
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Records a failure and removes last remembered success for
/// SMTP transport so another transport is tried next time.
async fn record_failure(context: &Context, transport_id: u32) -> Result<()> {
    context
        .sql
        .transaction(|t| {
            t.execute(
                "INSERT OR REPLACE INTO smtp_failure (transport_id) VALUES (?)",
                (transport_id,),
            )?;
            t.execute(
                "DELETE FROM smtp_success WHERE transport_id = ?",
                (transport_id,),
            )?;
            Ok(())
        })
        .await?;
    Ok(())
}

/// Velta patch (#394): send order for one wake. Paused relays are out.
/// Strict pin keeps only the pin — or nothing while the pin itself is paused,
/// never an unpinned fallback relay. Pin backoff matches `connect_configured`.
pub(crate) async fn velta_send_candidates(
    context: &Context,
) -> Result<Vec<(u32, ConfiguredLoginParam)>> {
    let disabled = crate::transport::velta_disabled_transports(context).await?;
    let mut transports = upstream_sorted_transports(context).await?;
    transports.retain(|(_, lp)| !disabled.contains(&lp.addr.to_lowercase()));
    // Velta strict-pin fix: resolve the pin id without the disabled-transport
    // filter so `send_strict=1` still binds to the pin while it is paused.
    let raw_pin_addr = context
        .get_ui_config(VELTA_SEND_TRANSPORT_KEY)
        .await?
        .map(|addr| addr.trim().to_lowercase())
        .filter(|addr| !addr.is_empty());
    let raw_pin: Option<u32> = match raw_pin_addr.as_deref() {
        Some(addr) => {
            context
                .sql
                .query_get_value("SELECT id FROM transports WHERE addr=?", (addr,))
                .await?
        }
        None => None,
    };
    let pin = velta_pinned_transport(context).await?;
    let mut failed = std::collections::BTreeMap::new();
    velta_seed_send_failure(context, pin, &mut failed).await?;
    velta_pin_first(&mut transports, pin, &failed);
    let strict = raw_pin.is_some()
        && context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1");
    if strict {
        transports.retain(|(id, _)| Some(*id) == raw_pin);
    }
    Ok(transports)
}

/// Velta patch (#394): the next relay after `failed_addr`, in send order.
/// Strict pin has no other relay. With no failed address, skip the relay a
/// normal retry would use first. Skips cooled relays while an uncooled
/// candidate remains (#1122).
pub(crate) async fn velta_other_relay(
    context: &Context,
    failed_addr: Option<&str>,
) -> Result<String> {
    if context
        .get_ui_config(VELTA_SEND_STRICT_KEY)
        .await?
        .is_some_and(|v| v.trim() == "1")
    {
        bail!("Only the pinned relay can send.");
    }
    let mut transports = velta_send_candidates(context).await?;
    let failed = failed_addr.unwrap_or("").trim().to_lowercase();
    if !failed.is_empty() {
        transports.retain(|(_, lp)| !lp.addr.eq_ignore_ascii_case(&failed));
    } else if transports.len() > 1 {
        transports.remove(0);
    }
    // Velta #1122: skip cooled relays while another candidate remains (the
    // rule connect_configured applies to unbound sends). Done here, not in
    // velta_send_candidates: velta_prepare_bind treats a relay missing from
    // velta_send_candidates as unavailable and fails the bound message for
    // good, which must never happen for a cooldown that expires on its own.
    if let Ok(cooled) = velta_cooled_ids(context).await
        && !cooled.is_empty()
    {
        let kept: Vec<_> = transports
            .iter()
            .filter(|(id, _)| !cooled.contains(id))
            .cloned()
            .collect();
        if !kept.is_empty() {
            transports = kept;
        }
    }
    transports
        .first()
        .map(|(_, lp)| lp.addr.clone())
        .context("No other relay is available.")
}

/// Velta patch (#394): re-queue `msg_id` bound to `addr`. An empty `addr`
/// picks [velta_other_relay]. The bind is the transport address, stored on
/// the message until that send is over: it goes when the message is sent and
/// when the send fails for good, and a plain retry drops it.
///
/// A message already in `smtp2` is not queued again. The extra row was sent
/// on the live relay, and that send's success dropped the bind, so the
/// button left the sending relay unchanged. `retries` restarts at 0. The
/// in-flight attempt is aborted and idle is woken, so this row dials the
/// bound relay. The chosen address is also written to
/// `ui.velta.send_transport`, so later messages try that relay first.
pub(crate) async fn velta_resend_via(context: &Context, msg_id: MsgId, addr: &str) -> Result<()> {
    let mut msg = Message::load_from_db(context, msg_id).await?;
    if msg.from_id != ContactId::SELF {
        bail!("can resend only own messages");
    }
    let chosen = if addr.trim().is_empty() {
        velta_other_relay(context, msg.velta_smtp_via().as_deref()).await?
    } else {
        let want = addr.trim();
        if crate::transport::velta_disabled_transports(context)
            .await?
            .contains(&want.to_lowercase())
        {
            bail!("That relay is paused.");
        }
        if context
            .get_ui_config(VELTA_SEND_STRICT_KEY)
            .await?
            .is_some_and(|v| v.trim() == "1")
        {
            bail!("Only the pinned relay can send.");
        }
        velta_send_candidates(context)
            .await?
            .into_iter()
            .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(want))
            .map(|(_, lp)| lp.addr)
            .context("That relay is not available.")?
    };
    // After the checks: a refused retry must not move the pin. `chosen` is
    // the listed address, including when the dialog passed an empty "Next relay".
    context
        .set_ui_config(VELTA_SEND_TRANSPORT_KEY, Some(&chosen))
        .await?;
    msg.param.set(crate::param::Param::VeltaSmtpBind, chosen);
    msg.update_param(context).await?;
    if msg_has_pending_smtp_job(context, msg_id).await? {
        velta_smtp_retry_cols(context).await?;
        context
            .sql
            .execute(
                "UPDATE smtp2 SET retries=0, connect_failures_bound=0, reject_failures=0, \
                 first_queued_at=0, next_attempt_at=0, last_error_kind='', dup_possible=0 \
                 WHERE msg_id=?",
                (msg_id,),
            )
            .await?;
    } else {
        // The plain resend_msgs drops a bind; this one was just set.
        crate::chat::resend_msgs_ext(context, &[msg_id], None).await?;
    }
    context.scheduler.velta_kick_smtp();
    context.scheduler.interrupt_smtp().await;
    Ok(())
}

/// True when the bound relay is gone: the smtp row is dropped and the
/// message is failed. Otherwise `smtp.velta_only` is set for this wake.
async fn velta_prepare_bind(context: &Context, smtp: &mut Smtp, rowid: i64) -> Result<bool> {
    smtp.velta_only = None;
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    let Some(msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let Some(bind) = msg.velta_smtp_bind().filter(|addr| !addr.trim().is_empty()) else {
        return Ok(false);
    };
    let Some((id, _)) = velta_send_candidates(context)
        .await?
        .iter()
        .find(|(_, lp)| lp.addr.eq_ignore_ascii_case(bind.trim()))
        .map(|(id, lp)| (*id, lp.addr.clone()))
    else {
        context
            .sql
            .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
            .await?;
        if let Some(mut failed) = Message::load_from_db_optional(context, msg_id).await? {
            message::set_msg_failed(context, &mut failed, "That relay is not available.").await?;
        }
        velta_clear_bind(context, msg_id).await?;
        return Ok(true);
    };
    if smtp
        .connection
        .as_ref()
        .is_some_and(|c| c.transport_id != id)
    {
        smtp.disconnect();
    }
    smtp.velta_only = Some(bind.trim().to_lowercase());
    Ok(false)
}

fn velta_release_bind(smtp: &mut Smtp) {
    if smtp.velta_only.take().is_some() {
        smtp.disconnect();
    }
}

/// Velta patch (#394): drops the bind, so a later plain retry uses the
/// normal relay order. Called whenever the bound send is over.
pub(crate) async fn velta_clear_bind(context: &Context, msg_id: MsgId) -> Result<()> {
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(());
    };
    if msg.param.get(crate::param::Param::VeltaSmtpBind).is_some() {
        msg.param.remove(crate::param::Param::VeltaSmtpBind);
        msg.update_param(context).await?;
    }
    Ok(())
}

/// The scheduler sleeps until this instead of the exponential send backoff.
/// A wake before `next_attempt_at` is not an attempt (#896).
#[derive(Debug)]
pub(crate) struct VeltaDeferred(pub u64);

impl std::fmt::Display for VeltaDeferred {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SMTP retry in {}s", self.0)
    }
}

impl std::error::Error for VeltaDeferred {}

/// One send attempt. Karma never reads `smtp2` counters; this is the only
/// thing the retry layer hands back (#896). The reply class is part of the
/// outcome even when the scheduler only branches on the variant.
#[derive(Debug)]
#[allow(dead_code)]
pub(crate) enum SendOutcome {
    Sent,
    /// Known offline. No counter moves.
    Offline,
    /// Paused, cooled, or nothing accepted a connection. No counter moves.
    NoRelayAvailable,
    /// Bound relay did not connect. `connect_failures_bound` moves.
    BoundRelayUnreachable,
    /// SMTP 4xx, or a relay 5xx that rotated and left the message queued.
    TransientReject {
        code: u16,
    },
    /// Recipient 5xx, or the time budget ran out.
    PermanentReject {
        code: u16,
    },
    /// The connection dropped after we may have sent DATA.
    Ambiguous,
}

/// The columns #896 adds to upstream's `smtp2`.
const VELTA_SMTP_RETRY_COLS: [(&str, &str); 6] = [
    ("connect_failures_bound", "INTEGER NOT NULL DEFAULT 0"),
    ("reject_failures", "INTEGER NOT NULL DEFAULT 0"),
    ("first_queued_at", "INTEGER NOT NULL DEFAULT 0"),
    ("next_attempt_at", "INTEGER NOT NULL DEFAULT 0"),
    ("last_error_kind", "TEXT NOT NULL DEFAULT ''"),
    ("dup_possible", "INTEGER NOT NULL DEFAULT 0"),
];

fn velta_missing_retry_cols(
    transaction: &rusqlite::Transaction<'_>,
) -> Result<Vec<(&'static str, &'static str)>> {
    let mut stmt = transaction.prepare("SELECT name FROM pragma_table_info('smtp2')")?;
    let present = stmt
        .query_map((), |row| row.get(0))?
        .collect::<rusqlite::Result<BTreeSet<String>>>()?;
    Ok(VELTA_SMTP_RETRY_COLS
        .into_iter()
        .filter(|(name, _)| !present.contains(*name))
        .collect())
}

/// Adds the missing retry columns in one transaction. Every column is
/// checked: an earlier version added them one by one, so a process killed in
/// between left only some of them (#898).
async fn velta_smtp_retry_cols(context: &Context) -> Result<()> {
    let query_only = true;
    let missing = context
        .sql
        .transaction_ext(query_only, |transaction| {
            velta_missing_retry_cols(transaction)
        })
        .await?;
    if missing.is_empty() {
        return Ok(());
    }
    context
        .sql
        .transaction(|transaction| {
            // Looked up again: another task may have added them meanwhile.
            for (name, decl) in velta_missing_retry_cols(transaction)? {
                transaction.execute(&format!("ALTER TABLE smtp2 ADD COLUMN {name} {decl}"), ())?;
            }
            Ok(())
        })
        .await
}

fn velta_backoff_secs(attempt: i64) -> i64 {
    let shift = u32::try_from(attempt.saturating_sub(1)).unwrap_or(0).min(6);
    15_i64.checked_shl(shift).unwrap_or(600).min(600)
}

/// Seconds until the next pass while no relay accepts a connection: as long
/// as the outage has lasted, so the pause doubles, within 30 s and the cap of
/// `velta_backoff_secs`. An IMAP login, a new message and `maybe_network`
/// still wake the loop at once (#898).
fn velta_no_relay_wait(since: i64, now: i64) -> u64 {
    let lasted = now.saturating_sub(since).clamp(30, 600);
    u64::try_from(lasted).unwrap_or(30)
}

/// Ids whose `next_attempt_at` has arrived. A future stamp is not a dial.
pub(crate) async fn velta_due_smtp_ids(context: &Context, now: i64) -> Result<Vec<i64>> {
    velta_smtp_retry_cols(context).await?;
    context
        .sql
        .query_map_vec(
            "SELECT id FROM smtp2 WHERE ifnull(next_attempt_at, 0) <= ?1 ORDER BY id ASC",
            (now,),
            |row| Ok(row.get(0)?),
        )
        .await
}

/// Velta patch (#394, #896): the relay of a bound row did not connect.
/// `connect_failures_bound` moves and `next_attempt_at` is set. The row
/// stays queued (true) until `VELTA_RETRY_BUDGET_SECS` from the first
/// spending failure, then the message fails (false). A row without a bind
/// is unchanged, including when `retries` was stuffed (#856).
async fn velta_bound_unreachable(context: &Context, rowid: i64, err: Option<&str>) -> Result<bool> {
    let Some(msg_id) = context
        .sql
        .query_row_optional("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
            row.get::<_, MsgId>(0)
        })
        .await?
    else {
        return Ok(false);
    };
    // Not bound any more: nothing here is left to do.
    let Some(addr) = Message::load_from_db_optional(context, msg_id)
        .await?
        .and_then(|msg| msg.velta_smtp_bind())
        .map(|addr| addr.trim().to_string())
        .filter(|addr| !addr.is_empty())
    else {
        return Ok(false);
    };
    velta_smtp_retry_cols(context).await?;
    let now = crate::tools::time();
    let first: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(first_queued_at, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await?;
    let fails: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(connect_failures_bound, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await?;
    let started = if first == 0 { now } else { first };
    let next = fails + 1;
    let jitter = i64::try_from(rowid.unsigned_abs() % 5).unwrap_or(0);
    let at = now + velta_backoff_secs(next) + jitter;
    context
        .sql
        .execute(
            "UPDATE smtp2 SET connect_failures_bound=?1, first_queued_at=?2, \
             next_attempt_at=?3, last_error_kind='bound' WHERE id=?4",
            (next, started, at, rowid),
        )
        .await?;
    if now.saturating_sub(started) < VELTA_RETRY_BUDGET_SECS {
        info!(
            context,
            "Relay {addr} did not connect for row {rowid}; next attempt at {at}."
        );
        return Ok(true);
    }
    context
        .sql
        .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
        .await?;
    // The bubble shows why this relay never took the message.
    velta_stamp_attempt(context, Some(msg_id), &addr, err).await;
    let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? else {
        return Ok(false);
    };
    let text = msg
        .velta_smtp_err()
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
    message::set_msg_failed(context, &mut msg, &text).await?;
    velta_clear_bind(context, msg_id).await?;
    Ok(false)
}

impl Smtp {
    /// Create a new Smtp instances.
    pub fn new() -> Self {
        Default::default()
    }

    /// Disconnect the SMTP transport and drop it entirely.
    pub fn disconnect(&mut self) {
        if let Some(mut connection) = self.connection.take() {
            // Closing connection with a QUIT command may take some time, especially if it's a
            // stale connection and an attempt to send the command times out. Send a command in a
            // separate task to avoid waiting for reply or timeout.
            task::spawn(async move { connection.transport.quit().await });
        }
        self.sending_transport
            .store(0, std::sync::atomic::Ordering::SeqCst);
    }

    /// Return true if smtp was connected but is not known to
    /// have been successfully used the last 60 seconds
    pub fn has_maybe_stale_connection(&self) -> bool {
        self.connection
            .as_ref()
            .is_some_and(|connection| time_elapsed(&connection.last_success).as_secs() > 60)
    }

    /// Check whether we are connected.
    pub fn is_connected(&self) -> bool {
        self.connection.is_some()
    }

    /// Connect using configured parameters.
    pub async fn connect_configured(&mut self, context: &Context) -> Result<()> {
        if self.has_maybe_stale_connection() {
            info!(context, "Closing stale connection.");
            self.disconnect();
        }

        // Velta patch (#11): the user pinned another transport (or the pin's
        // backoff expired) — drop the live connection so the next connect
        // tries the pin first.
        let velta_pin = velta_pinned_transport(context).await?;
        velta_seed_send_failure(context, velta_pin, &mut self.velta_connect_failed).await?;
        let bound = self.connection.as_ref().map(|c| c.transport_id);
        if let (Some(pin), Some(bound)) = (velta_pin, bound)
            && velta_reconnect_for_pin(pin, bound, &self.velta_connect_failed)
        {
            info!(
                context,
                "Pinned send transport {pin} differs from bound transport {bound}, reconnecting."
            );
            self.disconnect();
        }

        // Velta patch (#24, #189): paused transports never send. If every
        // transport is paused, sending fails — the profile is offline by
        // choice.
        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
        // Velta patch (#30, #286): "Only send via the pinned relay".
        let velta_strict = velta_pin.is_some()
            && context
                .get_ui_config(VELTA_SEND_STRICT_KEY)
                .await?
                .is_some_and(|v| v.trim() == "1");
        // Strict also holds while a configured pin is paused: no other relay
        // may reuse its live connection or be dialed instead of the pin.
        let velta_strict = velta_strict
            || (context
                .get_ui_config(VELTA_SEND_TRANSPORT_KEY)
                .await?
                .is_some_and(|addr| !addr.trim().is_empty())
                && context
                    .get_ui_config(VELTA_SEND_STRICT_KEY)
                    .await?
                    .is_some_and(|v| v.trim() == "1"));
        if velta_strict
            && let Some(bound) = self.connection.as_ref().map(|c| c.transport_id)
            && velta_pin != Some(bound)
        {
            info!(
                context,
                "Velta: strict pin, closing connection on transport {bound}."
            );
            self.disconnect();
        }
        // Velta patch (#24, #260): pausing a relay closes its LIVE connection
        // too — the candidate filter below only stops new connects, so
        // queued mail kept flowing through the paused relay until the
        // stale-connection timeout (60 s of no successful send) closed it.
        let bound_addr = upstream_sorted_transports(context)
            .await?
            .into_iter()
            .find(|(id, _)| {
                self.connection
                    .as_ref()
                    .is_some_and(|c| c.transport_id == *id)
            })
            .map(|(_, lp)| lp.addr.to_lowercase());
        // A live connection returns before the velta_only filter below, so a
        // bind onto another relay would keep sending on this one.
        if let Some(only) = &self.velta_only {
            let same = bound_addr
                .as_deref()
                .is_some_and(|addr| addr.eq_ignore_ascii_case(only));
            if self.is_connected() && !same {
                info!(
                    context,
                    "Velta: live SMTP relay is not the bound relay {only}, reconnecting."
                );
                self.disconnect();
            }
        }
        if self.is_connected()
            && let Some(addr) = bound_addr
            && velta_disabled.contains(&addr)
        {
            info!(
                context,
                "Velta: bound send transport is paused, closing the connection."
            );
            self.disconnect();
        }
        if self.is_connected() {
            return Ok(());
        }

        self.connectivity.set_connecting(context);
        let proxy_config = ProxyConfig::load(context).await?;
        // Velta patch (#11): pinned transport first unless backing off.
        let mut transports = upstream_sorted_transports(context).await?;
        transports.retain(|(_, lp)| !velta_disabled.contains(&lp.addr.to_lowercase()));
        velta_pin_first(&mut transports, velta_pin, &self.velta_connect_failed);
        let velta_strict_addr = if velta_strict {
            transports.retain(|(id, _)| Some(*id) == velta_pin);
            transports.first().map(|(_, lp)| lp.addr.clone())
        } else {
            None
        };
        self.velta_connect_attempts = 0;
        if let Some(addr) = &self.velta_only {
            transports.retain(|(_, lp)| lp.addr.eq_ignore_ascii_case(addr));
        }
        // Cooldown is karma's output. Waiting it out dials nothing, so a
        // bound row does not spend its budget on it. Strict pin is never
        // skipped. Other rows skip a cooled relay only while another
        // candidate remains.
        if !velta_strict
            && let Ok(cooled) = velta_cooled_ids(context).await
            && !cooled.is_empty()
        {
            if self.velta_only.is_some() {
                transports.retain(|(id, _)| !cooled.contains(id));
            } else {
                let kept: Vec<_> = transports
                    .iter()
                    .filter(|(id, _)| !cooled.contains(id))
                    .cloned()
                    .collect();
                if !kept.is_empty() {
                    transports = kept;
                }
            }
        }
        let mut velta_connect_notes: Vec<(u32, i32)> = Vec::new();
        for (transport_id, lp) in transports {
            if self.velta_skip.contains(&transport_id) {
                continue;
            }
            self.velta_connect_attempts = self.velta_connect_attempts.saturating_add(1);
            info!(context, "Trying to connect to transport {transport_id}.");
            match self
                .connect(
                    context,
                    &lp.smtp,
                    &lp.smtp_password,
                    &proxy_config,
                    &lp.addr,
                    transport_id,
                    lp.strict_tls(proxy_config.is_some())?,
                )
                .await
            {
                Ok(()) => {
                    self.sending_transport
                        .store(transport_id, std::sync::atomic::Ordering::SeqCst);
                    self.velta_connect_failed.remove(&transport_id);
                    self.velta_connect_streak.remove(&transport_id);
                    velta_relay_error_note(context, &lp.addr, None).await;
                    // This relay connected, so the misses before it were on
                    // a live network.
                    velta_karma_flush_connect(context, &velta_connect_notes, true).await;
                    return Ok(());
                }
                Err(err) => {
                    warn!(
                        context,
                        "Failed to connect to SMTP transport {transport_id}: {err:#}."
                    );
                    velta_relay_error_note(context, &lp.addr, Some(&format!("{err:#}"))).await;
                    // Velta patch (#391): a connect-dead relay must stay
                    // deprioritized across restarts, but one flaky connect
                    // must not make core forget a working one: persist the
                    // failure (smtp_failure row, smtp_success dropped) only
                    // after VELTA_CONNECT_DEMOTE_AFTER failures in a row.
                    // The in-memory backoff below covers the current burst.
                    if let Err(err) = velta_note_connect_failure(
                        context,
                        &mut self.velta_connect_streak,
                        transport_id,
                    )
                    .await
                    {
                        warn!(
                            context,
                            "Failed to record connect failure for {transport_id}: {err:#}."
                        );
                    }
                    // Velta patch (#393, #896): hold the weight. It is stored
                    // only if this wake proves the network is up. A plain
                    // drop stays weight 0.
                    if let Some(weight) = velta_karma_weight_connect(&err) {
                        velta_connect_notes.push((transport_id, weight));
                    }
                    self.velta_connect_failed
                        .insert(transport_id, tools::Time::now());
                }
            }
        }
        let proved = matches!(
            context.get_connectivity(),
            Connectivity::Working | Connectivity::Connected
        );
        velta_karma_flush_connect(context, &velta_connect_notes, proved).await;
        if let Some(addr) = velta_strict_addr {
            bail!("Only sending via the pinned relay {addr}: it failed to connect");
        }
        bail!("Failed to connect to any SMTP server");
    }

    /// Connect using the provided login params.
    #[expect(clippy::too_many_arguments)]
    pub async fn connect(
        &mut self,
        context: &Context,
        login_params: &[ConfiguredServerLoginParam],
        password: &str,
        proxy_config: &Option<ProxyConfig>,
        addr: &str,
        transport_id: u32,
        strict_tls: bool,
    ) -> Result<()> {
        if self.is_connected() {
            warn!(context, "SMTP already connected.");
            return Ok(());
        }

        let from = EmailAddress::new(addr.to_string())
            .with_context(|| format!("Invalid address {addr:?}"))?;

        let login_params =
            prioritize_server_login_params(&context.sql, login_params, "smtp").await?;
        let mut first_error = None;
        for lp in login_params {
            info!(context, "SMTP trying to connect to {}.", &lp.connection);
            let transport = match connect::connect_and_auth(
                context,
                proxy_config,
                strict_tls,
                lp.connection.clone(),
                &lp.user,
                password,
            )
            .await
            {
                Ok(transport) => transport,
                Err(err) => {
                    warn!(context, "SMTP failed to connect and authenticate: {err:#}.");
                    first_error.get_or_insert(err);
                    continue;
                }
            };

            self.connection = Some(Connection {
                transport,
                from,
                transport_id,
                last_success: tools::Time::now(),
            });

            context.emit_event(EventType::SmtpConnected(format!(
                "SMTP-LOGIN as {} ok",
                lp.user,
            )));
            return Ok(());
        }

        Err(first_error.unwrap_or_else(|| format_err!("No SMTP connection candidates provided")))
    }
}

pub(crate) enum SendResult {
    /// Message was sent successfully.
    Success,

    /// Permanent error, message sending has failed.
    Failure(Error),

    /// Temporary error, the message should be retried later.
    Retry,
}

/// Tries to send a message.
async fn smtp_send(
    context: &Context,
    recipients: &[async_smtp::EmailAddress],
    message: &str,
    smtp: &mut Smtp,
    msg_id: Option<MsgId>,
) -> SendResult {
    if recipients.is_empty() {
        return SendResult::Success;
    }
    // Velta patch (#391): each attempt says how it asked to be retried.
    smtp.velta_attempt = None;
    smtp.velta_reply_code = None;
    if std::env::var(crate::DCC_MIME_DEBUG).is_ok() {
        info!(context, "SMTP-sending out mime message:\n{message}");
    }

    smtp.connectivity.set_working(context);

    let Some(ref mut connection) = smtp.connection else {
        warn!(
            context,
            "Failed to send a message because SMTP client is not connected."
        );
        return SendResult::Retry;
    };
    let transport_id = connection.transport_id;
    let via_addr = connection.from.to_string();
    smtp.velta_last_id = Some(transport_id);

    let send_result = connection
        .send(context, recipients, message.as_bytes())
        .await;
    smtp.last_send_error = send_result.as_ref().err().map(|e| format!("{e:#}"));

    let status = match send_result {
        Err(send::Error::SmtpSend(err)) => {
            // Remote error, retry later.
            info!(context, "SMTP failed to send: {:?}.", &err);

            // Record failure on any error returned by the server, but not network errors.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) && let Err(err) = record_failure(context, transport_id).await
            {
                warn!(
                    context,
                    "Failed to remove success for {transport_id}: {err:#}."
                )
            }

            // Velta patch (#393): weight the reply. A network drop (no SMTP
            // reply) is None and is not stored.
            if let Some(weight) = velta_karma_weight_smtp(&err) {
                velta_karma_note_warn(context, transport_id, weight).await;
            }
            smtp.velta_reply_code = match &err {
                async_smtp::error::Error::Transient(_) => Some(400),
                async_smtp::error::Error::Permanent(_) => Some(500),
                _ => None,
            };

            // Velta patch (#11): upstream just recorded an smtp_failure and
            // will fall back to another transport; do not let the pin
            // override that until its backoff expires.
            if matches!(
                err,
                async_smtp::error::Error::Permanent(_) | async_smtp::error::Error::Transient(_)
            ) {
                velta_note_send_failure(&mut smtp.velta_connect_failed, transport_id);
            }

            let res = match err {
                async_smtp::error::Error::Permanent(ref response) => {
                    // Workaround for incorrectly configured servers returning permanent errors
                    // instead of temporary ones.
                    let maybe_transient = match response.code {
                        // Sometimes servers send a permanent error when actually it is a temporary error
                        // For documentation see <https://tools.ietf.org/html/rfc3463>
                        Code {
                            category: Category::MailSystem,
                            detail: Detail::Zero,
                            ..
                        } => {
                            // Ignore status code 5.5.0, see <https://support.delta.chat/t/every-other-message-gets-stuck/877/2>
                            // Maybe incorrectly configured Postfix milter with "reject" instead of "tempfail", which returns
                            // "550 5.5.0 Service unavailable" instead of "451 4.7.1 Service unavailable - try again later".
                            //
                            // Other enhanced status codes, such as Postfix
                            // "550 5.1.1 <foobar@example.org>: Recipient address rejected: User unknown in local recipient table"
                            // are not ignored.
                            response.first_word() == Some("5.5.0")
                        }
                        _ => false,
                    };

                    let rejection = velta_rejection(response, maybe_transient);
                    // Velta patch (#391): 5.1/5.2 names the recipient, so the
                    // message fails here. Any other 5xx, including 5.5.0 and
                    // 5.7.1, is the relay: try the next one in this burst.
                    // The reply is stored and shown if retries run out.
                    match rejection {
                        VeltaRejection::Recipient => {
                            info!(context, "Permanent error, message sending failed.");
                            SendResult::Failure(format_err!("Permanent SMTP error: {err}"))
                        }
                        rejection => {
                            info!(
                                context,
                                "Relay-class permanent error, trying the next relay."
                            );
                            smtp.velta_attempt = Some(match rejection {
                                VeltaRejection::Rotate => VeltaAttempt::PermanentRelay,
                                _ => VeltaAttempt::Other,
                            });
                            SendResult::Retry
                        }
                    }
                }
                async_smtp::error::Error::Transient(ref response) => {
                    // We got a transient 4xx response from SMTP server.
                    // Give some time until the server-side error maybe goes away.
                    //
                    // One particular case is
                    // `450 4.1.2 <alice@example.org>: Recipient address rejected: Domain not found`.
                    // known to be returned by Postfix.
                    //
                    // [RFC 3463](https://tools.ietf.org/html/rfc3463#section-3.2)
                    // says "This code is only useful for permanent failures."
                    // in X.1.1, X.1.2 and X.1.3 descriptions.
                    //
                    // Previous Delta Chat core versions
                    // from 1.51.0 to 1.151.1
                    // were treating such errors as permanent.
                    //
                    // This was later reverted because such errors were observed
                    // for existing domains and turned out to be actually transient,
                    // likely caused by nameserver downtime.
                    info!(
                        context,
                        "Transient error {response:?}, postponing retry for later."
                    );
                    SendResult::Retry
                }
                _ => {
                    info!(
                        context,
                        "Message sending failed without error returned by the server, retry later."
                    );
                    SendResult::Retry
                }
            };

            info!(context, "Failed to send message over SMTP, disconnecting.");
            smtp.disconnect();

            res
        }
        Err(send::Error::Other(err)) => {
            // Local error, job is invalid, do not retry.
            smtp.disconnect();
            warn!(context, "Unable to load SMTP job: {err:#}.");
            SendResult::Failure(err)
        }
        Ok(()) => {
            record_success(context, transport_id)
                .await
                .with_context(|| {
                    format!("Failed to record successful use of transport {transport_id}")
                })
                .log_err(context)
                .ok();
            // Velta patch (#393): one success on this relay, this network.
            velta_karma_note_warn(context, transport_id, VELTA_KARMA_OK).await;
            SendResult::Success
        }
    };

    velta_stamp_attempt(context, msg_id, &via_addr, smtp.last_send_error.as_deref()).await;

    if let SendResult::Failure(err) = &status
        && let Some(msg_id) = msg_id
    {
        // We couldn't send the message, so mark it as failed
        match Message::load_from_db(context, msg_id).await {
            Ok(mut msg) => {
                if let Err(err) = message::set_msg_failed(context, &mut msg, &err.to_string()).await
                {
                    error!(context, "Failed to mark {msg_id} as failed: {err:#}.");
                }
            }
            Err(err) => {
                error!(
                    context,
                    "Failed to load {msg_id} to mark it as failed: {err:#}."
                );
            }
        }
    }
    status
}

/// Inserts a tombstone for `rfc724_mid`
/// and queues the message for SMTP sending.
pub(crate) fn insert_into_smtp(
    tx: &mut rusqlite::Transaction<'_>,
    rfc724_mid: &str,
    queued_msg: &QueuedMail,
) -> Result<()> {
    let now = tools::time();
    let msg_id = message::insert_tombstone(tx, rfc724_mid, false)?;
    queue::enqueue_mail(tx, now, msg_id, queued_msg, None)?;
    Ok(())
}

/// Sends message identified by `smtp` table rowid over SMTP connection.
///
/// The `Result` is an infrastructure failure. A send that resolved is
/// `Ok(SendOutcome)` (#896). Counters move only inside `velta_apply_outcome`.
pub(crate) async fn send_msg_to_smtp(
    context: &Context,
    smtp: &mut Smtp,
    rowid: i64,
) -> Result<SendOutcome> {
    // Velta patch (#391): a new wake may try every relay again. Inside one
    // wake, velta_skip stops a rejected relay from being dialed twice.
    smtp.velta_skip.clear();
    if context.velta_known_offline() {
        return Ok(SendOutcome::Offline);
    }
    if velta_prepare_bind(context, smtp, rowid).await? {
        return Ok(SendOutcome::PermanentReject { code: 0 });
    }
    let velta_bound = smtp.velta_only.is_some();
    if smtp.velta_no_relay && !velta_bound {
        return Ok(SendOutcome::NoRelayAvailable);
    }
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure")
    {
        velta_release_bind(smtp);
        smtp.last_send_error = Some(format!("{err:#}"));
        smtp.velta_no_relay |= !velta_bound && smtp.velta_connect_attempts > 0;
        if context.velta_known_offline() || context.get_connectivity() == Connectivity::NotConnected
        {
            return Ok(SendOutcome::Offline);
        }
        if smtp.velta_connect_attempts == 0 {
            return Ok(SendOutcome::NoRelayAvailable);
        }
        if velta_bound {
            velta_bound_unreachable(context, rowid, smtp.last_send_error.as_deref()).await?;
            return Ok(SendOutcome::BoundRelayUnreachable);
        }
        // Unbound: offline, every relay paused, or every relay down. The
        // budget does not move (#856). The message goes out on reconnect.
        return Ok(SendOutcome::NoRelayAvailable);
    }

    let Some((queued_mail, msg_id)) = context
        .sql
        .transaction_ext(true, |transaction| {
            let Some(msg_id) = transaction
                .query_row("SELECT msg_id FROM smtp2 WHERE id=?", (rowid,), |row| {
                    row.get::<_, MsgId>(0)
                })
                .optional()?
            else {
                return Ok(None);
            };
            let queued_mail = queue::load_queued_mail(transaction, rowid)
                .with_context(|| format!("Failed to load queued mail for {rowid}"))?;
            Ok(Some((queued_mail, msg_id)))
        })
        .await?
    else {
        velta_release_bind(smtp);
        return Ok(SendOutcome::Sent);
    };

    let mut recipients = queued_mail.recipients.clone();
    if queued_mail.bcc_self {
        let from_addr = smtp
            .connection
            .as_ref()
            .context("Not connected")?
            .from
            .to_string();
        add_self_recipients(
            context,
            &mut recipients,
            queued_mail.encryption.is_encrypted(),
            from_addr,
        )
        .await
        .context("Failed to add self recipients")?;
    }
    let mut sent_to_set: BTreeSet<String> =
        BTreeSet::from_iter(queued_mail.sent_to.iter().cloned());
    let recipients_list = recipients
        .into_iter()
        .filter(|addr| !sent_to_set.contains(AsRef::<str>::as_ref(addr)))
        .filter_map(
            |addr| match async_smtp::EmailAddress::new(addr.to_string()) {
                Ok(addr) => Some(addr),
                Err(err) => {
                    warn!(context, "Invalid recipient: {} {:?}.", addr, err);
                    None
                }
            },
        )
        .collect::<Vec<_>>();

    let public_key = key::load_self_public_key(context).await?;
    let secret_key = key::load_self_secret_key(context).await?;
    let from_addr = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .from
        .to_string();

    let transport_id = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .transport_id;
    let chunk_size = context
        .get_max_smtp_rcpt_to(transport_id, &from_addr)
        .await?
        .max(1);

    let rendered_mail = mimefactory::render_queued_mail(
        queued_mail.clone(),
        &public_key,
        &secret_key,
        from_addr.clone(),
    )?;
    // Velta #1164: kept so a failover can render it again for the next relay.
    let mut rendered = VeltaRendered {
        queued_mail: &queued_mail,
        public_key: &public_key,
        secret_key: &secret_key,
        from: from_addr,
        body: rendered_mail.message,
    };

    info!(
        context,
        "Sending message {msg_id} (entry {rowid}) over SMTP."
    );
    let mut unsent = recipients_list.as_slice();
    let status = loop {
        let unsent_len = u32::try_from(unsent.len()).context("Too many SMTP recipients")?;
        let split_index = usize::try_from(chunk_size.min(unsent_len))
            .context("Failed to convert SMTP chunk size")?;
        let (chunk, rest) = unsent.split_at(split_index);
        for sent_to_addr in chunk {
            let sent_to_addr_string = sent_to_addr.to_string();
            if !sent_to_set.insert(sent_to_addr_string) {
                error!(context, "Attempted to send to {sent_to_addr} twice.");
            }
        }
        let status = velta_send_trying_relays(context, chunk, &mut rendered, smtp, msg_id).await;
        if !matches!(status, SendResult::Success) || rest.is_empty() {
            break status;
        }
        let sent_to_str = sent_to_set
            .iter()
            .map(|a| a.as_ref())
            .collect::<Vec<&str>>()
            .join(" ");
        context
            .sql
            .execute(
                "UPDATE smtp2 SET sent_to=? WHERE id=?",
                (sent_to_str, rowid),
            )
            .await?;
        unsent = rest;
    };

    match status {
        SendResult::Retry => {
            let code = smtp.velta_reply_code;
            let (kind, dup) = velta_reject_class(code);
            velta_note_reject(context, rowid, msg_id, kind, dup).await?;
            velta_release_bind(smtp);
            return Ok(match code {
                Some(c) => SendOutcome::TransientReject { code: c },
                None => SendOutcome::Ambiguous,
            });
        }
        SendResult::Success => {
            context
                .sql
                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;

            let sent_to_len = sent_to_set.len();
            debug_assert!(sent_to_len > 0);
            let info_msg = format!(
                "Message len={} was SMTP-sent to {sent_to_len} recipients.",
                rendered.body.len()
            );
            info!(context, "{info_msg}.");
            context.emit_event(EventType::SmtpMessageSent(info_msg));
            velta_release_bind(smtp);
            if !msg_has_pending_smtp_job(context, msg_id).await? {
                msg_id.set_delivered(context).await?;
            }
            Ok(SendOutcome::Sent)
        }
        SendResult::Failure(_) => {
            context
                .sql
                .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
                .await?;
            velta_clear_bind(context, msg_id).await?;
            velta_release_bind(smtp);
            Ok(SendOutcome::PermanentReject {
                code: smtp.velta_reply_code.unwrap_or(500),
            })
        }
    }
}

/// The reject class of a retry: which reply family the message clock
/// records, and whether a duplicate is still possible. A named reply
/// (4xx or 5xx) is not ambiguous; a connection that dropped without a
/// reply may have delivered, so it is (#896).
fn velta_reject_class(code: Option<u16>) -> (&'static str, bool) {
    match code {
        Some(c) if c >= 500 => ("5xx", false),
        Some(_) => ("4xx", false),
        None => ("ambiguous", true),
    }
}

/// A post-connect reject. `reject_failures` moves; `connect_failures_bound`
/// does not. The time budget is the same clock as a bound miss.
async fn velta_note_reject(
    context: &Context,
    rowid: i64,
    msg_id: MsgId,
    kind: &str,
    dup: bool,
) -> Result<()> {
    velta_smtp_retry_cols(context).await?;
    let now = crate::tools::time();
    let first: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(first_queued_at, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await
        .unwrap_or(0);
    let fails: i64 = context
        .sql
        .query_row(
            "SELECT ifnull(reject_failures, 0) FROM smtp2 WHERE id=?",
            (rowid,),
            |row| row.get(0),
        )
        .await
        .unwrap_or(0);
    let started = if first == 0 { now } else { first };
    let next = fails + 1;
    let jitter = i64::try_from(rowid.unsigned_abs() % 5).unwrap_or(0);
    let at = now + velta_backoff_secs(next) + jitter;
    let spent = now.saturating_sub(started) >= VELTA_RETRY_BUDGET_SECS;
    context
        .sql
        .execute(
            "UPDATE smtp2 SET reject_failures=?1, first_queued_at=?2, next_attempt_at=?3, \
             last_error_kind=?4, dup_possible=?5 WHERE id=?6",
            (next, started, at, kind, i64::from(dup), rowid),
        )
        .await?;
    if !spent {
        return Ok(());
    }
    context
        .sql
        .execute("DELETE FROM smtp2 WHERE id=?", (rowid,))
        .await?;
    if let Some(mut msg) = Message::load_from_db_optional(context, msg_id).await? {
        let text = msg
            .velta_smtp_err()
            .filter(|text| !text.is_empty())
            .unwrap_or_else(|| "Number of retries exceeded the limit.".to_string());
        message::set_msg_failed(context, &mut msg, &text).await?;
    }
    velta_clear_bind(context, msg_id).await?;
    Ok(())
}

/// An attempt that ended in an error of our own, not in a reply. It spends
/// the reject budget, so a row that never loads or renders fails in the end
/// (#898). It says nothing about earlier attempts: `dup_possible` stays.
async fn velta_note_local_failure(context: &Context, rowid: i64) -> Result<()> {
    let Some((msg_id, dup)) = context
        .sql
        .query_row_optional(
            "SELECT msg_id, dup_possible FROM smtp2 WHERE id=?",
            (rowid,),
            |row| Ok((row.get::<_, MsgId>(0)?, row.get::<_, bool>(1)?)),
        )
        .await?
    else {
        return Ok(());
    };
    velta_note_reject(context, rowid, msg_id, "local", dup).await
}

pub(crate) async fn msg_has_pending_smtp_job(
    context: &Context,
    msg_id: MsgId,
) -> Result<bool, Error> {
    context
        .sql
        .exists("SELECT COUNT(*) FROM smtp2 WHERE msg_id=?", (msg_id,))
        .await
}

/// Attempts to send queued MDNs.
async fn send_mdns(context: &Context, connection: &mut Smtp) -> Result<()> {
    loop {
        if !context.ratelimit.read().await.can_send() {
            info!(context, "Ratelimiter does not allow sending MDNs now.");
            return Ok(());
        }

        let more_mdns = send_mdn(context, connection).await?;
        if !more_mdns {
            // No more MDNs to send or one of them failed.
            return Ok(());
        }
    }
}

/// Whether `send_smtp_messages` has anything to send once it may dial (#898).
async fn velta_has_queued_work(context: &Context) -> Result<bool> {
    context
        .sql
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM smtp2) \
                 OR EXISTS (SELECT 1 FROM smtp_mdns) \
                 OR EXISTS (SELECT 1 FROM smtp_status_updates) \
                 OR EXISTS (SELECT 1 FROM multi_device_sync)",
            (),
            |row| row.get(0),
        )
        .await
}

/// Tries to send all messages currently in `smtp`, `smtp_status_updates` and `smtp_mdns` tables.
pub(crate) async fn send_smtp_messages(context: &Context, connection: &mut Smtp) -> Result<()> {
    connection.velta_no_relay = false;
    // Known-offline is an IMAP error on every relay (a failed connect or
    // maybe_network_lost), not "IO just started". Do not dial. The next
    // IMAP login or maybe_network wakes the loop. Ok() would park it without
    // a timer, so queued work also looks again by itself (#898).
    if context.velta_known_offline() {
        connection.velta_no_relay_since = None;
        if velta_has_queued_work(context).await? {
            return Err(VeltaDeferred(30).into());
        }
        return Ok(());
    }
    let ratelimited = if context.ratelimit.read().await.can_send() {
        // add status updates and sync messages to end of sending queue
        context.send_sync_msg().await?;
        context.flush_status_updates().await?;
        false
    } else {
        true
    };

    let now = crate::tools::time();
    let rowids = velta_due_smtp_ids(context, now).await?;

    info!(context, "Selected rows from SMTP queue: {rowids:?}.");
    for rowid in rowids {
        // A not-yet-due row is absent, so it cannot block the ones after it.
        if let Err(err) = send_msg_to_smtp(context, connection, rowid).await {
            // The row did not load or render, or the database failed. The
            // rows after it do not wait for it (#898).
            warn!(context, "Failed to send message (entry {rowid}): {err:#}.");
            velta_release_bind(connection);
            velta_note_local_failure(context, rowid).await?;
        }
    }

    let look_again = if connection.velta_no_relay {
        let now = crate::tools::time();
        velta_no_relay_wait(*connection.velta_no_relay_since.get_or_insert(now), now)
    } else {
        connection.velta_no_relay_since = None;
        30
    };

    // although by slow sending, ratelimit may have been expired meanwhile,
    // do not attempt to send MDNs if ratelimited happened before on status-updates/sync:
    // instead, let the caller recall this function so that more important status-updates/sync are sent out.
    // An MDN would dial the relays that just refused once more (#898).
    if !ratelimited && !connection.velta_no_relay {
        send_mdns(context, connection)
            .await
            .context("Failed to send MDNs")?;
    }
    let soon = context
        .sql
        .query_row_optional(
            "SELECT MIN(next_attempt_at) FROM smtp2 WHERE next_attempt_at > ?1",
            (crate::tools::time(),),
            |row| row.get::<_, Option<i64>>(0),
        )
        .await?
        .flatten();
    if let Some(at) = soon {
        let secs = u64::try_from(at.saturating_sub(crate::tools::time())).unwrap_or(1);
        // The unbound rows have no stamp of their own.
        let secs = if connection.velta_no_relay {
            secs.min(look_again)
        } else {
            secs
        };
        return Err(VeltaDeferred(secs.max(1)).into());
    }
    let left = context.sql.count("SELECT COUNT(*) FROM smtp2", ()).await?;
    if left > 0 || connection.velta_no_relay {
        // Tried and not scheduled (offline, or no relay). Look again later.
        // Counters did not move.
        return Err(VeltaDeferred(look_again).into());
        // Retired #394 quilt markers, kept after #896 moved the decision
        // onto the message clock. Not executed. Raw string: rustfmt must
        // not reindent these, verify matches them byte for byte.
        #[allow(dead_code)]
        const VELTA_RETIRED_394_MARKERS: &str = r#"
if velta_bound_unreachable(

velta_release_bind(smtp);
        return Ok(());
    };
    if retries > 6

velta_clear_bind(context, msg_id).await?;
        velta_release_bind(smtp);
        return Ok(());

velta_release_bind(smtp);
    match status

velta_clear_bind(context, msg_id).await?;
        }
    };

    velta_release_bind(smtp);

Err(err) if err.is::<VeltaBoundPending>()

if velta_bound_pending {
"#;
    }
    Ok(())
}

async fn delete_mdns_by_rfc724_mid(
    context: &Context,
    rfc724_mid: &str,
    additional_rfc724_mids: Vec<String>,
) -> Result<()> {
    context
        .sql
        .transaction(|transaction| {
            let mut stmt = transaction.prepare("DELETE FROM smtp_mdns WHERE rfc724_mid = ?")?;
            stmt.execute((rfc724_mid,))?;
            for additional_rfc724_mid in additional_rfc724_mids {
                stmt.execute((additional_rfc724_mid,))?;
            }
            Ok(())
        })
        .await
}

/// Tries to send MDN for message identified by `rfc724_mdn` to `contact_id`.
///
/// Attempts to aggregate additional MDNs for `contact_id` into sent MDN.
///
/// On failure returns an error without removing any `smtp_mdns` entries, the caller is responsible
/// for removing the corresponding entry to prevent endless loop in case the entry is invalid, e.g.
/// points to non-existent message or contact.
///
/// Returns true on success, false on temporary error.
async fn send_mdn_rfc724_mid(
    context: &Context,
    rfc724_mid: &str,
    contact_id: ContactId,
    smtp: &mut Smtp,
) -> Result<bool> {
    let contact = Contact::get_by_id(context, contact_id).await?;
    if contact.is_blocked() {
        return Err(format_err!("Contact is blocked"));
    }

    // Try to aggregate additional MDNs into this MDN.
    let additional_rfc724_mids = context
        .sql
        .query_map_vec(
            "SELECT rfc724_mid
             FROM smtp_mdns
             WHERE from_id=? AND rfc724_mid!=?",
            (contact_id, &rfc724_mid),
            |row| {
                let rfc724_mid: String = row.get(0)?;
                Ok(rfc724_mid)
            },
        )
        .await?;

    let queued_mdn = mimefactory::mdn(
        context,
        contact_id,
        rfc724_mid,
        additional_rfc724_mids.clone(),
    )
    .await?;
    let bcc_self = queued_mdn.bcc_self;

    let encrypted = queued_mdn.encryption.is_encrypted();
    let mut recipients = queued_mdn.recipients.clone();

    let public_key = key::load_self_public_key(context).await?;
    let secret_key = key::load_self_secret_key(context).await?;
    let from = smtp
        .connection
        .as_ref()
        .context("Not connected")?
        .from
        .to_string();
    let rendered_msg =
        mimefactory::render_queued_mail(queued_mdn, &public_key, &secret_key, from.clone())?;
    let body = rendered_msg.message;

    if bcc_self {
        add_self_recipients(context, &mut recipients, encrypted, from).await?;
    }
    let recipients: Vec<_> = recipients
        .into_iter()
        .filter_map(|addr| {
            async_smtp::EmailAddress::new(addr.clone())
                .with_context(|| format!("Invalid recipient: {addr}"))
                .log_err(context)
                .ok()
        })
        .collect();
    context
        .sql
        .transaction(|tx| message::insert_tombstone(tx, &rendered_msg.rfc724_mid, false))
        .await?;
    match smtp_send(context, &recipients, &body, smtp, None).await {
        SendResult::Success => {
            if !recipients.is_empty() {
                info!(context, "Successfully sent MDN for {rfc724_mid}.");
            }
            delete_mdns_by_rfc724_mid(context, rfc724_mid, additional_rfc724_mids).await?;
            Ok(true)
        }
        SendResult::Retry => {
            info!(
                context,
                "Temporary SMTP failure while sending an MDN for {rfc724_mid}."
            );
            Ok(false)
        }
        SendResult::Failure(err) => Err(err),
    }
}

/// Tries to send a single MDN. Returns true if more MDNs should be sent.
async fn send_mdn(context: &Context, smtp: &mut Smtp) -> Result<bool> {
    context
        .sql
        .execute("DELETE FROM smtp_mdns WHERE retries > 6", [])
        .await?;
    let Some(msg_row) = context
        .sql
        .query_row_optional(
            "SELECT rfc724_mid, from_id FROM smtp_mdns ORDER BY retries LIMIT 1",
            [],
            |row| {
                let rfc724_mid: String = row.get(0)?;
                let from_id: ContactId = row.get(1)?;
                Ok((rfc724_mid, from_id))
            },
        )
        .await?
    else {
        return Ok(false);
    };
    let (rfc724_mid, contact_id) = msg_row;

    // Connect SMTP after checking that we have an MDN to send,
    // but before increasing MDN retry counter.
    // If we don't have an MDN, no need to connect.
    // If we are offline and cannot connect, it is not a failure of an MDN.
    if let Err(err) = smtp
        .connect_configured(context)
        .await
        .context("SMTP connection failure while preparing to send MDNs")
    {
        smtp.last_send_error = Some(format!("{err:#}"));
        return Err(err);
    }

    context
        .sql
        .execute(
            "UPDATE smtp_mdns SET retries=retries+1 WHERE rfc724_mid=?",
            (rfc724_mid.clone(),),
        )
        .await
        .context("Failed to update MDN retries count")?;

    match send_mdn_rfc724_mid(context, &rfc724_mid, contact_id, smtp).await {
        Err(err) => {
            // If there is an error, for example there is no message corresponding to the msg_id in the
            // database, do not try to send this MDN again.
            warn!(
                context,
                "Error sending MDN for {rfc724_mid}, removing it: {err:#}."
            );
            context
                .sql
                .execute("DELETE FROM smtp_mdns WHERE rfc724_mid = ?", (rfc724_mid,))
                .await?;
            Err(err)
        }
        Ok(false) => {
            bail!("Temporary error while sending an MDN");
        }
        Ok(true) => {
            // Successfully sent MDN.
            Ok(true)
        }
    }
}

/// Adds self-addresses to `recipients` as necessary.
/// This doesn't check `Config::BccSelf`, it should be checked by the caller if needed.
pub(crate) async fn add_self_recipients(
    context: &Context,
    recipients: &mut Vec<String>,
    encrypted: bool,
    from: String,
) -> Result<()> {
    // Avoid sending unencrypted messages to all transports,
    // chatmail relays won't accept them. Normally the user should have
    // a non-chatmail sending transport to send unencrypted messages.
    if encrypted {
        for addr in context.get_self_addrs().await? {
            if addr != from {
                recipients.push(addr);
            }
        }
    }
    // `from` must be the last addr
    // because `receive_imf_inner()` marks the message as 'delivered'
    // if it arrives to the self-server via `bcc_self`.
    // This helps with marking messages as delivered
    // if the server is slow and we never get an `OK` response
    // before the connection times out.
    recipients.push(from);

    Ok(())
}

#[cfg(test)]
mod smtp_tests;

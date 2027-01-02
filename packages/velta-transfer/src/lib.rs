//! LAN tap + 6-digit Short Authentication String (SAS) confirmation handoff
//! for transferring a Velta profile from a phone (Tauri / KMP Android) to
//! velta-cli / velta tui.
//!
//! Security model:
//! - The receiver broadcasts an unauthenticated UDP LAN beacon containing ONLY
//!   its ephemeral iroh NodeId, direct LAN addresses, and a sanitized device
//!   label. No secret or DCACCEPT token is ever broadcast.
//! - When the user taps the receiver on the phone, the phone connects to the
//!   receiver over iroh 0.35 QUIC (mutual TLS 1.3 with ephemeral Ed25519 keys).
//! - Both sides exchange 128-bit fresh random nonces and deterministically
//!   derive a 6-digit SAS from:
//!   SHA-256("velta-transfer-sas-v1\0" || receiver_node_id || sender_node_id || receiver_nonce || sender_nonce)
//!   (mod 1_000_000, formatted "NNN NNN").
//! - Neither side can choose a nonce that produces a code of its liking within
//!   one connection, which would take about a million hashes: the sender first
//!   commits to SHA-256("velta-transfer-commit-v1\0" || sender_nonce), the
//!   receiver sends its nonce, and only then does the sender reveal its own.
//!   An attacker between two honest devices has to fix its own nonce before it
//!   learns either honest one, so it cannot steer the code of that session.
//! - Commit-reveal alone does not stop grinding across connections: a LAN
//!   attacker posing as the sender learns the receiver's nonce from the
//!   Challenge, computes the code, and drops the connection without revealing
//!   whenever the code is not the one it wants, then tries again. The user
//!   never sees such an attempt. The receiver therefore counts every challenge
//!   that is not followed by a valid reveal, spaces out the challenges it
//!   issues, and after MAX_ABANDONED_CHALLENGES abandoned or failed challenges
//!   pauses new LAN challenge offers for a cooldown (with exponential backoff
//!   on repeated trips) and tells the host, which warns the user and resumes
//!   automatically when the cooldown expires. UDP beacons, the accept loop and
//!   the QR code keep working throughout. An attacker gets at most that many
//!   tries per cooldown window rather than per session: its guess rate stays
//!   bounded, while three dropped connections cannot permanently shut down
//!   receive for everyone.
//! - The 6-digit SAS is NEVER used as an encryption key; it authenticates the
//!   mutual-TLS channel against an active LAN MITM.
//! - Only after BOTH devices explicitly confirm the 6-digit code does the
//!   receiver hand over its DCACCEPT1:... URI over the encrypted QUIC stream.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, bail, Context, Result};
use data_encoding::HEXLOWER;
use iroh035::{Endpoint, NodeAddr, NodeId, RelayMode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::UdpSocket;
use tokio::sync::{mpsc, oneshot, watch, Semaphore};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// QUIC ALPN for the LAN tap + SAS confirmation handshake. The number is the
/// wire protocol version: a sender and a receiver with different numbers
/// never complete a connection.
pub const TRANSFER_ALPN: &[u8] = b"velta/transfer-pin/2";

/// Handshake frame version, checked on every frame.
const PROTOCOL_VERSION: u8 = 2;

/// UDP port for LAN receiver discovery beacons.
pub const BEACON_PORT: u16 = 41792;

/// IPv4 admin-scoped multicast group used alongside limited broadcast
/// so discovery still works on Wi-Fi routers that filter 255.255.255.255.
pub const BEACON_MULTICAST_V4: Ipv4Addr = Ipv4Addr::new(239, 255, 77, 77);

/// Beacon protocol magic string.
pub const BEACON_MAGIC: &str = "velta-transfer-v1";

/// Beacon broadcast interval.
pub const BEACON_INTERVAL: Duration = Duration::from_secs(1);

/// How long a discovered receiver stays visible after its last beacon.
pub const RECEIVER_TTL: Duration = Duration::from_secs(5);

/// Most receivers shown at once. Beacons are unauthenticated, so without a
/// cap any device on the LAN could flood the list.
pub const MAX_RECEIVERS: usize = 32;

/// Maximum wire frame size (bytes) for handshake JSON messages.
const MAX_FRAME_BYTES: usize = 8192;

/// Maximum UDP beacon packet size.
const MAX_BEACON_BYTES: usize = 1024;

/// Maximum device name length after sanitization.
const MAX_NAME_CHARS: usize = 48;

/// Maximum time a single handshake / confirmation may remain pending.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(120);

/// Maximum time for one handshake step (connect, challenge, reveal). A
/// sender that stalls before its nonce is verified must not hold the
/// receiver's single confirmation slot for the whole handshake window.
const HANDSHAKE_STEP_TIMEOUT: Duration = Duration::from_secs(15);

/// Cap on in-flight handshake tasks spawned by the accept loop (#966).
const MAX_CONCURRENT_HANDSHAKES: usize = 8;

/// Challenges sent to a peer but not followed by a valid reveal (the peer
/// dropped, stalled, or opened its commitment wrongly) after which the
/// receiver pauses new LAN challenges for a cooldown. Each one is a code a
/// sender saw without the user seeing anything, which is how a LAN attacker
/// would grind for a code.
pub const MAX_ABANDONED_CHALLENGES: u32 = 3;

/// Base cooldown pause after MAX_ABANDONED_CHALLENGES unfinished challenges.
/// Repeated trips without a completed reveal double it up to the max below.
const LAN_ABANDON_COOLDOWN_BASE: Duration = Duration::from_secs(60);

/// Upper bound for the escalating cooldown pause.
const LAN_ABANDON_COOLDOWN_MAX: Duration = Duration::from_secs(10 * 60);

/// Cooldown base used by a new ChallengeGuard (short in tests so pause ->
/// auto-resume runs fast; same name in both cfgs so non-test lib compiles).
#[cfg(not(test))]
const GUARD_COOLDOWN_BASE: Duration = LAN_ABANDON_COOLDOWN_BASE;
#[cfg(test)]
const GUARD_COOLDOWN_BASE: Duration = Duration::from_millis(1500);

/// Minimum spacing between two issued challenges. The first challenge of a
/// receive session goes out at once; later ones wait, so a burst of
/// connections cannot collect several codes faster than an abandoned one is
/// counted.
const CHALLENGE_MIN_INTERVAL: Duration = Duration::from_millis(500);

/// Why LAN challenge offers paused, for hosts to show the user. LAN receive
/// resumes automatically when the cooldown ends; QR code keeps working.
pub const LAN_STOPPED_TOO_MANY_ABANDONED: &str = "LAN receive paused: several devices disconnected after seeing the 6-digit code without finishing the handshake. This can be an attempt to match a code. New codes are paused briefly and resume automatically; you can keep using the QR code meanwhile.";

/// Shown by hosts when the cooldown ends and LAN challenges resume.
pub const LAN_RESUMED_AFTER_PAUSE: &str = "LAN receive resumed: nearby devices can connect again.";

/// Domain separation prefix for 6-digit SAS derivation.
const SAS_DOMAIN: &[u8] = b"velta-transfer-sas-v1\0";

/// Domain separation prefix for the sender's nonce commitment.
const COMMIT_DOMAIN: &[u8] = b"velta-transfer-commit-v1\0";

// ---------------------------------------------------------------------------
// Device name sanitization & SAS derivation
// ---------------------------------------------------------------------------

/// Strip control characters, ANSI escape sequences, and Unicode bidi controls
/// from an untrusted device name, fold whitespace, and clamp length.
pub fn sanitize_device_name(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_NAME_CHARS));
    let mut chars = raw.chars().peekable();
    let mut prev_space = true;
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            if let Some(&next) = chars.peek() {
                match next {
                    '[' => {
                        chars.next();
                        for ch in chars.by_ref() {
                            if ('\u{40}'..='\u{7e}').contains(&ch) || ch.is_control() {
                                break;
                            }
                        }
                    }
                    ']' => {
                        chars.next();
                        while let Some(ch) = chars.next() {
                            if ch == '\x07' || ch == '\u{9c}' {
                                break;
                            }
                            if ch == '\x1b' && chars.peek() == Some(&'\\') {
                                chars.next();
                                break;
                            }
                        }
                    }
                    _ => {
                        chars.next();
                    }
                }
            }
            continue;
        }
        if is_bidi(c) || c.is_control() {
            if matches!(c, '\n' | '\r' | '\t')
                && !prev_space
                && out.chars().count() < MAX_NAME_CHARS
            {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if c.is_whitespace() {
            if !prev_space && out.chars().count() < MAX_NAME_CHARS {
                out.push(' ');
                prev_space = true;
            }
            continue;
        }
        if out.chars().count() >= MAX_NAME_CHARS {
            break;
        }
        out.push(c);
        prev_space = false;
    }
    let trimmed = out.trim();
    if trimmed.is_empty() {
        "Velta device".to_string()
    } else {
        trimmed.to_string()
    }
}

fn is_bidi(c: char) -> bool {
    matches!(
        c,
        '\u{061C}'
            | '\u{200E}'..='\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
    )
}

/// Best-effort local hostname for labeling this device on the LAN.
pub fn default_device_name() -> String {
    for var in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(v) = std::env::var(var) {
            let s = sanitize_device_name(&v);
            if s != "Velta device" {
                return s;
            }
        }
    }
    if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
        let s = sanitize_device_name(&raw);
        if s != "Velta device" {
            return s;
        }
    }
    "Velta CLI".to_string()
}

/// Deterministically derive the 6-digit Short Authentication String (SAS)
/// formatted as "NNN NNN" from both verified TLS 1.3 Ed25519 node IDs and
/// both fresh 128-bit nonces.
pub fn derive_sas(
    receiver_node_id: &[u8; 32],
    sender_node_id: &[u8; 32],
    receiver_nonce: &[u8; 16],
    sender_nonce: &[u8; 16],
) -> String {
    let mut h = Sha256::new();
    h.update(SAS_DOMAIN);
    h.update(receiver_node_id);
    h.update(sender_node_id);
    h.update(receiver_nonce);
    h.update(sender_nonce);
    let digest = h.finalize();
    let raw = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    let code = raw % 1_000_000;
    format!("{:03} {:03}", code / 1000, code % 1000)
}

/// Validate a handed-over DCACCEPT URI.
pub fn validate_dcaccept_qr(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        bail!("invalid DCACCEPT transfer code length");
    }
    let prefix = trimmed.split(':').next().unwrap_or("");
    let prefix_upper = prefix.to_ascii_uppercase();
    if !prefix_upper.starts_with("DCACCEPT")
        || !prefix_upper["DCACCEPT".len()..]
            .chars()
            .all(|c| c.is_ascii_digit())
    {
        bail!("handoff payload is not a DCACCEPT transfer code");
    }
    if trimmed.chars().any(|c| c.is_control()) {
        bail!("DCACCEPT transfer code contains control characters");
    }
    Ok(trimmed.to_string())
}

fn random_nonce() -> Result<[u8; 16]> {
    let mut buf = [0u8; 16];
    getrandom::getrandom(&mut buf).map_err(|e| anyhow!("getrandom failed: {e}"))?;
    Ok(buf)
}

fn decode_nonce(hex: &str) -> Result<[u8; 16]> {
    let bytes = HEXLOWER
        .decode(hex.trim().as_bytes())
        .context("invalid nonce hex")?;
    let arr: [u8; 16] = bytes
        .try_into()
        .map_err(|_| anyhow!("nonce must be 16 bytes"))?;
    Ok(arr)
}

/// The sender's commitment to its nonce. It is opened only after the
/// receiver's own nonce is on the wire, so with honest devices neither side
/// picks a nonce after seeing the other's.
pub fn nonce_commit(sender_nonce: &[u8; 16]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(COMMIT_DOMAIN);
    h.update(sender_nonce);
    let digest = h.finalize();
    let mut commit = [0u8; 32];
    commit.copy_from_slice(&digest);
    commit
}

fn decode_commit(hex: &str) -> Result<[u8; 32]> {
    let bytes = HEXLOWER
        .decode(hex.trim().as_bytes())
        .context("invalid nonce commitment hex")?;
    bytes
        .try_into()
        .map_err(|_| anyhow!("nonce commitment must be 32 bytes"))
}

// ---------------------------------------------------------------------------
// Wire protocol frames & UDP beacon
// ---------------------------------------------------------------------------

/// Unauthenticated UDP LAN discovery beacon broadcast by a waiting receiver.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BeaconPacket {
    pub v: u8,
    pub magic: String,
    pub node_id: String,
    pub addrs: Vec<SocketAddr>,
    pub name: String,
}

impl BeaconPacket {
    pub fn new(node_addr: &NodeAddr, name: &str) -> Self {
        let mut addrs: Vec<SocketAddr> = node_addr
            .direct_addresses
            .iter()
            .copied()
            .filter(|a| !a.ip().is_unspecified())
            .collect();
        addrs.sort_by_key(|a| (a.is_ipv6(), a.ip().is_loopback(), a.to_string()));
        addrs.truncate(8);
        Self {
            v: 1,
            magic: BEACON_MAGIC.to_string(),
            node_id: node_addr.node_id.to_string(),
            addrs,
            name: sanitize_device_name(name),
        }
    }

    pub fn encode(&self) -> Result<Vec<u8>> {
        let bytes = serde_json::to_vec(self).context("encoding beacon")?;
        if bytes.len() > MAX_BEACON_BYTES {
            bail!("beacon packet too large");
        }
        Ok(bytes)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        if bytes.is_empty() || bytes.len() > MAX_BEACON_BYTES {
            bail!("beacon packet out of bounds");
        }
        let mut pkt: Self = serde_json::from_slice(bytes).context("parsing beacon JSON")?;
        if pkt.v != 1 || pkt.magic != BEACON_MAGIC {
            bail!("unexpected beacon version or magic");
        }
        let _: NodeId = pkt.node_id.parse().context("invalid beacon node_id")?;
        pkt.name = sanitize_device_name(&pkt.name);
        pkt.addrs
            .retain(|a| a.port() != 0 && !a.ip().is_unspecified());
        pkt.addrs.truncate(8);
        Ok(pkt)
    }
}

/// A nearby waiting CLI/TUI receiver discovered on the LAN.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiscoveredReceiver {
    pub node_id: String,
    pub addrs: Vec<SocketAddr>,
    pub name: String,
}

impl DiscoveredReceiver {
    pub fn to_node_addr(&self) -> Result<NodeAddr> {
        let id: NodeId = self.node_id.parse().context("invalid receiver node_id")?;
        Ok(NodeAddr::from_parts(id, None, self.addrs.iter().copied()))
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WireMsg {
    /// Sender, first: commits to the sender's nonce without revealing it.
    Hello {
        v: u8,
        sender_nonce_commit: String,
        sender_name: String,
    },
    /// Receiver: its own nonce, chosen after seeing only the commitment.
    Challenge {
        v: u8,
        receiver_nonce: String,
        receiver_name: String,
    },
    /// Sender: opens the commitment once the receiver's nonce is on the wire.
    Reveal {
        v: u8,
        sender_nonce: String,
    },
    Busy,
    Decision {
        confirmed: bool,
    },
    Handoff {
        accepted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        dcaccept_qr: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

async fn write_frame(send: &mut iroh035::endpoint::SendStream, msg: &WireMsg) -> Result<()> {
    let payload = serde_json::to_vec(msg).context("serializing frame")?;
    if payload.len() > MAX_FRAME_BYTES {
        bail!("frame too large");
    }
    let len = (payload.len() as u32).to_be_bytes();
    send.write_all(&len).await.context("writing frame length")?;
    send.write_all(&payload)
        .await
        .context("writing frame payload")?;
    Ok(())
}

async fn read_frame(recv: &mut iroh035::endpoint::RecvStream) -> Result<WireMsg> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf)
        .await
        .context("reading frame length")?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > MAX_FRAME_BYTES {
        bail!("invalid frame length {len}");
    }
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf)
        .await
        .context("reading frame payload")?;
    serde_json::from_slice(&buf).context("decoding frame JSON")
}

/// One handshake step. A sender that stops in the middle of the handshake is
/// dropped after `limit`, not after the whole confirmation window.
async fn read_step(recv: &mut iroh035::endpoint::RecvStream, limit: Duration) -> Result<WireMsg> {
    tokio::time::timeout(limit, read_frame(recv))
        .await
        .context("handshake step timed out")?
}

/// End the handshake with a reason for the sender and close the stream.
async fn reject(send: &mut iroh035::endpoint::SendStream, reason: &str) -> Result<()> {
    let _ = write_frame(
        send,
        &WireMsg::Handoff {
            accepted: false,
            dcaccept_qr: None,
            reason: Some(reason.to_string()),
        },
    )
    .await;
    let _ = send.finish();
    let _ = send.stopped().await;
    Ok(())
}

// ---------------------------------------------------------------------------
// UDP socket helpers
// ---------------------------------------------------------------------------

fn bind_beacon_listener(port: u16) -> Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
        .context("creating UDP beacon listener")?;
    // SO_REUSEADDR on Windows lets any other process bind the same UDP port
    // and silently capture the beacons (#966); the listener is single-owner
    // there. Unix keeps it (plus SO_REUSEPORT where available) so multicast
    // and a quickly restarted receiver bind cleanly.
    #[cfg(not(target_os = "windows"))]
    socket.set_reuse_address(true).ok();
    #[cfg(all(unix, not(any(target_os = "solaris", target_os = "illumos"))))]
    socket.set_reuse_port(true).ok();
    socket.set_nonblocking(true)?;
    let addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port);
    socket
        .bind(&addr.into())
        .with_context(|| format!("binding UDP beacon listener on port {port}"))?;
    let _ = socket.join_multicast_v4(&BEACON_MULTICAST_V4, &Ipv4Addr::UNSPECIFIED);
    let std_sock: std::net::UdpSocket = socket.into();
    UdpSocket::from_std(std_sock).context("converting UDP listener to tokio")
}

fn bind_beacon_sender() -> Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))
        .context("creating UDP beacon sender")?;
    socket.set_broadcast(true).ok();
    socket.set_multicast_ttl_v4(1).ok();
    socket.set_nonblocking(true)?;
    let addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0);
    socket.bind(&addr.into()).context("binding UDP sender")?;
    let std_sock: std::net::UdpSocket = socket.into();
    UdpSocket::from_std(std_sock).context("converting UDP sender to tokio")
}

// ---------------------------------------------------------------------------
// ReceiverHost (runs in velta-cli / velta tui alongside BackupAcceptor)
// ---------------------------------------------------------------------------

/// An incoming LAN tap waiting for the user on the CLI/TUI to verify the
/// 6-digit SAS and approve or reject.
pub struct IncomingTap {
    pub sender_name: String,
    pub sas: String,
    /// Cancelled automatically if the phone cancels or disconnects before the
    /// user answers on the CLI/TUI.
    pub remote_cancelled: CancellationToken,
    respond: Option<oneshot::Sender<bool>>,
}

impl IncomingTap {
    /// Approve (true) or reject (false) the 6-digit SAS confirmation.
    pub fn respond(mut self, accept: bool) {
        if let Some(tx) = self.respond.take() {
            let _ = tx.send(accept);
        }
    }
}

impl Drop for IncomingTap {
    fn drop(&mut self) {
        if let Some(tx) = self.respond.take() {
            let _ = tx.send(false);
        }
    }
}

/// Runs the ephemeral iroh 0.35 endpoint and UDP LAN beacon broadcaster for a
/// waiting CLI/TUI receiver.
pub struct ReceiverHost {
    endpoint: Endpoint,
    node_addr: NodeAddr,
    cancel: CancellationToken,
    tasks: Vec<JoinHandle<()>>,
    beacons_live: bool,
    lan_stopped: watch::Receiver<bool>,
}

/// Receiver-side guard against grinding the 6-digit code across connections.
///
/// A challenge is "outstanding" from the moment it is issued until the peer
/// opens its commitment correctly. If the handshake ends before that, the
/// challenge counts as abandoned. Abandoned plus outstanding never exceeds
/// MAX_ABANDONED_CHALLENGES, so parallel connections cannot collect more
/// codes than the cap.
#[derive(Default)]
struct ChallengeCounts {
    abandoned: u32,
    outstanding: u32,
    cooldown_rounds: u32,
}

struct ChallengeGuard {
    counts: Mutex<ChallengeCounts>,
    /// Serializes admission and spaces out issued challenges.
    admission: tokio::sync::Mutex<Option<Instant>>,
    /// True ONLY while a cooldown pause is active (never a permanent latch).
    stopped: AtomicBool,
    /// watch<bool>: true = cooldown pause active, false = resumed.
    stopped_tx: watch::Sender<bool>,
    /// Never cancelled for cooldown pauses: beacons and accept loop stay alive
    /// so discovery and automatic recovery are not permanently torn down.
    lan_cancel: CancellationToken,
    host_cancel: CancellationToken,
    cooldown_base: Duration,
}

fn cooldown_for_round(base: Duration, rounds: u32) -> Duration {
    let shift = rounds.min(5);
    base.saturating_mul(1u32 << shift)
        .min(LAN_ABANDON_COOLDOWN_MAX)
}

impl ChallengeGuard {
    fn new(host_cancel: CancellationToken) -> Arc<Self> {
        let (stopped_tx, _) = watch::channel(false);
        Arc::new(Self {
            counts: Mutex::new(ChallengeCounts::default()),
            admission: tokio::sync::Mutex::new(None),
            stopped: AtomicBool::new(false),
            stopped_tx,
            lan_cancel: CancellationToken::new(),
            host_cancel,
            cooldown_base: GUARD_COOLDOWN_BASE,
        })
    }

    /// Pause new challenge offers for a bounded, escalating cooldown and
    /// schedule automatic resume. Idempotent while already paused. Never
    /// cancels `lan_cancel`, so beacons and the accept loop keep running.
    fn pause_lan(self: &Arc<Self>) {
        let cooldown = {
            let mut counts = self.counts.lock().unwrap();
            if self.stopped.load(Ordering::SeqCst) {
                return;
            }
            let cd = cooldown_for_round(self.cooldown_base, counts.cooldown_rounds);
            counts.cooldown_rounds = counts.cooldown_rounds.saturating_add(1);
            self.stopped.store(true, Ordering::SeqCst);
            cd
        };
        let _ = self.stopped_tx.send(true);

        let weak = Arc::downgrade(self);
        let host_cancel = self.host_cancel.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = host_cancel.cancelled() => {}
                _ = tokio::time::sleep(cooldown) => {
                    if let Some(guard) = weak.upgrade() {
                        {
                            let mut counts = guard.counts.lock().unwrap();
                            counts.abandoned = 0;
                            guard.stopped.store(false, Ordering::SeqCst);
                        }
                        let _ = guard.stopped_tx.send(false);
                    }
                }
            }
        });
    }

    /// Wait for admission and reserve a challenge slot. Returns None when LAN
    /// receive has stopped (or the host is shutting down): no challenge may go
    /// out then.
    async fn admit(
        self: &Arc<Self>,
        host_cancel: &CancellationToken,
    ) -> Option<OutstandingChallenge> {
        loop {
            if self.stopped.load(Ordering::SeqCst) {
                return None;
            }
            let mut last = tokio::select! {
                _ = host_cancel.cancelled() => return None,
                _ = self.lan_cancel.cancelled() => return None,
                last = self.admission.lock() => last,
            };
            if self.stopped.load(Ordering::SeqCst) {
                return None;
            }
            // Space challenges out. Waiting here holds the admission lock, so
            // later connections queue behind this one.
            if let Some(prev) = *last {
                let next = prev + CHALLENGE_MIN_INTERVAL;
                let now = Instant::now();
                if next > now {
                    tokio::select! {
                        _ = host_cancel.cancelled() => return None,
                        _ = self.lan_cancel.cancelled() => return None,
                        _ = tokio::time::sleep(next - now) => {}
                    }
                }
            }
            enum Admit {
                Stopped,
                Wait,
                Granted,
            }
            let decision = {
                let mut counts = self.counts.lock().unwrap();
                if counts.abandoned >= MAX_ABANDONED_CHALLENGES {
                    Admit::Stopped
                } else if counts.abandoned + counts.outstanding >= MAX_ABANDONED_CHALLENGES {
                    // Every remaining try is still in flight. Wait until one
                    // of them reveals or is abandoned, then decide again.
                    Admit::Wait
                } else {
                    counts.outstanding += 1;
                    Admit::Granted
                }
            };
            match decision {
                Admit::Stopped => {
                    self.pause_lan();
                    return None;
                }
                Admit::Wait => {}
                Admit::Granted => {
                    *last = Some(Instant::now());
                    return Some(OutstandingChallenge {
                        guard: self.clone(),
                        revealed: false,
                    });
                }
            }
            drop(last);
            tokio::select! {
                _ = host_cancel.cancelled() => return None,
                _ = self.lan_cancel.cancelled() => return None,
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
            continue;
        }
    }
}

/// One issued challenge. Dropping it before the reveal was verified counts it
/// as abandoned, which also covers timeouts and dropped futures.
struct OutstandingChallenge {
    guard: Arc<ChallengeGuard>,
    revealed: bool,
}

impl OutstandingChallenge {
    fn revealed(mut self) {
        self.revealed = true;
        let mut counts = self.guard.counts.lock().unwrap();
        counts.outstanding -= 1;
        // A completed honest reveal proves real handshakes still finish:
        // reset escalation backoff (cooldown counter window is already clean).
        counts.cooldown_rounds = 0;
    }
}

impl Drop for OutstandingChallenge {
    fn drop(&mut self) {
        if self.revealed {
            return;
        }
        let abandoned = {
            let mut counts = self.guard.counts.lock().unwrap();
            counts.outstanding -= 1;
            counts.abandoned += 1;
            counts.abandoned
        };
        if abandoned >= MAX_ABANDONED_CHALLENGES {
            self.guard.pause_lan();
        }
    }
}

impl ReceiverHost {
    /// Start listening for LAN taps and broadcasting UDP beacons on BEACON_PORT.
    pub async fn start(
        device_name: String,
        dcaccept_qr: String,
    ) -> Result<(Self, mpsc::Receiver<IncomingTap>)> {
        Self::start_with_beacon_port(device_name, dcaccept_qr, Some(BEACON_PORT)).await
    }

    /// Start with a custom UDP beacon port (or None to disable UDP beacons).
    pub async fn start_with_beacon_port(
        device_name: String,
        dcaccept_qr: String,
        beacon_port: Option<u16>,
    ) -> Result<(Self, mpsc::Receiver<IncomingTap>)> {
        Self::start_inner(
            device_name,
            dcaccept_qr,
            beacon_port,
            HANDSHAKE_STEP_TIMEOUT,
        )
        .await
    }

    /// Same, without beacons and with a short step timeout, for tests.
    #[cfg(test)]
    async fn start_with_step_timeout(
        device_name: String,
        dcaccept_qr: String,
        step_timeout: Duration,
    ) -> Result<(Self, mpsc::Receiver<IncomingTap>)> {
        Self::start_inner(device_name, dcaccept_qr, None, step_timeout).await
    }

    async fn start_inner(
        device_name: String,
        dcaccept_qr: String,
        beacon_port: Option<u16>,
        step_timeout: Duration,
    ) -> Result<(Self, mpsc::Receiver<IncomingTap>)> {
        let dcaccept_qr = validate_dcaccept_qr(&dcaccept_qr)?;
        let device_name = sanitize_device_name(&device_name);

        let endpoint = Endpoint::builder()
            .alpns(vec![TRANSFER_ALPN.to_vec()])
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .context("binding transfer iroh endpoint")?;
        let node_addr = endpoint
            .node_addr()
            .await
            .context("reading transfer endpoint address")?;

        let cancel = CancellationToken::new();
        let (tap_tx, tap_rx) = mpsc::channel::<IncomingTap>(4);
        let busy = Arc::new(AtomicBool::new(false));
        // The accept loop spawns a task per connection; a flood must not grow
        // without bound (#966). Extra connections wait here, draining is
        // bounded, and the outer HANDSHAKE_TIMEOUT still applies per task.
        let handshakes = Arc::new(Semaphore::new(MAX_CONCURRENT_HANDSHAKES));
        let guard = ChallengeGuard::new(cancel.clone());
        let lan_stopped = guard.stopped_tx.subscribe();
        let mut tasks = Vec::new();

        let mut beacons_live = beacon_port.is_none();
        if let Some(port) = beacon_port {
            match bind_beacon_sender() {
                Ok(udp) => {
                    let beacon = BeaconPacket::new(&node_addr, &device_name);
                    match beacon.encode() {
                        Ok(payload) => {
                            beacons_live = true;
                            let cancel_b = cancel.clone();
                            let lan_cancel_b = guard.lan_cancel.clone();
                            tasks.push(tokio::spawn(async move {
                                let bcast = SocketAddr::new(IpAddr::V4(Ipv4Addr::BROADCAST), port);
                                let mcast = SocketAddr::new(IpAddr::V4(BEACON_MULTICAST_V4), port);
                                let mut logged = false;
                                loop {
                                    if udp.send_to(&payload, bcast).await.is_err()
                                        && udp.send_to(&payload, mcast).await.is_err()
                                        && !logged
                                    {
                                        // Discovery is dead if neither broadcast
                                        // nor multicast gets out; say so once
                                        // instead of failing silently (#966).
                                        eprintln!(
                                            "velta-transfer: beacon broadcasts are failing; \
                                             LAN discovery will not work"
                                        );
                                        logged = true;
                                    }
                                    tokio::select! {
                                        _ = cancel_b.cancelled() => break,
                                        _ = lan_cancel_b.cancelled() => break,
                                        _ = tokio::time::sleep(BEACON_INTERVAL) => {}
                                    }
                                }
                            }));
                        }
                        Err(e) => {
                            eprintln!(
                                "velta-transfer: encoding beacon failed: {e}; LAN discovery is off"
                            )
                        }
                    }
                }
                Err(e) => {
                    eprintln!(
                        "velta-transfer: binding beacon sender failed: {e}; LAN discovery is off"
                    )
                }
            }
        }

        {
            let ep = endpoint.clone();
            let receiver_id = ep.node_id();
            let cancel_a = cancel.clone();
            let qr = Arc::new(dcaccept_qr);
            let name = Arc::new(device_name);
            let busy = busy.clone();
            let guard = guard.clone();
            tasks.push(tokio::spawn(async move {
                loop {
                    let incoming = tokio::select! {
                        _ = cancel_a.cancelled() => break,
                        inc = ep.accept() => match inc {
                            Some(inc) => inc,
                            None => break,
                        }
                    };
                    let conn = match incoming.accept() {
                        Ok(c) => c,
                        Err(_) => continue,
                    };
                    if guard.stopped.load(Ordering::SeqCst) {
                        // Cooldown pause after too many unfinished challenges:
                        // skip starting a handshake (beacons/listener stay up).
                        continue;
                    }
                    let tap_tx = tap_tx.clone();
                    let qr = qr.clone();
                    let name = name.clone();
                    let busy = busy.clone();
                    let cancel_c = cancel_a.clone();
                    let sem = handshakes.clone();
                    let guard = guard.clone();
                    tokio::spawn(async move {
                        let _permit = match sem.acquire_owned().await {
                            Ok(p) => p,
                            Err(_) => return,
                        };
                        let _ = tokio::time::timeout(
                            HANDSHAKE_TIMEOUT,
                            handle_receiver_conn(
                                conn,
                                receiver_id,
                                name,
                                qr,
                                busy,
                                tap_tx,
                                cancel_c,
                                step_timeout,
                                guard,
                            ),
                        )
                        .await;
                    });
                }
            }));
        }

        Ok((
            Self {
                endpoint,
                node_addr,
                cancel,
                tasks,
                beacons_live,
                lan_stopped,
            },
            tap_rx,
        ))
    }

    pub fn node_addr(&self) -> &NodeAddr {
        &self.node_addr
    }

    /// Whether UDP discovery beacons are actually going out. `false` means
    /// the QR code still works but phone-side LAN discovery cannot see this
    /// receiver — hosts must not claim LAN is active (#966).
    pub fn beacons_live(&self) -> bool {
        self.beacons_live
    }

    /// Whether LAN challenge offers are currently paused by the anti-grinding
    /// cooldown (true during pause, false again once auto-resumed).
    pub fn lan_stopped(&self) -> bool {
        *self.lan_stopped.borrow()
    }

    /// Watch that flips true on cooldown pause and back to false on automatic
    /// resume. Hosts show LAN_STOPPED_TOO_MANY_ABANDONED while paused (and
    /// LAN_RESUMED_AFTER_PAUSE on resume) and keep the QR code available.
    pub fn lan_stopped_watch(&self) -> watch::Receiver<bool> {
        self.lan_stopped.clone()
    }

    pub async fn stop(self) {
        self.cancel.cancel();
        for t in &self.tasks {
            t.abort();
        }
        self.endpoint.close().await;
    }
}

impl Drop for ReceiverHost {
    fn drop(&mut self) {
        self.cancel.cancel();
        for t in &self.tasks {
            t.abort();
        }
    }
}

struct BusyGuard(Arc<AtomicBool>);
impl Drop for BusyGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn handle_receiver_conn(
    connecting: iroh035::endpoint::Connecting,
    receiver_node_id: NodeId,
    receiver_name: Arc<String>,
    dcaccept_qr: Arc<String>,
    busy: Arc<AtomicBool>,
    tap_tx: mpsc::Sender<IncomingTap>,
    host_cancel: CancellationToken,
    step_timeout: Duration,
    guard: Arc<ChallengeGuard>,
) -> Result<()> {
    let conn = connecting.await?;
    let sender_node_id = conn.remote_node_id()?;
    let (mut send, mut recv) = conn.accept_bi().await?;

    // 1. The sender commits to its nonce. It has not seen ours.
    let (commit_hex, sender_name) = match read_step(&mut recv, step_timeout).await {
        Ok(WireMsg::Hello {
            v: PROTOCOL_VERSION,
            sender_nonce_commit,
            sender_name,
        }) => (sender_nonce_commit, sanitize_device_name(&sender_name)),
        _ => return reject(&mut send, "invalid hello").await,
    };
    let Ok(commit) = decode_commit(&commit_hex) else {
        return reject(&mut send, "invalid nonce commitment").await;
    };

    // If another confirmation is already waiting on the user, answer Busy
    // before issuing a Challenge. This read-only check does not take the slot
    // (so a stalled sender still cannot block an honest phone, #966), and it
    // stops an attacker holding the slot from collecting fresh receiver nonces
    // on extra connections.
    if busy.load(Ordering::SeqCst) {
        let _ = write_frame(&mut send, &WireMsg::Busy).await;
        let _ = send.finish();
        let _ = send.stopped().await;
        return Ok(());
    }

    // 2. Our nonce goes out while the sender's is still only a hash.
    // Admission counts this challenge against the abandoned-challenge cap and
    // spaces challenges out, so a peer cannot grind codes across connections.
    let Some(challenge) = guard.admit(&host_cancel).await else {
        return reject(&mut send, LAN_STOPPED_TOO_MANY_ABANDONED).await;
    };
    let receiver_nonce = random_nonce()?;
    write_frame(
        &mut send,
        &WireMsg::Challenge {
            v: PROTOCOL_VERSION,
            receiver_nonce: HEXLOWER.encode(&receiver_nonce),
            receiver_name: (*receiver_name).clone(),
        },
    )
    .await?;

    // 3. Only now does the sender open its commitment.
    let sender_nonce_hex = match read_step(&mut recv, step_timeout).await {
        Ok(WireMsg::Reveal {
            v: PROTOCOL_VERSION,
            sender_nonce,
        }) => sender_nonce,
        _ => return reject(&mut send, "the sending device did not finish the handshake").await,
    };
    let Ok(sender_nonce) = decode_nonce(&sender_nonce_hex) else {
        return reject(&mut send, "invalid nonce").await;
    };
    // A sender that swaps its nonce after seeing ours is trying to pick the
    // code. It never gets as far as a confirmation prompt.
    if nonce_commit(&sender_nonce) != commit {
        return reject(&mut send, "nonce commitment mismatch").await;
    }
    let sas = derive_sas(
        receiver_node_id.as_bytes(),
        sender_node_id.as_bytes(),
        &receiver_nonce,
        &sender_nonce,
    );

    // Only here, with the sender's nonce proven against its commitment and
    // the SAS derived, does this connection take the single confirmation
    // slot (#966). Grabbing it earlier let a flood of connections that do
    // nothing more than a Hello hold the slot for the step timeout each,
    // answering the real phone with Busy. SAS-verified senders are rare and
    // user-visible, so the slot is theirs for the confirmation itself.
    //
    // Mark the challenge revealed only after taking the slot: if two
    // connections raced past busy.load() and both received Challenges, the
    // loser drops its challenge unrevealed so it still counts against
    // MAX_ABANDONED_CHALLENGES and cannot be looped to grind codes.
    if busy.swap(true, Ordering::SeqCst) {
        let _ = write_frame(&mut send, &WireMsg::Busy).await;
        let _ = send.finish();
        let _ = send.stopped().await;
        return Ok(());
    }
    let _busy_guard = BusyGuard(busy);
    challenge.revealed();

    let (resp_tx, mut resp_rx) = oneshot::channel::<bool>();
    let remote_cancelled = CancellationToken::new();
    let tap = IncomingTap {
        sender_name,
        sas,
        remote_cancelled: remote_cancelled.clone(),
        respond: Some(resp_tx),
    };
    if tap_tx.send(tap).await.is_err() {
        let _ = write_frame(
            &mut send,
            &WireMsg::Handoff {
                accepted: false,
                dcaccept_qr: None,
                reason: Some("receiver closed".to_string()),
            },
        )
        .await;
        let _ = send.finish();
        return Ok(());
    }

    let mut local_decision: Option<bool> = None;
    let mut remote_decision: Option<bool> = None;

    while local_decision.is_none() || remote_decision.is_none() {
        tokio::select! {
            _ = host_cancel.cancelled() => {
                remote_cancelled.cancel();
                let _ = write_frame(&mut send, &WireMsg::Handoff {
                    accepted: false,
                    dcaccept_qr: None,
                    reason: Some("receiver cancelled".to_string()),
                }).await;
                let _ = send.finish();
                return Ok(());
            }
            res = &mut resp_rx, if local_decision.is_none() => {
                let ok = res.unwrap_or(false);
                local_decision = Some(ok);
                if !ok {
                    let _ = write_frame(&mut send, &WireMsg::Handoff {
                        accepted: false,
                        dcaccept_qr: None,
                        reason: Some("rejected on receiving device".to_string()),
                    }).await;
                    let _ = send.finish();
                    let _ = send.stopped().await;
                    return Ok(());
                }
            }
            frame = read_frame(&mut recv), if remote_decision.is_none() => {
                match frame {
                    Ok(WireMsg::Decision { confirmed: true }) => {
                        remote_decision = Some(true);
                    }
                    _ => {
                        remote_cancelled.cancel();
                        let _ = write_frame(&mut send, &WireMsg::Handoff {
                            accepted: false,
                            dcaccept_qr: None,
                            reason: Some("cancelled on sending device".to_string()),
                        }).await;
                        let _ = send.finish();
                        return Ok(());
                    }
                }
            }
        }
    }

    write_frame(
        &mut send,
        &WireMsg::Handoff {
            accepted: true,
            dcaccept_qr: Some((*dcaccept_qr).clone()),
            reason: None,
        },
    )
    .await?;
    let _ = send.finish();
    let _ = send.stopped().await;
    Ok(())
}

// ---------------------------------------------------------------------------
// LanScanner (runs on phone in Tauri / KMP Android "Add Second Device")
// ---------------------------------------------------------------------------

/// Listens for UDP LAN beacons from waiting Velta CLI/TUI receivers.
pub struct LanScanner {
    rx: watch::Receiver<Vec<DiscoveredReceiver>>,
    cancel: CancellationToken,
    task: JoinHandle<()>,
}

impl LanScanner {
    pub fn start() -> Result<Self> {
        Self::start_on_port(BEACON_PORT)
    }

    pub fn start_on_port(port: u16) -> Result<Self> {
        let udp = bind_beacon_listener(port)?;
        let (tx, rx) = watch::channel(Vec::<DiscoveredReceiver>::new());
        let cancel = CancellationToken::new();
        let cancel_t = cancel.clone();
        let task = tokio::spawn(async move {
            let mut seen: HashMap<String, (DiscoveredReceiver, Instant)> = HashMap::new();
            let mut buf = [0u8; MAX_BEACON_BYTES + 64];
            let mut sweep = tokio::time::interval(Duration::from_secs(1));
            loop {
                tokio::select! {
                    _ = cancel_t.cancelled() => break,
                    res = udp.recv_from(&mut buf) => {
                        let Ok((n, src)) = res else { continue };
                        let Ok(pkt) = BeaconPacket::decode(&buf[..n]) else { continue };
                        let mut addrs = pkt.addrs;
                        if !src.ip().is_loopback() && !src.ip().is_unspecified() {
                            if let Some(first_port) = addrs.first().map(|a| a.port()) {
                                let inferred = SocketAddr::new(src.ip(), first_port);
                                if !addrs.contains(&inferred) {
                                    addrs.insert(0, inferred);
                                }
                            }
                        }
                        let rec = DiscoveredReceiver {
                            node_id: pkt.node_id.clone(),
                            addrs,
                            name: pkt.name,
                        };
                        // The list is capped (evicting the least recently
                        // seen entry when full so floods cannot pin slots),
                        // and published by the sweep below at most once a
                        // second.
                        if !seen.contains_key(&pkt.node_id) && seen.len() >= MAX_RECEIVERS {
                            if let Some(oldest) = seen
                                .iter()
                                .min_by_key(|(_, (_, at))| *at)
                                .map(|(k, _)| k.clone())
                            {
                                seen.remove(&oldest);
                            }
                        }
                        seen.insert(pkt.node_id, (rec, Instant::now()));
                    }
                    _ = sweep.tick() => {
                        let now = Instant::now();
                        seen.retain(|_, (_, ts)| now.duration_since(*ts) <= RECEIVER_TTL);
                        let _ = tx.send(sorted_snapshot(&seen));
                    }
                }
            }
        });
        Ok(Self { rx, cancel, task })
    }

    pub fn snapshot(&self) -> Vec<DiscoveredReceiver> {
        self.rx.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<Vec<DiscoveredReceiver>> {
        self.rx.clone()
    }

    pub fn stop(self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

impl Drop for LanScanner {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.task.abort();
    }
}

fn sorted_snapshot(
    seen: &HashMap<String, (DiscoveredReceiver, Instant)>,
) -> Vec<DiscoveredReceiver> {
    let mut list: Vec<DiscoveredReceiver> = seen.values().map(|(r, _)| r.clone()).collect();
    list.sort_by(|a, b| a.name.cmp(&b.name).then(a.node_id.cmp(&b.node_id)));
    list
}

// ---------------------------------------------------------------------------
// SenderSession (runs on phone when user taps a discovered receiver)
// ---------------------------------------------------------------------------

/// An active mutual-TLS iroh QUIC handshake waiting for the user on the phone
/// to verify the 6-digit SAS and confirm or cancel.
pub struct SenderSession {
    endpoint: Endpoint,
    send: iroh035::endpoint::SendStream,
    recv: iroh035::endpoint::RecvStream,
    pub sas: String,
    pub receiver_name: String,
}

impl SenderSession {
    pub async fn connect(receiver: &DiscoveredReceiver, sender_name: &str) -> Result<Self> {
        let addr = receiver.to_node_addr()?;
        Self::connect_addr(addr, sender_name).await
    }

    pub async fn connect_addr(receiver_addr: NodeAddr, sender_name: &str) -> Result<Self> {
        let endpoint = Endpoint::builder()
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .context("binding sender transfer endpoint")?;
        let conn = tokio::time::timeout(
            HANDSHAKE_STEP_TIMEOUT,
            endpoint.connect(receiver_addr, TRANSFER_ALPN),
        )
        .await
        .context("timed out connecting to receiver")?
        .context("connecting to receiver")?;

        let receiver_node_id = conn.remote_node_id()?;
        let sender_node_id = endpoint.node_id();
        let (mut send, mut recv) = conn.open_bi().await.context("opening handshake stream")?;

        // Commit to our nonce before the receiver has said anything.
        let sender_nonce = random_nonce()?;
        write_frame(
            &mut send,
            &WireMsg::Hello {
                v: PROTOCOL_VERSION,
                sender_nonce_commit: HEXLOWER.encode(&nonce_commit(&sender_nonce)),
                sender_name: sanitize_device_name(sender_name),
            },
        )
        .await?;

        let reply = tokio::time::timeout(HANDSHAKE_STEP_TIMEOUT, read_frame(&mut recv))
            .await
            .context("timed out waiting for receiver challenge")??;

        let (receiver_nonce_hex, receiver_name) = match reply {
            WireMsg::Challenge {
                v: PROTOCOL_VERSION,
                receiver_nonce,
                receiver_name,
            } => (receiver_nonce, sanitize_device_name(&receiver_name)),
            WireMsg::Busy => {
                endpoint.close().await;
                bail!("the receiving device is busy with another confirmation");
            }
            WireMsg::Handoff { reason, .. } => {
                endpoint.close().await;
                bail!(
                    "{}",
                    reason.unwrap_or_else(|| "receiver rejected the connection".to_string())
                );
            }
            _ => {
                endpoint.close().await;
                bail!("unexpected handshake message from receiver");
            }
        };

        let receiver_nonce = decode_nonce(&receiver_nonce_hex)?;

        // The receiver's nonce is fixed on the wire: open the commitment now.
        write_frame(
            &mut send,
            &WireMsg::Reveal {
                v: PROTOCOL_VERSION,
                sender_nonce: HEXLOWER.encode(&sender_nonce),
            },
        )
        .await?;

        let sas = derive_sas(
            receiver_node_id.as_bytes(),
            sender_node_id.as_bytes(),
            &receiver_nonce,
            &sender_nonce,
        );

        Ok(Self {
            endpoint,
            send,
            recv,
            sas,
            receiver_name,
        })
    }

    pub async fn confirm(mut self) -> Result<String> {
        write_frame(&mut self.send, &WireMsg::Decision { confirmed: true }).await?;
        let _ = self.send.finish();
        let reply = tokio::time::timeout(HANDSHAKE_TIMEOUT, read_frame(&mut self.recv))
            .await
            .context("timed out waiting for confirmation on the receiving device")??;
        self.endpoint.close().await;
        match reply {
            WireMsg::Handoff {
                accepted: true,
                dcaccept_qr: Some(qr),
                ..
            } => validate_dcaccept_qr(&qr),
            // With the confirmation slot taken only at SAS (#966), a second
            // concurrent sender learns it is busy here, at confirm, instead
            // of at discovery.
            WireMsg::Busy => bail!("the receiving device is busy with another confirmation"),
            WireMsg::Handoff { reason, .. } => {
                bail!(
                    "{}",
                    reason.unwrap_or_else(
                        || "transfer was rejected on the receiving device".to_string()
                    )
                )
            }
            _ => bail!("unexpected response from receiver"),
        }
    }

    pub async fn cancel(mut self) {
        let _ = write_frame(&mut self.send, &WireMsg::Decision { confirmed: false }).await;
        let _ = self.send.finish();
        self.endpoint.close().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sas_is_deterministic_and_sensitive_to_every_input() {
        let r = [1u8; 32];
        let s = [2u8; 32];
        let rn = [3u8; 16];
        let sn = [4u8; 16];
        let a = derive_sas(&r, &s, &rn, &sn);
        let b = derive_sas(&r, &s, &rn, &sn);
        assert_eq!(a, b);
        assert_eq!(a.len(), 7);
        assert_eq!(&a[3..4], " ");
        assert!(a.chars().filter(|c| *c != ' ').all(|c| c.is_ascii_digit()));
        assert_ne!(a, derive_sas(&s, &r, &rn, &sn));
        let mut rn2 = rn;
        rn2[0] ^= 1;
        assert_ne!(a, derive_sas(&r, &s, &rn2, &sn));
        let mut sn2 = sn;
        sn2[15] ^= 1;
        assert_ne!(a, derive_sas(&r, &s, &rn, &sn2));
    }

    #[test]
    fn nonce_commitment_hides_and_binds_the_nonce() {
        let nonce = random_nonce().unwrap();
        let commit = nonce_commit(&nonce);
        assert_eq!(commit.len(), 32);
        assert_ne!(
            commit[..16],
            nonce,
            "the commitment must not contain the nonce"
        );
        assert_eq!(commit, nonce_commit(&nonce));
        let mut other = nonce;
        other[7] ^= 0x80;
        assert_ne!(commit, nonce_commit(&other));
    }

    #[test]
    fn sanitize_strips_ansi_bidi_and_clamps() {
        assert_eq!(
            sanitize_device_name("\x1b[31mEvil\x1b[0m\u{202E}Host\nLine"),
            "EvilHost Line"
        );
        assert_eq!(sanitize_device_name("   \t\n  "), "Velta device");
        assert_eq!(sanitize_device_name(&"a".repeat(100)).len(), MAX_NAME_CHARS);
    }

    #[test]
    fn validate_dcaccept_checks_scheme_and_controls() {
        assert!(validate_dcaccept_qr("DCACCEPT1:abc&def").is_ok());
        assert!(validate_dcaccept_qr("dcaccept2:xyz").is_ok());
        assert!(validate_dcaccept_qr("DCBACKUP2:abc").is_err());
        assert!(validate_dcaccept_qr("https://example.com").is_err());
        assert!(validate_dcaccept_qr("DCACCEPT1:bad\nline").is_err());
    }

    #[test]
    fn beacon_roundtrip_and_validation() {
        let ep_id: NodeId = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            .parse()
            .unwrap();
        let addr = NodeAddr::from_parts(
            ep_id,
            None,
            ["192.168.1.42:12345".parse::<SocketAddr>().unwrap()],
        );
        let pkt = BeaconPacket::new(&addr, "My\x1b[31mLaptop");
        let bytes = pkt.encode().unwrap();
        let decoded = BeaconPacket::decode(&bytes).unwrap();
        assert_eq!(decoded.name, "MyLaptop");
        assert_eq!(decoded.node_id, ep_id.to_string());
        assert_eq!(decoded.addrs.len(), 1);
    }

    #[tokio::test]
    async fn loopback_confirm_happy_path() {
        let expected_qr = "DCACCEPT1:testtoken&127.0.0.1:12345";
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            expected_qr.to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        let sender_task = tokio::spawn(async move {
            let session = SenderSession::connect_addr(addr, "Pixel Phone")
                .await
                .unwrap();
            assert_eq!(session.receiver_name, "Test CLI");
            let sas = session.sas.clone();
            let qr = session.confirm().await.unwrap();
            (sas, qr)
        });

        let tap = taps.recv().await.unwrap();
        assert_eq!(tap.sender_name, "Pixel Phone");
        let receiver_sas = tap.sas.clone();
        tap.respond(true);

        let (sender_sas, got_qr) = sender_task.await.unwrap();
        assert_eq!(receiver_sas, sender_sas);
        assert_eq!(got_qr, expected_qr);

        host.stop().await;
    }

    #[tokio::test]
    async fn loopback_receiver_reject_aborts_without_handoff() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        let sender_task = tokio::spawn(async move {
            let session = SenderSession::connect_addr(addr, "Phone").await.unwrap();
            session.confirm().await
        });

        let tap = taps.recv().await.unwrap();
        tap.respond(false);

        let err = sender_task.await.unwrap().unwrap_err();
        assert!(format!("{err:#}").contains("rejected"));

        host.stop().await;
    }

    #[tokio::test]
    async fn loopback_sender_cancel_notifies_receiver() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        let connect =
            tokio::spawn(async move { SenderSession::connect_addr(addr, "Phone").await.unwrap() });
        // The prompt comes once the nonce is verified. Cancelling before that
        // is just a handshake that was abandoned: nothing is shown.
        let tap = taps.recv().await.unwrap();
        let session = connect.await.unwrap();
        tokio::spawn(async move { session.cancel().await });
        tokio::time::timeout(Duration::from_secs(5), tap.remote_cancelled.cancelled())
            .await
            .expect("receiver should observe sender cancellation");

        host.stop().await;
    }

    #[tokio::test]
    async fn loopback_busy_rejects_second_concurrent_tap() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr1 = host.node_addr().clone();
        let addr2 = host.node_addr().clone();

        let s1 = tokio::spawn(async move {
            let session = SenderSession::connect_addr(addr1, "Phone 1").await.unwrap();
            session.confirm().await
        });
        let tap1 = taps.recv().await.unwrap();

        // Second concurrent tap while a confirmation is already open: rejected
        // with Busy before issuing a Challenge (no receiver nonce leaked).
        let err = SenderSession::connect_addr(addr2, "Phone 2")
            .await
            .err()
            .expect("second concurrent tap should hit Busy");
        assert!(format!("{err:#}").contains("busy"), "{err:#}");

        tap1.respond(true);
        assert_eq!(s1.await.unwrap().unwrap(), "DCACCEPT1:secret");
        host.stop().await;
    }

    /// A sender driven frame by frame, to pin down the handshake order.
    async fn raw_sender(
        addr: &NodeAddr,
    ) -> (
        Endpoint,
        iroh035::endpoint::SendStream,
        iroh035::endpoint::RecvStream,
    ) {
        let endpoint = Endpoint::builder()
            .relay_mode(RelayMode::Disabled)
            .bind()
            .await
            .unwrap();
        let conn = endpoint.connect(addr.clone(), TRANSFER_ALPN).await.unwrap();
        let (send, recv) = conn.open_bi().await.unwrap();
        (endpoint, send, recv)
    }

    fn hello(nonce: &[u8; 16]) -> WireMsg {
        WireMsg::Hello {
            v: PROTOCOL_VERSION,
            sender_nonce_commit: HEXLOWER.encode(&nonce_commit(nonce)),
            sender_name: "Pixel Phone".into(),
        }
    }

    async fn next_frame(recv: &mut iroh035::endpoint::RecvStream) -> WireMsg {
        tokio::time::timeout(Duration::from_secs(5), read_frame(recv))
            .await
            .expect("frame within 5 s")
            .unwrap()
    }

    #[tokio::test]
    async fn loopback_swapped_nonce_is_rejected_before_a_prompt() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let (_endpoint, mut send, mut recv) = raw_sender(host.node_addr()).await;

        let committed = random_nonce().unwrap();
        write_frame(&mut send, &hello(&committed)).await.unwrap();

        // The receiver's nonce goes out while ours is still only a hash.
        let WireMsg::Challenge { receiver_nonce, .. } = next_frame(&mut recv).await else {
            panic!("expected a challenge");
        };
        assert!(decode_nonce(&receiver_nonce).is_ok());

        // An attacker that picks its nonce after seeing the receiver's can
        // try about a million until the code is the one it wants (a second
        // or so). It then does not match what it committed to.
        let mut swapped = random_nonce().unwrap();
        while swapped == committed {
            swapped = random_nonce().unwrap();
        }
        write_frame(
            &mut send,
            &WireMsg::Reveal {
                v: PROTOCOL_VERSION,
                sender_nonce: HEXLOWER.encode(&swapped),
            },
        )
        .await
        .unwrap();

        match next_frame(&mut recv).await {
            WireMsg::Handoff {
                accepted: false,
                reason: Some(reason),
                ..
            } => {
                assert!(reason.contains("commitment"), "{reason}");
            }
            other => panic!("{other:?}"),
        }
        assert!(
            taps.try_recv().is_err(),
            "a swapped nonce must never reach a confirmation prompt"
        );
        host.stop().await;
    }

    #[tokio::test]
    async fn loopback_stalled_sender_does_not_hold_the_confirmation_slot() {
        let step_timeout = Duration::from_secs(2);
        let (host, mut taps) = ReceiverHost::start_with_step_timeout(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            step_timeout,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();
        let (_endpoint, mut send, mut recv) = raw_sender(&addr).await;
        write_frame(&mut send, &hello(&random_nonce().unwrap()))
            .await
            .unwrap();
        assert!(matches!(
            next_frame(&mut recv).await,
            WireMsg::Challenge { .. }
        ));
        // #966: the confirmation slot is taken only at SAS, after the
        // sender's nonce is proven. A sender that stalls before the reveal
        // never takes it — an honest phone connects right away, instead of
        // waiting out the stalled connection's step timeout.
        let session = SenderSession::connect_addr(addr, "Honest phone")
            .await
            .unwrap_or_else(|e| panic!("a stalled sender held the slot: {e:#}"));
        assert_eq!(session.sas.len(), 7);
        assert!(taps.recv().await.is_some());
        host.stop().await;
    }

    fn test_node_id(byte: u8) -> String {
        iroh035::SecretKey::from_bytes(&[byte; 32])
            .public()
            .to_string()
    }

    #[tokio::test]
    async fn scanner_shows_at_most_max_receivers_and_evicts_the_oldest() {
        let probe = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);
        let scanner = LanScanner::start_on_port(port).unwrap();
        let sender = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();

        let send_beacon = |byte: u8, name: &str| {
            let pkt = BeaconPacket {
                v: 1,
                magic: BEACON_MAGIC.to_string(),
                node_id: test_node_id(byte),
                addrs: Vec::new(),
                name: name.to_string(),
            };
            sender
                .send_to(&pkt.encode().unwrap(), ("127.0.0.1", port))
                .unwrap();
        };

        // A device on the LAN flooding beacons, each under a fresh key.
        for i in 0..(MAX_RECEIVERS as u8 + 40) {
            send_beacon(i + 1, &format!("Device {i}"));
            if i % 8 == 7 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }

        tokio::time::timeout(Duration::from_secs(5), async {
            while scanner.snapshot().len() < MAX_RECEIVERS {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the list should fill up to the cap");
        tokio::time::sleep(Duration::from_millis(1200)).await;
        assert_eq!(
            scanner.snapshot().len(),
            MAX_RECEIVERS,
            "the list is capped"
        );

        // A full list still admits a fresh receiver by evicting an old slot.
        send_beacon(200, "Fresh honest receiver");
        tokio::time::timeout(Duration::from_secs(3), async {
            while !scanner
                .snapshot()
                .iter()
                .any(|r| r.name == "Fresh honest receiver")
            {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("a fresh beacon evicts an old slot instead of being dropped");
        assert_eq!(scanner.snapshot().len(), MAX_RECEIVERS);
        scanner.stop();
    }

    /// Connect, read the challenge, and drop without revealing: one grinding try.
    async fn abandon_after_challenge(addr: &NodeAddr) {
        let (endpoint, mut send, mut recv) = raw_sender(addr).await;
        write_frame(&mut send, &hello(&random_nonce().unwrap()))
            .await
            .unwrap();
        assert!(matches!(
            next_frame(&mut recv).await,
            WireMsg::Challenge { .. }
        ));
        drop(send);
        drop(recv);
        endpoint.close().await;
    }

    async fn wait_until_lan_stopped(host: &ReceiverHost) {
        let mut rx = host.lan_stopped_watch();
        tokio::time::timeout(Duration::from_secs(5), async {
            while !*rx.borrow() {
                rx.changed().await.expect("host alive");
            }
        })
        .await
        .expect("LAN receive should pause after too many abandoned challenges");
    }

    async fn wait_until_lan_resumed(host: &ReceiverHost) {
        let mut rx = host.lan_stopped_watch();
        tokio::time::timeout(Duration::from_secs(10), async {
            while *rx.borrow() {
                rx.changed().await.expect("host alive");
            }
        })
        .await
        .expect("LAN receive should auto-resume after cooldown");
    }

    #[test]
    fn cooldown_backoff_grows_monotonically_and_is_capped() {
        let base = Duration::from_secs(60);
        assert_eq!(cooldown_for_round(base, 0), Duration::from_secs(60));
        assert_eq!(cooldown_for_round(base, 1), Duration::from_secs(120));
        assert_eq!(cooldown_for_round(base, 2), Duration::from_secs(240));
        assert_eq!(cooldown_for_round(base, 100), LAN_ABANDON_COOLDOWN_MAX);
        let mut prev = Duration::ZERO;
        for r in 0..32 {
            let d = cooldown_for_round(base, r);
            assert!(d >= prev);
            prev = d;
        }
    }

    #[tokio::test]
    async fn abandoned_challenges_pause_then_auto_resume_lan_receive() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        // Two abandoned challenges are below the cap: LAN receive stays up.
        for _ in 0..MAX_ABANDONED_CHALLENGES - 1 {
            abandon_after_challenge(&addr).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!host.lan_stopped());

        // The third abandoned challenge triggers a cooldown pause (not a kill).
        abandon_after_challenge(&addr).await;
        wait_until_lan_stopped(&host).await;
        assert!(host.lan_stopped());
        assert!(
            host.beacons_live(),
            "beacons stay alive during cooldown pause"
        );

        // During cooldown no challenge goes out to a new connection.
        assert!(
            SenderSession::connect_addr(addr.clone(), "Early phone")
                .await
                .is_err(),
            "no challenge issued while paused"
        );
        assert!(taps.try_recv().is_err());

        // After the short test cooldown it resumes automatically, beacons up,
        // and an honest phone gets its challenge/prompt and completes.
        wait_until_lan_resumed(&host).await;
        assert!(!host.lan_stopped());
        assert!(host.beacons_live());

        let connect = tokio::spawn({
            let addr = addr.clone();
            async move { SenderSession::connect_addr(addr, "Honest phone").await }
        });
        let tap = tokio::time::timeout(Duration::from_secs(10), taps.recv())
            .await
            .expect("honest sender reached prompt after auto-resume")
            .expect("tap channel open");
        tap.respond(false);
        let session = tokio::time::timeout(Duration::from_secs(10), connect)
            .await
            .expect("sender finished after auto-resume")
            .unwrap()
            .unwrap();
        let _ = session.confirm().await;
        assert!(!host.lan_stopped());
        host.stop().await;
    }

    #[tokio::test]
    async fn parallel_abandoned_challenges_cannot_exceed_the_cap() {
        let (host, _taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        // Open more connections at once than the cap, read every challenge
        // that is issued, and hold them all open without revealing.
        let mut held = Vec::new();
        let mut challenges = 0;
        for _ in 0..MAX_ABANDONED_CHALLENGES + 3 {
            let (endpoint, mut send, recv) = raw_sender(&addr).await;
            write_frame(&mut send, &hello(&random_nonce().unwrap()))
                .await
                .unwrap();
            held.push((endpoint, send, recv));
        }
        // Give the receiver time to answer whatever it is willing to answer.
        tokio::time::sleep(Duration::from_secs(3)).await;
        for (_, _, recv) in held.iter_mut() {
            if let Ok(Ok(WireMsg::Challenge { .. })) =
                tokio::time::timeout(Duration::from_millis(50), read_frame(recv)).await
            {
                challenges += 1;
            }
        }
        assert!(
            challenges <= MAX_ABANDONED_CHALLENGES as usize,
            "parallel connections collected {challenges} challenges"
        );
        assert!(challenges >= 1);
        drop(held);
        wait_until_lan_stopped(&host).await;
        host.stop().await;
    }

    /// Send a Hello on an open stream and time how long the challenge takes.
    async fn time_to_challenge(
        send: &mut iroh035::endpoint::SendStream,
        recv: &mut iroh035::endpoint::RecvStream,
    ) -> Duration {
        let started = Instant::now();
        write_frame(send, &hello(&random_nonce().unwrap()))
            .await
            .unwrap();
        assert!(matches!(next_frame(recv).await, WireMsg::Challenge { .. }));
        started.elapsed()
    }

    #[tokio::test]
    async fn challenge_rate_limit_spaces_attempts_but_not_the_first() {
        let (host, _taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        // Connections are opened before timing, so QUIC setup time (slow on
        // loaded CI runners) is not counted: only Hello -> Challenge is.
        let (_e1, mut send1, mut recv1) = raw_sender(&addr).await;
        let (_e2, mut send2, mut recv2) = raw_sender(&addr).await;
        let (_e3, mut send3, mut recv3) = raw_sender(&addr).await;

        // A normal single attempt is not delayed by the rate limit.
        let first = time_to_challenge(&mut send1, &mut recv1).await;
        assert!(
            first < CHALLENGE_MIN_INTERVAL,
            "first challenge took {first:?}"
        );

        // The next challenge, asked for straight away, waits out the minimum
        // spacing since the first one.
        let second = time_to_challenge(&mut send2, &mut recv2).await;
        assert!(
            first + second >= CHALLENGE_MIN_INTERVAL,
            "second challenge came {second:?} after a first that took {first:?}"
        );

        // Once the spacing has passed, a later challenge is not delayed.
        tokio::time::sleep(CHALLENGE_MIN_INTERVAL).await;
        let third = time_to_challenge(&mut send3, &mut recv3).await;
        assert!(
            third < CHALLENGE_MIN_INTERVAL,
            "challenge after the spacing passed took {third:?}"
        );
        assert!(!host.lan_stopped());
        host.stop().await;
    }

    #[tokio::test]
    async fn completed_reveals_do_not_count_as_abandoned() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();
        // Rejected confirmations finished the handshake, so they are not
        // abandoned challenges even when there are more of them than the cap.
        for _ in 0..MAX_ABANDONED_CHALLENGES + 1 {
            let connect = tokio::spawn({
                let addr = addr.clone();
                async move { SenderSession::connect_addr(addr, "Phone").await.unwrap() }
            });
            let tap = taps.recv().await.unwrap();
            tap.respond(false);
            let session = connect.await.unwrap();
            let _ = session.confirm().await;
        }
        assert!(!host.lan_stopped());
        host.stop().await;
    }

    #[tokio::test]
    async fn busy_slot_rejects_before_challenge_without_leaking_nonce() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        let s1 = tokio::spawn({
            let addr = addr.clone();
            async move {
                let session = SenderSession::connect_addr(addr, "Phone 1").await.unwrap();
                session.confirm().await
            }
        });
        let tap1 = taps.recv().await.unwrap();

        // While the confirmation slot is held, another connection gets Busy
        // straight after Hello — never a Challenge with a receiver nonce.
        let (_ep2, mut send2, mut recv2) = raw_sender(&addr).await;
        write_frame(&mut send2, &hello(&random_nonce().unwrap()))
            .await
            .unwrap();
        assert!(
            matches!(next_frame(&mut recv2).await, WireMsg::Busy),
            "expected Busy without issuing a Challenge"
        );
        assert!(!host.lan_stopped());

        tap1.respond(true);
        assert_eq!(s1.await.unwrap().unwrap(), "DCACCEPT1:secret");
        host.stop().await;
    }

    #[tokio::test]
    async fn concurrent_busy_race_counts_loser_toward_abandoned_cap() {
        let (host, mut taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let addr = host.node_addr().clone();

        for round in 0..MAX_ABANDONED_CHALLENGES {
            let nonce_a = random_nonce().unwrap();
            let nonce_b = random_nonce().unwrap();

            // Both connections pass busy.load() while the slot is free.
            let (_ea, mut send_a, mut recv_a) = raw_sender(&addr).await;
            let (_eb, mut send_b, mut recv_b) = raw_sender(&addr).await;

            write_frame(&mut send_a, &hello(&nonce_a)).await.unwrap();
            assert!(matches!(
                next_frame(&mut recv_a).await,
                WireMsg::Challenge { .. }
            ));

            write_frame(&mut send_b, &hello(&nonce_b)).await.unwrap();
            // On the final round (abandoned == MAX - 1), B waits in admit()
            // until A reveals and frees its outstanding slot; on earlier rounds
            // B receives its Challenge concurrently before A reveals.
            if round < MAX_ABANDONED_CHALLENGES - 1 {
                assert!(matches!(
                    next_frame(&mut recv_b).await,
                    WireMsg::Challenge { .. }
                ));
            }

            // A reveals first and wins the busy slot.
            write_frame(
                &mut send_a,
                &WireMsg::Reveal {
                    v: PROTOCOL_VERSION,
                    sender_nonce: HEXLOWER.encode(&nonce_a),
                },
            )
            .await
            .unwrap();
            let tap = taps.recv().await.unwrap();

            if round == MAX_ABANDONED_CHALLENGES - 1 {
                assert!(matches!(
                    next_frame(&mut recv_b).await,
                    WireMsg::Challenge { .. }
                ));
            }

            // B reveals second, loses busy.swap(true), gets Busy, and its
            // unrevealed challenge counts toward MAX_ABANDONED_CHALLENGES.
            write_frame(
                &mut send_b,
                &WireMsg::Reveal {
                    v: PROTOCOL_VERSION,
                    sender_nonce: HEXLOWER.encode(&nonce_b),
                },
            )
            .await
            .unwrap();
            assert!(matches!(next_frame(&mut recv_b).await, WireMsg::Busy));

            tap.respond(false);
        }

        wait_until_lan_stopped(&host).await;
        assert!(host.lan_stopped());
        host.stop().await;
    }

    #[tokio::test]
    async fn dropping_hosts_without_stop_cancels_their_tokens() {
        let (host, _taps) = ReceiverHost::start_with_beacon_port(
            "Test CLI".to_string(),
            "DCACCEPT1:secret".to_string(),
            None,
        )
        .await
        .unwrap();
        let host_token = host.cancel.clone();
        drop(host);
        assert!(host_token.is_cancelled());

        let probe = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
        let port = probe.local_addr().unwrap().port();
        drop(probe);
        let scanner = LanScanner::start_on_port(port).unwrap();
        let scan_token = scanner.cancel.clone();
        drop(scanner);
        assert!(scan_token.is_cancelled());
    }
}

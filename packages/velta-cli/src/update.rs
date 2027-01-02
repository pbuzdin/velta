//! Self-update for the Velta CLI/TUI (#928).
//!
//! Velta CLI releases are published independently of the desktop app under
//! `cli-v*` tags. This module finds the newest such release on GitHub,
//! caches the result for a day, verifies the minisign signature on the
//! release's `SHA256SUMS.txt`, checks the downloaded binary against it and
//! swaps it in atomically.
//!
//! Nothing here opens the profile or needs the database key.

use std::fs;
use std::io::{IsTerminal, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, bail, Context, Result};
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Version this binary was built as.
pub const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
// The repository already has 100+ releases (desktop `v*` and KMP `kmp-*`), so a
// small page could miss the newest `cli-v*` release. 100 is the API maximum;
// pages are read until a short page (the end of the list) or
// MAX_RELEASE_PAGES. The list is not ordered by `cli-v*` semver, and a
// prerelease is not a stable release, so the scan must not stop at the
// first `cli-v*` tag (#968). 10 pages is 1000 releases, a safety bound.
const RELEASES_URL: &str = "https://api.github.com/repos/pbuzdin/velta/releases?per_page=100";
const RELEASES_PER_PAGE: usize = 100;
const MAX_RELEASE_PAGES: u32 = 10;
const RELEASE_BY_TAG_URL: &str = "https://api.github.com/repos/pbuzdin/velta/releases/tags/";
const TAG_PREFIX: &str = "cli-v";
const SUMS_ASSET: &str = "SHA256SUMS.txt";
const SUMS_SIG_ASSET: &str = "SHA256SUMS.txt.minisig";
/// Base64 Ed25519 minisign public key for `SHA256SUMS.txt`. The private half
/// lives in the `CLI_MINISIGN_SECRET_KEY` secret of the tag-scoped `cli-release`
/// GitHub Environment and signs sums in `velta-cli.yml` with trusted comment
/// `Velta CLI <tag> SHA256SUMS.txt` (binds the sums to one release tag).
pub const SUMS_PUBLIC_KEY: &str = "RWRoYwFcm2hzck0fHeuT0bl86VBKwoQi2venmAskcI14w9SVJw0Ya2pM";
/// Rolling versions.txt (stable= / preview= lines) on the cli-latest
/// pre-release, rewritten by velta-cli.yml on every cli-v* release. A plain
/// github.com download, so update checks do not spend the API rate limit.
const VERSIONS_URL: &str =
    "https://github.com/pbuzdin/velta/releases/download/cli-latest/versions.txt";
const DOWNLOAD_BASE: &str = "https://github.com/pbuzdin/velta/releases/download/";
const RELEASE_PAGE_BASE: &str = "https://github.com/pbuzdin/velta/releases/tag/";
const MAX_VERSIONS_BYTES: usize = 16 * 1024;
/// How long a cached check stays fresh.
pub const CACHE_TTL_SECS: u64 = 24 * 60 * 60;
const CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
/// Upper bounds on downloaded bodies.
const MAX_SUMS_BYTES: usize = 64 * 1024;
const MAX_SIG_BYTES: usize = 4 * 1024;
const MAX_BINARY_BYTES: usize = 256 * 1024 * 1024;
const MAX_NOTES_CHARS: usize = 4000;

// ---------------------------------------------------------------- versions

/// A `cli-v` release version: strict `MAJOR.MINOR.PATCH` plus an optional
/// pre-release suffix (`-preview.1`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    /// Dot-separated pre-release identifiers; empty for a stable release.
    pub pre: Vec<String>,
}

fn parse_number(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if s.len() > 1 && s.starts_with('0') {
        return None;
    }
    s.parse().ok()
}

fn valid_ident(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && !(s.bytes().all(|b| b.is_ascii_digit()) && s.len() > 1 && s.starts_with('0'))
}

impl Version {
    /// Parse `MAJOR.MINOR.PATCH[-PRE]` strictly.
    pub fn parse(s: &str) -> Option<Version> {
        if s.contains('+') {
            return None;
        }
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (s, None),
        };
        let mut parts = core.split('.');
        let major = parse_number(parts.next()?)?;
        let minor = parse_number(parts.next()?)?;
        let patch = parse_number(parts.next()?)?;
        if parts.next().is_some() {
            return None;
        }
        let pre = match pre {
            Some(p) => {
                let ids: Vec<String> = p.split('.').map(str::to_string).collect();
                if !ids.iter().all(|i| valid_ident(i)) {
                    return None;
                }
                ids
            }
            None => Vec::new(),
        };
        Some(Version {
            major,
            minor,
            patch,
            pre,
        })
    }

    /// Parse a release tag. Only `cli-v*` tags count; `v1.5.17` and
    /// `kmp-1.1.2` are other products' releases.
    pub fn from_tag(tag: &str) -> Option<Version> {
        Version::parse(tag.strip_prefix(TAG_PREFIX)?)
    }

    pub fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

impl std::fmt::Display for Version {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre.is_empty() {
            write!(f, "-{}", self.pre.join("."))?;
        }
        Ok(())
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        let core =
            (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch));
        if core != Ordering::Equal {
            return core;
        }
        match (self.pre.is_empty(), other.pre.is_empty()) {
            (true, true) => Ordering::Equal,
            // A release is newer than any of its pre-releases.
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => {
                for (a, b) in self.pre.iter().zip(other.pre.iter()) {
                    let ord = match (a.parse::<u64>(), b.parse::<u64>()) {
                        (Ok(x), Ok(y)) => x.cmp(&y),
                        // Numeric identifiers are lower than alphanumeric ones.
                        (Ok(_), Err(_)) => Ordering::Less,
                        (Err(_), Ok(_)) => Ordering::Greater,
                        _ => a.cmp(b),
                    };
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                self.pre.len().cmp(&other.pre.len())
            }
        }
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

pub fn current_version() -> Version {
    Version::parse(CURRENT_VERSION).unwrap_or(Version {
        major: 0,
        minor: 0,
        patch: 0,
        pre: Vec::new(),
    })
}

// ---------------------------------------------------------------- releases

#[derive(Debug, Clone, Deserialize)]
pub struct GhRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
}

/// A Velta CLI release worth offering.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Release {
    pub version: Version,
    pub tag_name: String,
    pub notes: String,
    pub html_url: String,
    assets: Vec<(String, String)>,
}

impl Release {
    fn from_gh(r: &GhRelease, version: Version) -> Release {
        let notes: String = r.body.clone().unwrap_or_default();
        let notes = crate::security::sanitize_terminal_text(&notes, true);
        let notes = if notes.chars().count() > MAX_NOTES_CHARS {
            let mut t: String = notes.chars().take(MAX_NOTES_CHARS).collect();
            t.push_str("\n…");
            t
        } else {
            notes
        };
        Release {
            version,
            tag_name: r.tag_name.clone(),
            notes,
            html_url: r.html_url.clone(),
            assets: r
                .assets
                .iter()
                .map(|a| (a.name.clone(), a.browser_download_url.clone()))
                .collect(),
        }
    }

    fn asset_url(&self, name: &str) -> Option<&str> {
        self.assets
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, u)| u.as_str())
    }
}

/// Newest release in a GitHub releases listing that is a `cli-v*` release.
/// Drafts never count. Without `include_pre`, neither do GitHub
/// pre-releases or tags with a pre-release suffix.
pub fn pick_latest(releases: &[GhRelease], include_pre: bool) -> Option<Release> {
    let mut best: Option<Release> = None;
    for r in releases {
        if r.draft {
            continue;
        }
        let Some(v) = Version::from_tag(&r.tag_name) else {
            continue;
        };
        if !include_pre && (r.prerelease || v.is_prerelease()) {
            continue;
        }
        if best.as_ref().is_none_or(|b| v > b.version) {
            best = Some(Release::from_gh(r, v));
        }
    }
    best
}

fn client(timeout: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .user_agent(format!("velta-cli/{CURRENT_VERSION}"))
        .timeout(timeout)
        .https_only(true)
        .build()
        .context("cannot build the HTTPS client")
}

/// Parse versions.txt: key=value lines, ignoring blank lines, #
/// comments and unknown keys. A channel counts only with a valid cli-v*
/// tag, and stable only with a stable version.
pub fn parse_versions_txt(text: &str) -> (Option<String>, Option<String>) {
    let mut stable = None;
    let mut preview = None;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim();
        let Some(v) = Version::from_tag(value) else {
            continue;
        };
        match key.trim() {
            "stable" if !v.is_prerelease() => stable = Some(value.to_string()),
            "preview" => preview = Some(value.to_string()),
            _ => {}
        }
    }
    (stable, preview)
}

/// A release described only by its tag: asset URLs follow the fixed
/// releases/download/<tag>/<asset> layout, so no API call is needed.
/// Release notes are not available this way.
fn release_from_tag(tag: &str, version: Version) -> Release {
    let mut assets = vec![
        (
            SUMS_ASSET.to_string(),
            format!("{DOWNLOAD_BASE}{tag}/{SUMS_ASSET}"),
        ),
        (
            SUMS_SIG_ASSET.to_string(),
            format!("{DOWNLOAD_BASE}{tag}/{SUMS_SIG_ASSET}"),
        ),
    ];
    for platform in [
        "linux-x86_64",
        "macos-arm64",
        "windows-x86_64",
        "android-arm64",
    ] {
        for graphics in [false, true] {
            let name = asset_name(platform, graphics);
            let url = format!("{DOWNLOAD_BASE}{tag}/{name}");
            assets.push((name, url));
        }
    }
    Release {
        version,
        tag_name: tag.to_string(),
        notes: String::new(),
        html_url: format!("{RELEASE_PAGE_BASE}{tag}"),
        assets,
    }
}

/// Newest release named by versions.txt for this channel. Stable takes
/// stable=; preview takes the higher of stable= and preview=, so a
/// preview install is not left behind by a newer stable. None when the
/// file names nothing usable, so the caller falls back to the API.
pub fn pick_from_versions_txt(text: &str, include_pre: bool) -> Option<Release> {
    let (stable, preview) = parse_versions_txt(text);
    let mut tags: Vec<String> = stable.into_iter().collect();
    if include_pre {
        tags.extend(preview);
    }
    tags.into_iter()
        .filter_map(|t| Version::from_tag(&t).map(|v| (t, v)))
        .max_by(|a, b| a.1.cmp(&b.1))
        .map(|(t, v)| release_from_tag(&t, v))
}

async fn fetch_versions_txt(include_pre: bool) -> Option<Release> {
    let resp = client(CHECK_TIMEOUT)
        .ok()?
        .get(VERSIONS_URL)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let body = resp.bytes().await.ok()?;
    if body.len() > MAX_VERSIONS_BYTES {
        return None;
    }
    pick_from_versions_txt(std::str::from_utf8(&body).ok()?, include_pre)
}

/// Request the next page only while this one was full and the bound remains.
/// A `cli-v*` tag on the page is not a reason to stop.
fn should_fetch_next(page_len: usize, pages_read: u32) -> bool {
    page_len >= RELEASES_PER_PAGE && pages_read < MAX_RELEASE_PAGES
}

/// Releases the scan keeps from pages already fetched, in listing order.
/// Later pages are ignored once a short page ends the list or the bound is hit.
fn releases_considered(pages: &[Vec<GhRelease>]) -> Vec<GhRelease> {
    let mut all = Vec::new();
    for (i, page) in pages.iter().enumerate() {
        all.extend(page.iter().cloned());
        if !should_fetch_next(page.len(), i as u32 + 1) {
            break;
        }
    }
    all
}

/// Ask GitHub for the newest Velta CLI release: versions.txt first, then
/// the releases API if that file is missing or unusable.
pub async fn fetch_latest(include_pre: bool) -> Result<Option<Release>> {
    if let Some(r) = fetch_versions_txt(include_pre).await {
        return Ok(Some(r));
    }
    fetch_latest_from_api(include_pre).await
}

async fn fetch_latest_from_api(include_pre: bool) -> Result<Option<Release>> {
    let client = client(CHECK_TIMEOUT)?;
    let mut pages: Vec<Vec<GhRelease>> = Vec::new();
    let mut page = 1u32;
    loop {
        let resp = client
            .get(format!("{RELEASES_URL}&page={page}"))
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
            .context("cannot reach GitHub")?;
        if !resp.status().is_success() {
            bail!("GitHub answered {} for the release list", resp.status());
        }
        let list: Vec<GhRelease> = resp.json().await.context("unreadable release list")?;
        let len = list.len();
        pages.push(list);
        if !should_fetch_next(len, page) {
            break;
        }
        page += 1;
    }
    let truncated = pages.len() as u32 >= MAX_RELEASE_PAGES
        && pages.last().is_some_and(|p| p.len() >= RELEASES_PER_PAGE);
    let all = releases_considered(&pages);
    if truncated {
        eprintln!(
            "velta: stopped scanning GitHub releases after {MAX_RELEASE_PAGES} pages; a newer {TAG_PREFIX}* release may be past that bound"
        );
    } else if !all.iter().any(|r| r.tag_name.starts_with(TAG_PREFIX)) {
        eprintln!(
            "velta: scanned {} releases and found none tagged {TAG_PREFIX}*",
            all.len()
        );
    }
    Ok(pick_latest(&all, include_pre))
}

/// Look up one `cli-v*` release by tag.
pub async fn fetch_tag(tag: &str) -> Result<Release> {
    let Some(v) = Version::from_tag(tag) else {
        bail!("'{tag}' is not a Velta CLI release tag (expected cli-vMAJOR.MINOR.PATCH)");
    };
    let url = format!("{RELEASE_BY_TAG_URL}{tag}");
    let resp = client(CHECK_TIMEOUT)?
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .context("cannot reach GitHub")?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        bail!("no release {tag} on GitHub");
    }
    if !resp.status().is_success() {
        bail!("GitHub answered {} for {tag}", resp.status());
    }
    let r: GhRelease = resp.json().await.context("unreadable release")?;
    if r.draft {
        bail!("release {tag} is still a draft");
    }
    Ok(Release::from_gh(&r, v))
}

async fn download(url: &str, max: usize) -> Result<Vec<u8>> {
    if !url.starts_with("https://") {
        bail!("refusing a non-HTTPS download");
    }
    let mut resp = client(DOWNLOAD_TIMEOUT)?
        .get(url)
        .send()
        .await
        .context("download failed")?;
    if !resp.status().is_success() {
        bail!("download failed: HTTP {}", resp.status());
    }
    if resp.content_length().is_some_and(|n| n > max as u64) {
        bail!("download is larger than expected");
    }
    let mut body = Vec::new();
    while let Some(chunk) = resp.chunk().await.context("download interrupted")? {
        if body.len() + chunk.len() > max {
            bail!("download is larger than expected");
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

// ---------------------------------------------------------------- cache

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Cache {
    #[serde(default)]
    pub checked_at_unix: u64,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub tag_name: Option<String>,
    #[serde(default)]
    pub release_notes: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub dismissed_version: Option<String>,
    /// Whether the cached result included pre-releases.
    #[serde(default)]
    pub prerelease: bool,
}

pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl Cache {
    pub fn is_fresh(&self, now: u64) -> bool {
        self.checked_at_unix != 0
            && now >= self.checked_at_unix
            && now - self.checked_at_unix < CACHE_TTL_SECS
    }

    /// The cached newer version, unless it was dismissed.
    pub fn available(&self, current: &Version) -> Option<Version> {
        let latest = Version::parse(self.latest_version.as_deref()?)?;
        if latest <= *current {
            return None;
        }
        if self.dismissed_version.as_deref() == Some(latest.to_string().as_str()) {
            return None;
        }
        Some(latest)
    }

    fn record(&mut self, latest: Option<&Release>, include_pre: bool, now: u64) {
        self.checked_at_unix = now;
        self.prerelease = include_pre;
        match latest {
            Some(r) => {
                self.latest_version = Some(r.version.to_string());
                self.tag_name = Some(r.tag_name.clone());
                self.release_notes = Some(r.notes.clone());
                self.html_url = Some(r.html_url.clone());
            }
            None => {
                self.latest_version = None;
                self.tag_name = None;
                self.release_notes = None;
                self.html_url = None;
            }
        }
    }
}

/// Cache file: inside `--data-dir` when given, else the user cache dir
/// (`~/.cache/velta-cli/update-check.json` on Linux and Termux).
/// `None` when no user cache directory is set: never fall back to a shared
/// temp dir where another user could plant the cache file.
pub fn cache_path(data_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(d) = data_dir {
        return Some(d.join("velta-cli-update-check.json"));
    }
    cache_root().map(|r| r.join("velta-cli").join("update-check.json"))
}

fn cache_root() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    #[cfg(target_os = "windows")]
    {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        cache_root_from(home, local, None)
    }
    #[cfg(target_os = "macos")]
    {
        cache_root_from(home, None, None)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        cache_root_from(home, None, std::env::var_os("XDG_CACHE_HOME"))
    }
}

fn cache_root_from(
    home: Option<PathBuf>,
    local_appdata: Option<PathBuf>,
    xdg: Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    let abs = |p: PathBuf| p.is_absolute().then_some(p);
    #[cfg(target_os = "windows")]
    {
        let _ = (home, xdg);
        local_appdata.and_then(abs)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = (local_appdata, xdg);
        home.and_then(abs).map(|h| h.join("Library/Caches"))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = local_appdata;
        xdg.map(PathBuf::from)
            .and_then(abs)
            .or_else(|| home.and_then(abs).map(|h| h.join(".cache")))
    }
}

pub fn load_cache(path: &Path) -> Cache {
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub fn save_cache(path: &Path, cache: &Cache) -> Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    // Unique per attempt: every plain CLI command can detach a refresh-cache
    // child while the cache is stale, and concurrent writers sharing one
    // fixed tmp name have published truncated caches (#968).
    let tmp = path.with_extension(format!("json.tmp-{}-{}", std::process::id(), now_unix()));
    let write = fs::write(&tmp, serde_json::to_vec_pretty(cache)?);
    if let Err(e) = write.and_then(|()| fs::rename(&tmp, path)) {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(())
}

pub fn dismiss(path: &Path, version: &str) -> Result<()> {
    let mut c = load_cache(path);
    c.dismissed_version = Some(version.to_string());
    save_cache(path, &c)
}

/// Is `VELTA_NO_UPDATE_CHECK` set to a truthy value?
pub fn env_opt_out(value: Option<&str>) -> bool {
    matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

pub fn checks_disabled(flag: bool) -> bool {
    flag || env_opt_out(std::env::var("VELTA_NO_UPDATE_CHECK").ok().as_deref())
}

// ---------------------------------------------------------------- assets

/// Release asset platform name for this build, if it is one of the four
/// published targets.
pub fn platform_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("linux", "x86_64") => Some("linux-x86_64"),
        ("macos", "aarch64") => Some("macos-arm64"),
        ("windows", "x86_64") => Some("windows-x86_64"),
        ("android", "aarch64") => Some("android-arm64"),
        _ => None,
    }
}

pub fn current_platform() -> Option<&'static str> {
    platform_for(std::env::consts::OS, std::env::consts::ARCH)
}

/// Release asset file name, e.g. `velta-graphics-windows-x86_64.exe`.
pub fn asset_name(platform: &str, graphics: bool) -> String {
    let variant = if graphics { "velta-graphics" } else { "velta" };
    let exe = if platform.starts_with("windows") {
        ".exe"
    } else {
        ""
    };
    format!("{variant}-{platform}{exe}")
}

pub fn current_asset_name() -> Result<String> {
    let p = current_platform().ok_or_else(|| {
        anyhow!(
            "no Velta CLI release is published for {}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    })?;
    Ok(asset_name(p, cfg!(feature = "graphics")))
}

/// Find the hash recorded for exactly `name` in a `SHA256SUMS.txt`.
pub fn expected_sha256(sums: &str, name: &str) -> Result<String> {
    let mut found: Option<String> = None;
    for line in sums.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Some((hash, file)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        let file = file.trim_start().trim_start_matches('*');
        if file != name {
            continue;
        }
        let hash = hash.to_ascii_lowercase();
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("SHA256SUMS.txt has an invalid hash for {name}");
        }
        if found.as_ref().is_some_and(|f| *f != hash) {
            bail!("SHA256SUMS.txt lists {name} twice with different hashes");
        }
        found = Some(hash);
    }
    found.ok_or_else(|| anyhow!("SHA256SUMS.txt has no entry for {name}"))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Verify the detached minisign signature over the exact bytes of
/// `SHA256SUMS.txt` for release `tag`. Only prehashed Ed25519 signatures are
/// accepted (legacy mode off); key id and the global signature over the
/// trusted comment are checked, and the authenticated trusted comment must
/// name `tag` so signed files from another release cannot be replayed here.
pub fn verify_sums_signature(sums: &[u8], sig_text: &str, tag: &str) -> Result<()> {
    verify_sums_signature_with(sums, sig_text, tag, SUMS_PUBLIC_KEY)
}

fn verify_sums_signature_with(
    sums: &[u8],
    sig_text: &str,
    tag: &str,
    pubkey_b64: &str,
) -> Result<()> {
    let key = PublicKey::from_base64(pubkey_b64).context("invalid embedded minisign public key")?;
    let sig = Signature::decode(sig_text).context("invalid SHA256SUMS.txt.minisig file")?;
    key.verify(sums, &sig, false).map_err(|e| {
        anyhow!("SHA256SUMS.txt signature verification failed ({e}). Nothing was changed.")
    })?;
    let expected_comment = format!("Velta CLI {tag} SHA256SUMS.txt");
    if sig.trusted_comment() != expected_comment {
        bail!(
            "SHA256SUMS.txt.minisig trusted comment does not match release {tag} (expected '{expected_comment}'). Nothing was changed."
        );
    }
    Ok(())
}

/// Check `bytes` against the `name` entry of `sums`.
pub fn verify_sha256(bytes: &[u8], sums: &str, name: &str) -> Result<()> {
    let expected = expected_sha256(sums, name)?;
    let actual = sha256_hex(bytes);
    if actual != expected {
        bail!(
            "SHA-256 mismatch for {name}: expected {expected}, got {actual}. Nothing was changed."
        );
    }
    Ok(())
}

// ---------------------------------------------------------------- install location

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Managed {
    Homebrew,
    System,
}

/// Is this executable path managed by a package manager or the system?
pub fn managed_install(path: &Path) -> Option<Managed> {
    let s = path.to_string_lossy().replace('\\', "/");
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("/opt/homebrew/")
        || lower.contains("/cellar/")
        || lower.starts_with("/home/linuxbrew/")
        || lower.contains("/linuxbrew/.linuxbrew/")
        || lower.contains("/scoop/apps/")
        || lower.contains("/chocolatey/")
    {
        return Some(Managed::Homebrew);
    }
    if lower.starts_with("/usr/bin/")
        || lower.starts_with("/usr/lib/")
        || lower.starts_with("/usr/sbin/")
        || lower.starts_with("/bin/")
        || lower.starts_with("/nix/store/")
        || lower.starts_with("/snap/")
        || lower.starts_with("/data/data/com.termux/files/usr/bin/")
    {
        return Some(Managed::System);
    }
    None
}

fn managed_message(m: &Managed, path: &Path) -> String {
    match m {
        Managed::Homebrew => format!(
            "{} looks like a Homebrew (or other package manager) install. Update it with that package manager, e.g. 'brew upgrade', or pass --force to replace it anyway.",
            path.display()
        ),
        Managed::System => format!(
            "{} is in a system directory. Update it with your package manager, or pass --force to replace it anyway.",
            path.display()
        ),
    }
}

// ---------------------------------------------------------------- replacing the binary

/// Where the current binary is parked during a Windows swap. Unique per
/// attempt: a stale parked file still held open by a running instance must
/// not block the next update by occupying a fixed name (#967).
#[cfg(windows)]
fn old_path(exe: &Path) -> PathBuf {
    let mut s = exe.as_os_str().to_owned();
    s.push(format!(".old-{}-{}", std::process::id(), now_unix()));
    PathBuf::from(s)
}

/// `<exe>.prev`: the binary from before the last update or rollback.
/// Separate from the Windows `<exe>.old` swap file, which is cleaned up.
pub fn prev_path(exe: &Path) -> PathBuf {
    let mut s = exe.as_os_str().to_owned();
    s.push(".prev");
    PathBuf::from(s)
}

/// Stage a copy of `exe` in a temp file next to it without touching
/// `<exe>.prev`. The staged file is moved to `<exe>.prev` only after the
/// executable swap succeeds, so a failed swap leaves `.prev` intact.
fn stage_previous(exe: &Path) -> Result<Option<PathBuf>> {
    if !exe.exists() {
        return Ok(None);
    }
    let dir = exe
        .parent()
        .ok_or_else(|| anyhow!("cannot find the directory of {}", exe.display()))?;
    static STAGE_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = STAGE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(
        ".velta-prev-{}-{}-{seq}",
        std::process::id(),
        now_unix()
    ));
    let copy = (|| -> Result<()> {
        fs::copy(exe, &tmp).with_context(|| format!("cannot back up {}", exe.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    })();
    if let Err(e) = copy {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(Some(tmp))
}

/// Clean up after a previous Windows update.
///
/// A crash between the two swap renames removes the install binary, so
/// that path cannot start itself and this cannot run from it. It runs
/// when some binary does start: the install path once it exists again,
/// or a parked `<exe>.old` / `<exe>.old-<pid>-<ts>` copy the user runs.
/// A parked copy is mapped back to `<exe>` so its siblings are found.
/// If `<exe>` is then missing, the newest parked copy is restored;
/// if `<exe>` is present, parked leftovers are removed.
pub fn cleanup_old_exe() {
    if let Ok(exe) = std::env::current_exe() {
        cleanup_parked(&install_exe_path(&exe));
    }
}

/// Parked ids `(pid, unix secs)` when `file_name` is `<exe_name>.old`
/// (legacy, ids 0) or `<exe_name>.old-<pid>-<ts>`. Otherwise `None`.
fn parked_ids(file_name: &str, exe_name: &str) -> Option<(u64, u64)> {
    let rest = file_name.strip_prefix(exe_name)?;
    if rest == ".old" {
        return Some((0, 0));
    }
    let rest = rest.strip_prefix(".old-")?;
    let (pid, ts) = rest.split_once('-')?;
    if pid.is_empty()
        || ts.is_empty()
        || !pid.bytes().all(|b| b.is_ascii_digit())
        || !ts.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((pid.parse().ok()?, ts.parse().ok()?))
}

/// If `current` is a parked copy, the install path it belongs to.
/// Otherwise `current` itself. The missing install binary cannot be
/// `current_exe`, so recovery depends on starting a parked copy.
fn install_exe_path(current: &Path) -> PathBuf {
    let Some(name) = current.file_name().and_then(|n| n.to_str()) else {
        return current.to_path_buf();
    };
    if let Some(base) = name.strip_suffix(".old") {
        if !base.is_empty() {
            return current.with_file_name(base);
        }
    }
    if let Some(idx) = name.rfind(".old-") {
        let base = &name[..idx];
        if !base.is_empty() && parked_ids(name, base).is_some() {
            return current.with_file_name(base);
        }
    }
    current.to_path_buf()
}

/// Newest parked copy last: modification time, then the timestamp and
/// pid in the name. Filename order is not chronological (`.old-9-…`
/// sorts after `.old-10-…`).
fn parked_rank(path: &Path, exe_name: &str) -> (SystemTime, u64, u64) {
    let mtime = fs::metadata(path)
        .and_then(|m| m.modified())
        .unwrap_or(UNIX_EPOCH);
    let ids = path
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|n| parked_ids(n, exe_name))
        .unwrap_or((0, 0));
    (mtime, ids.1, ids.0)
}

/// The working half of [`cleanup_old_exe`], taking the install path so
/// tests can drive it without being the binary under cleanup.
fn cleanup_parked(exe: &Path) {
    let (dir, name) = match (exe.parent(), exe.file_name()) {
        (Some(dir), Some(name)) => (dir.to_path_buf(), name.to_string_lossy().into_owned()),
        _ => return,
    };
    let mut olds: Vec<PathBuf> = match fs::read_dir(&dir) {
        Ok(entries) => entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| parked_ids(n, &name).is_some())
            })
            .collect(),
        Err(_) => return,
    };
    if olds.is_empty() {
        return;
    }
    olds.sort_by_key(|p| parked_rank(p, &name));
    if !exe.exists() {
        // Crash between the two swap renames: restore the newest parked
        // binary so the install is not left without a velta (#967).
        // A failed restore must not fall through and delete the parked
        // copies: they are the last good binary.
        let newest = olds.pop().expect("non-empty checked above");
        if fs::rename(&newest, exe).is_ok() {
            for p in &olds {
                let _ = fs::remove_file(p);
            }
        }
        return;
    }
    for p in olds {
        let _ = fs::remove_file(p);
    }
}

/// Put `new_bytes` in place of the executable `exe`.
///
/// If `exe` exists, its current bytes are staged first and moved to
/// `<exe>.prev` only after the swap succeeds, so a failed swap leaves both
/// `exe` and the previous `<exe>.prev` intact. The new file is written next to
/// `exe` first. On Unix it is renamed over `exe` (a running binary keeps its
/// old inode). On Windows a running `.exe` cannot be overwritten, so the
/// current one is renamed to `<exe>.old` first and the new one moved into place.
pub fn replace_executable(exe: &Path, new_bytes: &[u8]) -> Result<()> {
    replace_executable_with(exe, new_bytes, &|from, to| fs::rename(from, to))
}

fn replace_executable_with<F>(exe: &Path, new_bytes: &[u8], rename: &F) -> Result<()>
where
    F: Fn(&Path, &Path) -> std::io::Result<()>,
{
    let dir = exe
        .parent()
        .ok_or_else(|| anyhow!("cannot find the directory of {}", exe.display()))?;
    static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = dir.join(format!(
        ".velta-update-{}-{}-{seq}",
        std::process::id(),
        now_unix()
    ));
    let write = (|| -> Result<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .with_context(|| format!("cannot write to {}", dir.display()))?;
        f.write_all(new_bytes)?;
        f.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o755))?;
        }
        Ok(())
    })();
    if let Err(e) = write {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    // Keep the current binary for `velta update --rollback`. A rollback goes
    // through here too, so it swaps `<exe>` and `<exe>.prev` and is reversible.
    let staged = match stage_previous(exe) {
        Ok(s) => s,
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
    };
    let cleanup_temps = || {
        let _ = fs::remove_file(&tmp);
        if let Some(s) = &staged {
            let _ = fs::remove_file(s);
        }
    };

    #[cfg(windows)]
    let result = (|| -> Result<()> {
        // Parked under a unique name, so a stale `.old-…` still held open by
        // a running instance cannot occupy the name and abort the update
        // (#967). If a crash lands between the two renames, the install
        // path is gone and cannot start itself; cleanup_old_exe restores a
        // parked copy only when a parked copy (or a later install) starts.
        let old = old_path(exe);
        rename(exe, &old).with_context(|| format!("cannot move {} aside", exe.display()))?;
        if let Err(e) = rename(&tmp, exe) {
            let _ = rename(&old, exe);
            return Err(e).with_context(|| format!("cannot install {}", exe.display()));
        }
        // Fails while the old image is still running; cleaned up next start.
        let _ = fs::remove_file(&old);
        Ok(())
    })();
    #[cfg(not(windows))]
    let result = rename(&tmp, exe).with_context(|| format!("cannot replace {}", exe.display()));

    if let Err(e) = result {
        cleanup_temps();
        return Err(e);
    }
    if let Some(staged) = staged {
        let prev = prev_path(exe);
        if let Err(e) = rename(&staged, &prev) {
            let _ = fs::remove_file(&staged);
            // Post-swap failure: the new binary is ALREADY installed and the
            // old `.prev` (if any) is still intact. Returning Err here told
            // the user the update failed although `exe` was replaced. Warn
            // and report success instead.
            eprintln!(
                "warning: new binary installed, but could not save previous version to {}: {e:#}",
                prev.display()
            );
        }
    }
    Ok(())
}

/// Restore `<exe>.prev` over `exe`, offline. The replaced binary becomes the
/// new `<exe>.prev`, so running the rollback again returns to it.
pub fn rollback_executable(exe: &Path) -> Result<()> {
    let prev = prev_path(exe);
    if !prev.is_file() {
        bail!("no previous version saved at {}", prev.display());
    }
    let bytes = fs::read(&prev).with_context(|| format!("cannot read {}", prev.display()))?;
    replace_executable(exe, &bytes)
}

/// `velta update --rollback`.
fn run_rollback(force: bool, json: bool) -> Result<()> {
    let exe = running_exe_path()?;
    if !force {
        if let Some(m) = managed_install(&exe) {
            bail!("{}", managed_message(&m, &exe));
        }
    }
    rollback_executable(&exe)?;
    if json {
        println!(
            "{}",
            serde_json::json!({"rolledBack": true, "previous": prev_path(&exe)})
        );
    } else {
        println!(
            "Rolled back to the previous velta binary. Run 'velta update --rollback' again to undo."
        );
    }
    Ok(())
}

// ---------------------------------------------------------------- update flow

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Downloading,
    Verifying,
    Installing,
}

/// Linux and Android/Termux report the running executable through
/// `/proc/self/exe`. Once that file has been renamed away (as an atomic
/// update does), the link reads `<path> (deleted)`, and starting that path
/// fails. Drop the suffix so the path names the file now at that location.
pub fn strip_deleted_suffix(path: PathBuf) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::{OsStrExt, OsStringExt};
        let bytes = path.as_os_str().as_bytes();
        if let Some(stripped) = bytes.strip_suffix(b" (deleted)") {
            return PathBuf::from(std::ffi::OsString::from_vec(stripped.to_vec()));
        }
    }
    path
}

/// Path of the running executable, captured before it is replaced.
///
/// Call this before [`replace_executable`]: afterwards `current_exe` can
/// return `<path> (deleted)` on Linux and Termux.
pub fn running_exe_path() -> Result<PathBuf> {
    let exe = std::env::current_exe().context("cannot find the running executable")?;
    let exe = strip_deleted_suffix(exe);
    Ok(fs::canonicalize(&exe).unwrap_or(exe))
}

/// Path to start after an update. `installed` is the target captured before
/// the swap; the `current_exe` fallback is only used if that path was lost,
/// and a trailing ` (deleted)` is stripped either way.
pub fn restart_path(installed: Option<PathBuf>) -> Result<PathBuf> {
    let path = match installed {
        Some(path) => path,
        None => std::env::current_exe().context("cannot find the running executable")?,
    };
    Ok(strip_deleted_suffix(path))
}

/// Download, verify and install `release` over the running executable.
///
/// Returns the installed executable path, captured before the swap, so the
/// caller can restart into it.
pub async fn install_release(
    release: &Release,
    force: bool,
    progress: &(dyn Fn(Stage) + Sync),
) -> Result<PathBuf> {
    let exe = running_exe_path()?;
    if !force {
        if let Some(m) = managed_install(&exe) {
            bail!("{}", managed_message(&m, &exe));
        }
    }
    let name = current_asset_name()?;
    let sums_url = release
        .asset_url(SUMS_ASSET)
        .ok_or_else(|| anyhow!("release {} has no {SUMS_ASSET}", release.tag_name))?;
    let sig_url = release.asset_url(SUMS_SIG_ASSET).ok_or_else(|| {
        anyhow!(
            "release {} has no {SUMS_SIG_ASSET}; refusing to install an unsigned release",
            release.tag_name
        )
    })?;
    let bin_url = release
        .asset_url(&name)
        .ok_or_else(|| anyhow!("release {} has no asset {name}", release.tag_name))?;

    progress(Stage::Downloading);
    let sig_bytes = download(sig_url, MAX_SIG_BYTES).await?;
    let sig_text =
        std::str::from_utf8(&sig_bytes).context("SHA256SUMS.txt.minisig is not UTF-8 text")?;
    let sums_bytes = download(sums_url, MAX_SUMS_BYTES).await?;
    // Authenticate the sums before parsing them or downloading the binary.
    verify_sums_signature(&sums_bytes, sig_text, &release.tag_name)?;
    let sums = String::from_utf8(sums_bytes).context("SHA256SUMS.txt is not text")?;
    // Fail early if the entry is missing, before fetching the binary.
    expected_sha256(&sums, &name)?;
    let bytes = download(bin_url, MAX_BINARY_BYTES).await?;

    progress(Stage::Verifying);
    verify_sha256(&bytes, &sums, &name)?;

    progress(Stage::Installing);
    replace_executable(&exe, &bytes)?;
    Ok(exe)
}

/// Which release an update should go to.
pub async fn resolve_target(version: Option<&str>, prerelease: bool) -> Result<Option<Release>> {
    match version {
        Some(tag) => Ok(Some(fetch_tag(tag).await?)),
        None => fetch_latest(prerelease).await,
    }
}

#[derive(Debug, Clone, Default)]
pub struct UpdateArgs {
    pub check: bool,
    pub yes: bool,
    pub prerelease: bool,
    pub version: Option<String>,
    pub force: bool,
    /// Restore the binary saved by the last update or rollback.
    pub rollback: bool,
    /// Hidden: refresh the cache for a background check, print nothing.
    pub refresh_cache: bool,
}

async fn refresh_cache(path: &Path, include_pre: bool) -> Result<Cache> {
    let latest = fetch_latest(include_pre).await?;
    let mut cache = load_cache(path);
    cache.record(latest.as_ref(), include_pre, now_unix());
    let _ = save_cache(path, &cache);
    Ok(cache)
}

/// `velta update`.
pub async fn run_update(args: &UpdateArgs, data_dir: Option<&Path>, json: bool) -> Result<()> {
    if args.rollback {
        return run_rollback(args.force, json);
    }
    if args.refresh_cache {
        if let Some(path) = cache_path(data_dir) {
            let _ = refresh_cache(&path, false).await;
        }
        return Ok(());
    }
    let current = current_version();

    if args.check {
        let latest = resolve_target(args.version.as_deref(), args.prerelease).await?;
        if args.version.is_none() {
            if let Some(path) = cache_path(data_dir) {
                let mut cache = load_cache(&path);
                cache.record(latest.as_ref(), args.prerelease, now_unix());
                let _ = save_cache(&path, &cache);
            }
        }
        let newer = latest.as_ref().is_some_and(|r| r.version > current);
        if json {
            let v = serde_json::json!({
                "current": current.to_string(),
                "latest": latest.as_ref().map(|r| r.version.to_string()),
                "tag": latest.as_ref().map(|r| r.tag_name.clone()),
                "updateAvailable": newer,
                "url": latest.as_ref().map(|r| r.html_url.clone()),
            });
            println!("{}", serde_json::to_string(&v)?);
        } else {
            match &latest {
                Some(r) if newer => println!(
                    "Update available: {} (current {current}). Run 'velta update'.\n{}",
                    r.version, r.html_url
                ),
                Some(r) => println!(
                    "velta {current} is up to date (latest release {}).",
                    r.version
                ),
                None => println!("velta {current}: no Velta CLI release found yet."),
            }
        }
        return Ok(());
    }

    let Some(release) = resolve_target(args.version.as_deref(), args.prerelease).await? else {
        println!("velta {current}: no Velta CLI release found yet.");
        return Ok(());
    };
    let explicit = args.version.is_some();
    if !explicit && release.version <= current {
        println!("velta {current} is up to date.");
        return Ok(());
    }
    if explicit && release.version == current {
        println!("velta {current} is already {}.", release.tag_name);
        return Ok(());
    }

    let exe = std::env::current_exe().context("cannot find the running executable")?;
    let exe_real = fs::canonicalize(&exe).unwrap_or(exe);
    if !args.force {
        if let Some(m) = managed_install(&exe_real) {
            bail!("{}", managed_message(&m, &exe_real));
        }
    }

    if !args.yes {
        if json || !std::io::stdin().is_terminal() {
            bail!("pass --yes to install {} without a prompt", release.version);
        }
        eprint!(
            "Update velta {current} -> {} ({})? [y/N] ",
            release.version, release.tag_name
        );
        let _ = std::io::stderr().flush();
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        if !matches!(line.trim().to_ascii_lowercase().as_str(), "y" | "yes") {
            println!("Update cancelled.");
            return Ok(());
        }
    }

    install_release(&release, args.force, &|stage| {
        if json {
            return;
        }
        match stage {
            Stage::Downloading => eprintln!("downloading {}...", release.tag_name),
            Stage::Verifying => eprintln!("verifying SHA-256..."),
            Stage::Installing => eprintln!("installing..."),
        }
    })
    .await?;

    if json {
        println!(
            "{}",
            serde_json::json!({"previous": current.to_string(), "installed": release.version.to_string(), "tag": release.tag_name})
        );
    } else {
        println!("Updated velta {current} -> {}.", release.version);
    }
    Ok(())
}

// ---------------------------------------------------------------- background notice (CLI)

/// Should a plain CLI run look for updates at all?
pub fn cli_notice_allowed(disabled: bool, json: bool, stderr_tty: bool) -> bool {
    !disabled && !json && stderr_tty
}

/// Print the update notice from a fresh cache, or start a detached refresh
/// when the cache is stale. Never blocks on the network.
pub fn cli_notice(data_dir: Option<&Path>) {
    let Some(path) = cache_path(data_dir) else {
        return;
    };
    let cache = load_cache(&path);
    if cache.is_fresh(now_unix()) && !cache.prerelease {
        if let Some(v) = cache.available(&current_version()) {
            eprintln!(
                "Update available: {v} (current {}). Run 'velta update'.",
                current_version()
            );
        }
        return;
    }
    spawn_refresh(data_dir);
}

fn spawn_refresh(data_dir: Option<&Path>) {
    if cache_path(data_dir).is_none() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let _ = refresh_command(&exe, data_dir).spawn();
}

fn refresh_command(exe: &Path, data_dir: Option<&Path>) -> std::process::Command {
    let mut cmd = std::process::Command::new(exe);
    if let Some(d) = data_dir {
        cmd.arg("--data-dir").arg(d);
    }
    cmd.args(["update", "--refresh-cache"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        // The key this process handed to the core; the refresh needs no profile.
        .env_remove("VELTA_DB_KEY");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Own process group, so Ctrl+C on the foreground command does not
        // kill the refresh before it writes the cache.
        cmd.process_group(0);
    }
    cmd
}

// ---------------------------------------------------------------- TUI

/// Result of the TUI's startup check.
#[derive(Debug, Clone)]
pub struct TuiUpdate {
    pub version: String,
    pub tag_name: String,
    pub notes: String,
    pub html_url: String,
}

/// Check for the TUI: cached result if fresh, otherwise fetch. `None` when
/// there is nothing newer (or it was dismissed) or the check failed.
pub async fn tui_check(path: PathBuf) -> Option<TuiUpdate> {
    let cache = load_cache(&path);
    let cache = if cache.is_fresh(now_unix()) && !cache.prerelease {
        cache
    } else {
        refresh_cache(&path, false).await.ok()?
    };
    let v = cache.available(&current_version())?;
    Some(TuiUpdate {
        version: v.to_string(),
        tag_name: cache
            .tag_name
            .clone()
            .unwrap_or_else(|| format!("{TAG_PREFIX}{v}")),
        notes: cache.release_notes.clone().unwrap_or_default(),
        html_url: cache.html_url.clone().unwrap_or_default(),
    })
}

/// Install `tag` for the TUI, reporting stages over `tx`.
/// Returns the installed executable path, captured before the swap.
pub async fn tui_install(
    tag: String,
    tx: tokio::sync::mpsc::UnboundedSender<String>,
) -> Result<PathBuf> {
    let release = fetch_tag(&tag).await?;
    ensure_tui_target_version(&release.version)?;
    install_release(&release, false, &|stage| {
        let s = match stage {
            Stage::Downloading => "Downloading...",
            Stage::Verifying => "Verifying SHA-256...",
            Stage::Installing => "Installing...",
        };
        let _ = tx.send(s.to_string());
    })
    .await
}

fn ensure_tui_target_version(v: &Version) -> Result<()> {
    let current = current_version();
    if *v <= current {
        bail!("refusing to install cli-v{v}: not newer than current {current}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `fs::canonicalize` returns a `\\?\`-prefixed verbatim path on Windows;
    /// the plain form the process APIs report never matches it byte-for-byte.
    fn plain_path(p: PathBuf) -> PathBuf {
        let s = p.as_os_str().to_string_lossy().into_owned();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        match s.strip_prefix(r"\\?\") {
            Some(rest) => PathBuf::from(rest),
            None => p,
        }
    }

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    #[test]
    fn parses_cli_tags_strictly() {
        assert_eq!(Version::from_tag("cli-v0.2.0"), Some(v("0.2.0")));
        let pre = Version::from_tag("cli-v0.2.0-preview.1").unwrap();
        assert!(pre.is_prerelease());
        assert_eq!(pre.to_string(), "0.2.0-preview.1");
        // Other products' tags are ignored.
        assert_eq!(Version::from_tag("v1.5.17"), None);
        assert_eq!(Version::from_tag("kmp-1.1.2"), None);
        assert_eq!(Version::from_tag("cli-1.1.2"), None);
        // Not strict semver.
        for bad in [
            "cli-v1.2",
            "cli-v1.2.3.4",
            "cli-v01.2.3",
            "cli-v1.2.x",
            "cli-v",
            "cli-v1.2.3-",
            "cli-v1.2.3+build",
        ] {
            assert_eq!(Version::from_tag(bad), None, "{bad}");
        }
    }

    #[test]
    fn orders_versions() {
        assert!(v("0.2.0") > v("0.1.9"));
        assert!(v("0.10.0") > v("0.9.0"));
        assert!(v("1.0.0") > v("0.99.99"));
        assert!(v("0.2.0") > v("0.2.0-preview.1"));
        assert!(v("0.2.0-preview.2") > v("0.2.0-preview.1"));
        assert!(v("0.2.0-preview.10") > v("0.2.0-preview.2"));
        assert!(v("0.2.0-rc.1") > v("0.2.0-preview.9"));
        assert_eq!(v("0.2.0"), v("0.2.0"));
    }

    fn listing(json: &str) -> Vec<GhRelease> {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn picks_newest_stable_cli_release() {
        let list = listing(
            r#"[
              {"tag_name": "v1.5.17", "html_url": "u"},
              {"tag_name": "kmp-1.1.2", "html_url": "u"},
              {"tag_name": "cli-v0.2.0", "html_url": "u2", "body": "notes"},
              {"tag_name": "cli-v0.3.0", "draft": true},
              {"tag_name": "cli-v0.4.0-rc.1", "prerelease": true},
              {"tag_name": "cli-v0.1.0"}
            ]"#,
        );
        let r = pick_latest(&list, false).unwrap();
        assert_eq!(r.version, v("0.2.0"));
        assert_eq!(r.html_url, "u2");
        assert_eq!(r.notes, "notes");
        let r = pick_latest(&list, true).unwrap();
        assert_eq!(r.version, v("0.4.0-rc.1"));
        let none = listing(r#"[{"tag_name": "v1.5.17"}, {"tag_name": "kmp-1.1.2"}]"#);
        assert!(pick_latest(&none, true).is_none());
    }

    fn page_of(tags: &[(&str, bool)], full: bool) -> Vec<GhRelease> {
        let mut items: Vec<serde_json::Value> = tags
            .iter()
            .map(|(tag, pre)| serde_json::json!({"tag_name": tag, "prerelease": pre}))
            .collect();
        if full {
            while items.len() < RELEASES_PER_PAGE {
                items.push(serde_json::json!({"tag_name": "v1.0.0"}));
            }
        }
        serde_json::from_value(serde_json::Value::Array(items)).unwrap()
    }

    fn picked(pages: &[Vec<GhRelease>], include_pre: bool) -> Option<String> {
        pick_latest(&releases_considered(pages), include_pre).map(|r| r.version.to_string())
    }

    #[test]
    fn scan_keeps_paging_past_an_older_cli_release() {
        // GitHub listed cli-v1.0.1 before cli-v1.0.2-preview, so a newer
        // cli-v* tag can be on a later page.
        let pages = [
            page_of(&[("cli-v1.0.1", false)], true),
            page_of(&[("cli-v1.0.2", false)], false),
        ];
        assert_eq!(picked(&pages, false).as_deref(), Some("1.0.2"));
        assert_eq!(picked(&pages, true).as_deref(), Some("1.0.2"));

        let pages = [
            page_of(&[("cli-v1.0.1", false)], true),
            page_of(&[("cli-v1.0.2-preview", true)], false),
        ];
        assert_eq!(picked(&pages, true).as_deref(), Some("1.0.2-preview"));
        assert_eq!(picked(&pages, false).as_deref(), Some("1.0.1"));
    }

    #[test]
    fn stable_scan_does_not_stop_on_a_preview() {
        // A preview on page 1 is not a stable release. Stopping there would
        // make the stable channel report no release.
        let pages = [
            page_of(&[("cli-v1.0.2-preview", true)], true),
            page_of(&[("cli-v1.0.1", false)], false),
        ];
        assert_eq!(picked(&pages, false).as_deref(), Some("1.0.1"));
    }

    #[test]
    fn preview_scan_picks_the_highest_semver_across_pages() {
        let pages = [
            page_of(&[("v1.5.17", false), ("cli-v1.0.2-preview", true)], true),
            page_of(
                &[("cli-v1.0.3-preview", true), ("cli-v1.0.1", false)],
                false,
            ),
        ];
        assert_eq!(picked(&pages, true).as_deref(), Some("1.0.3-preview"));
    }

    #[test]
    fn scan_stops_at_a_short_page_and_at_the_page_bound() {
        let pages = [
            page_of(&[("cli-v1.0.1", false)], false),
            page_of(&[("cli-v9.0.0", false)], false),
        ];
        assert_eq!(picked(&pages, false).as_deref(), Some("1.0.1"));

        let mut pages: Vec<Vec<GhRelease>> = (0..MAX_RELEASE_PAGES)
            .map(|_| page_of(&[("v1.0.0", false)], true))
            .collect();
        pages[0] = page_of(&[("cli-v1.0.1", false)], true);
        pages.push(page_of(&[("cli-v9.0.0", false)], false));
        assert_eq!(picked(&pages, false).as_deref(), Some("1.0.1"));
        assert!(should_fetch_next(RELEASES_PER_PAGE, 1));
        assert!(!should_fetch_next(RELEASES_PER_PAGE, MAX_RELEASE_PAGES));
        assert!(!should_fetch_next(RELEASES_PER_PAGE - 1, 1));
    }

    #[test]
    fn save_cache_leaves_no_tmp_files_behind() {
        // #968: the tmp name is unique per attempt, and a successful save
        // renames it away — including over an existing cache file.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("update-check.json");
        save_cache(&path, &Cache::default()).unwrap();
        save_cache(&path, &Cache::default()).unwrap();
        let entries: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, ["update-check.json"], "{entries:?}");
        assert_eq!(load_cache(&path).dismissed_version, None);
    }

    #[test]
    fn asset_names_for_every_target_and_variant() {
        let cases = [
            (
                ("linux", "x86_64"),
                "linux-x86_64",
                "velta-linux-x86_64",
                "velta-graphics-linux-x86_64",
            ),
            (
                ("macos", "aarch64"),
                "macos-arm64",
                "velta-macos-arm64",
                "velta-graphics-macos-arm64",
            ),
            (
                ("windows", "x86_64"),
                "windows-x86_64",
                "velta-windows-x86_64.exe",
                "velta-graphics-windows-x86_64.exe",
            ),
            (
                ("android", "aarch64"),
                "android-arm64",
                "velta-android-arm64",
                "velta-graphics-android-arm64",
            ),
        ];
        for ((os, arch), platform, plain, gfx) in cases {
            assert_eq!(platform_for(os, arch), Some(platform));
            assert_eq!(asset_name(platform, false), plain);
            assert_eq!(asset_name(platform, true), gfx);
        }
        assert_eq!(platform_for("linux", "aarch64"), None);
        assert_eq!(platform_for("macos", "x86_64"), None);
    }

    #[test]
    fn sha256_sums_parsing_and_verification() {
        let body = b"hello";
        let good = sha256_hex(body);
        assert_eq!(
            good,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        let sums = format!(
            "{good}  velta-linux-x86_64\n{}  velta-graphics-linux-x86_64\n",
            "0".repeat(64)
        );
        assert!(verify_sha256(body, &sums, "velta-linux-x86_64").is_ok());
        // Mismatch.
        let err = verify_sha256(b"tampered", &sums, "velta-linux-x86_64").unwrap_err();
        assert!(format!("{err:#}").contains("mismatch"));
        // Missing entry: a prefix of another name does not match.
        assert!(verify_sha256(body, &sums, "velta").is_err());
        assert!(verify_sha256(body, &sums, "velta-macos-arm64").is_err());
        // Binary-mode marker and CRLF.
        let star = format!("{good} *velta-windows-x86_64.exe\r\n");
        assert!(verify_sha256(body, &star, "velta-windows-x86_64.exe").is_ok());
        // Malformed hash.
        assert!(expected_sha256("xyz  velta-linux-x86_64\n", "velta-linux-x86_64").is_err());
    }

    #[test]
    fn cache_ttl_and_dismissal() {
        let now = 1_800_000_000;
        let mut c = Cache {
            checked_at_unix: now - 60,
            latest_version: Some("0.2.0".into()),
            ..Default::default()
        };
        assert!(c.is_fresh(now));
        assert!(!c.is_fresh(now + CACHE_TTL_SECS));
        assert!(!c.is_fresh(now - 120)); // clock went backwards
        assert!(!Cache::default().is_fresh(now));
        let cur = v("0.1.0");
        assert_eq!(c.available(&cur), Some(v("0.2.0")));
        c.dismissed_version = Some("0.2.0".into());
        assert_eq!(c.available(&cur), None);
        // A newer release than the dismissed one shows again.
        c.latest_version = Some("0.3.0".into());
        assert_eq!(c.available(&cur), Some(v("0.3.0")));
        // Not newer than current.
        c.latest_version = Some("0.1.0".into());
        assert_eq!(c.available(&cur), None);
    }

    #[test]
    fn cache_round_trip_and_paths() {
        let dir = tempfile::tempdir().unwrap();
        let path = cache_path(Some(dir.path())).expect("explicit data_dir cache path");
        assert_eq!(path, dir.path().join("velta-cli-update-check.json"));
        let c = Cache {
            checked_at_unix: 42,
            latest_version: Some("0.2.0".into()),
            dismissed_version: Some("0.1.5".into()),
            ..Default::default()
        };
        save_cache(&path, &c).unwrap();
        assert_eq!(load_cache(&path), c);
        dismiss(&path, "0.2.0").unwrap();
        assert_eq!(
            load_cache(&path).dismissed_version.as_deref(),
            Some("0.2.0")
        );
        assert_eq!(
            load_cache(&dir.path().join("missing.json")),
            Cache::default()
        );
        if let Some(default) = cache_path(None) {
            assert!(
                default.ends_with("velta-cli/update-check.json")
                    || default.ends_with("velta-cli\\update-check.json")
            );
        }
    }

    #[test]
    fn cache_root_never_falls_back_to_temp_dir() {
        #[cfg(target_os = "windows")]
        {
            assert!(cache_root_from(None, None, None).is_none());
            assert!(cache_root_from(None, Some("relative\\cache".into()), None).is_none());
            assert_eq!(
                cache_root_from(None, Some("C:\\Users\\u\\AppData\\Local".into()), None),
                Some(PathBuf::from("C:\\Users\\u\\AppData\\Local"))
            );
        }
        #[cfg(target_os = "macos")]
        {
            assert!(cache_root_from(None, None, None).is_none());
            assert!(cache_root_from(Some("".into()), None, None).is_none());
            assert_eq!(
                cache_root_from(Some("/Users/u".into()), None, None),
                Some(PathBuf::from("/Users/u/Library/Caches"))
            );
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            assert!(cache_root_from(None, None, None).is_none());
            assert!(cache_root_from(Some("".into()), None, None).is_none());
            assert_eq!(
                cache_root_from(Some("/home/u".into()), None, Some("rel/cache".into())),
                Some(PathBuf::from("/home/u/.cache"))
            );
            assert_eq!(
                cache_root_from(Some("/home/u".into()), None, Some("/xdg".into())),
                Some(PathBuf::from("/xdg"))
            );
        }
    }

    #[test]
    fn tui_target_version_must_be_newer_than_current() {
        let cur = current_version();
        assert!(ensure_tui_target_version(&cur).is_err());
        let older = Version {
            major: 0,
            minor: 0,
            patch: 1,
            pre: Vec::new(),
        };
        if older < cur {
            assert!(ensure_tui_target_version(&older).is_err());
        }
        let mut newer = cur.clone();
        newer.major = newer.major.saturating_add(1);
        assert!(ensure_tui_target_version(&newer).is_ok());
    }

    #[test]
    fn failed_swap_keeps_previous_backup_on_all_platforms() {
        let dir = tempfile::tempdir().unwrap();
        let exe = temp_exe(dir.path());
        let prev = prev_path(&exe);
        fs::write(&exe, b"v2").unwrap();
        fs::write(&prev, b"v1").unwrap();

        let res = replace_executable_with(&exe, b"v3", &|from, to| {
            if from
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with(".velta-update-"))
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "locked",
                ));
            }
            fs::rename(from, to)
        });
        assert!(res.is_err(), "injected swap failure must fail");
        assert_eq!(fs::read(&exe).unwrap(), b"v2");
        assert_eq!(fs::read(&prev).unwrap(), b"v1");
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".velta-prev-") || n.starts_with(".velta-update-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "staging temp files left behind: {leftovers:?}"
        );

        // A later successful swap updates .prev normally.
        replace_executable(&exe, b"v3").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"v3");
        assert_eq!(fs::read(&prev).unwrap(), b"v2");
    }

    #[test]
    fn prev_save_failure_after_swap_returns_ok_and_keeps_installed_exe() {
        let dir = tempfile::tempdir().unwrap();
        let exe = temp_exe(dir.path());
        let prev = prev_path(&exe);
        fs::write(&exe, b"v2").unwrap();
        fs::write(&prev, b"v1").unwrap();

        let res = replace_executable_with(&exe, b"v3", &|from, to| {
            if to == prev {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "prev locked",
                ));
            }
            fs::rename(from, to)
        });
        assert!(
            res.is_ok(),
            "post-swap .prev failure must not fail update: {res:?}"
        );
        assert_eq!(fs::read(&exe).unwrap(), b"v3", "new binary installed");
        assert_eq!(
            fs::read(&prev).unwrap(),
            b"v1",
            "old .prev untouched on failed save"
        );
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".velta-prev-") || n.starts_with(".velta-update-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "staging temp files left: {leftovers:?}"
        );
    }

    #[test]
    fn opt_out_values() {
        for t in ["1", "true", "TRUE", "yes", "Yes", "on"] {
            assert!(env_opt_out(Some(t)), "{t}");
        }
        for f in ["0", "false", "no", "", "off"] {
            assert!(!env_opt_out(Some(f)), "{f}");
        }
        assert!(!env_opt_out(None));
        assert!(cli_notice_allowed(false, false, true));
        assert!(!cli_notice_allowed(true, false, true));
        assert!(!cli_notice_allowed(false, true, true));
        assert!(!cli_notice_allowed(false, false, false));
    }

    #[test]
    fn package_manager_paths() {
        assert_eq!(
            managed_install(Path::new("/opt/homebrew/bin/velta")),
            Some(Managed::Homebrew)
        );
        assert_eq!(
            managed_install(Path::new("/usr/local/Cellar/velta-cli/0.1.0/bin/velta")),
            Some(Managed::Homebrew)
        );
        assert_eq!(
            managed_install(Path::new("/usr/bin/velta")),
            Some(Managed::System)
        );
        assert_eq!(
            managed_install(Path::new("/usr/lib/velta/velta")),
            Some(Managed::System)
        );
        assert_eq!(
            managed_install(Path::new("/home/pavel/.local/bin/velta")),
            None
        );
        assert_eq!(managed_install(Path::new("/usr/local/bin/velta")), None);
        assert_eq!(
            managed_install(Path::new("/data/data/com.termux/files/usr/bin/velta")),
            Some(Managed::System)
        );
        assert_eq!(
            managed_install(Path::new("/data/data/com.termux/files/home/velta")),
            None
        );
    }

    #[test]
    fn atomic_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir
            .path()
            .join(if cfg!(windows) { "velta.exe" } else { "velta" });
        fs::write(&exe, b"old binary").unwrap();
        replace_executable(&exe, b"new binary").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"new binary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&exe).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
        // No temp files left behind.
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".velta-update-"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
        // Replacing again works, including over a Windows .old leftover.
        replace_executable(&exe, b"newer").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"newer");
    }

    fn temp_exe(dir: &Path) -> PathBuf {
        dir.join(if cfg!(windows) { "velta.exe" } else { "velta" })
    }

    #[test]
    fn update_saves_one_previous_binary() {
        let dir = tempfile::tempdir().unwrap();
        let exe = temp_exe(dir.path());
        let prev = prev_path(&exe);
        fs::write(&exe, b"v1").unwrap();
        replace_executable(&exe, b"v2").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"v2");
        assert_eq!(fs::read(&prev).unwrap(), b"v1");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&prev).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
        replace_executable(&exe, b"v3").unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"v3");
        assert_eq!(fs::read(&prev).unwrap(), b"v2");
        let prevs = fs::read_dir(dir.path())
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".prev")
            })
            .count();
        assert_eq!(prevs, 1);
        let tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".velta-prev-"))
            .collect();
        assert!(tmps.is_empty(), "{tmps:?}");
    }

    #[test]
    fn rollback_swaps_with_previous_binary() {
        let dir = tempfile::tempdir().unwrap();
        let exe = temp_exe(dir.path());
        let prev = prev_path(&exe);
        fs::write(&exe, b"v1").unwrap();
        replace_executable(&exe, b"v2").unwrap();

        rollback_executable(&exe).unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"v1");
        assert_eq!(fs::read(&prev).unwrap(), b"v2");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&exe).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
        // A second rollback undoes the first.
        rollback_executable(&exe).unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"v2");
        assert_eq!(fs::read(&prev).unwrap(), b"v1");
    }

    #[test]
    #[cfg(windows)]
    fn rollback_failed_swap_keeps_previous_backup_and_exe() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let exe = temp_exe(dir.path());
        let prev = prev_path(&exe);
        fs::write(&exe, b"v2-new").unwrap();
        fs::write(&prev, b"v1-prev").unwrap();

        // Allow read (so backup copy and rollback read work) but deny rename/delete
        // of exe so the executable swap fails after any pre-swap backup step.
        let lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(0x1)
            .open(&exe)
            .unwrap();
        let res = rollback_executable(&exe);
        assert!(res.is_err(), "locked exe swap must fail");
        drop(lock);

        assert_eq!(
            fs::read(&exe).unwrap(),
            b"v2-new",
            "exe unchanged after failed rollback"
        );
        assert_eq!(
            fs::read(&prev).unwrap(),
            b"v1-prev",
            ".prev backup clobbered before failed swap"
        );
        let leftovers: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with(".velta-prev-") || n.starts_with(".velta-update-"))
            .collect();
        assert!(
            leftovers.is_empty(),
            "staging temp files left behind: {leftovers:?}"
        );
    }

    #[test]
    fn rollback_without_previous_binary_fails() {
        let dir = tempfile::tempdir().unwrap();
        let exe = temp_exe(dir.path());
        fs::write(&exe, b"v1").unwrap();
        let err = rollback_executable(&exe).unwrap_err().to_string();
        assert!(err.contains("no previous version saved at"), "{err}");
        assert!(err.contains(".prev"), "{err}");
        assert_eq!(fs::read(&exe).unwrap(), b"v1");
    }

    #[test]
    fn cleanup_keeps_previous_binary() {
        let exe = std::env::current_exe().unwrap();
        let prev = prev_path(&exe);
        // Do not clobber a real backup if one happens to sit next to the test binary.
        if prev.exists() {
            return;
        }
        fs::write(&prev, b"previous").unwrap();
        cleanup_old_exe();
        let kept = fs::read(&prev).ok();
        let _ = fs::remove_file(&prev);
        assert_eq!(kept.as_deref(), Some(&b"previous"[..]));
    }

    #[test]
    fn crashed_update_park_is_swept_or_restored() {
        // #967: a crash between the two swap renames leaves the install
        // without a binary and the old one parked at a unique `.old-…`
        // name. Cleanup restores the newest parked copy in that case and
        // sweeps parked copies when the real binary is fine.
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("velta.exe");
        let o1 = dir.path().join("velta.exe.old-1-100");
        let o2 = dir.path().join("velta.exe.old-2-200");
        fs::write(&o1, b"older parked").unwrap();
        fs::write(&o2, b"newest parked").unwrap();
        cleanup_parked(&exe);
        assert_eq!(fs::read(&exe).unwrap(), b"newest parked", "restore newest");
        assert!(!o1.exists() && !o2.exists(), "parked copies swept");

        // Binary fine, parked leftovers from in-place attempts: swept.
        fs::write(&o1, b"stale").unwrap();
        fs::write(&o2, b"stale").unwrap();
        cleanup_parked(&exe);
        assert_eq!(fs::read(&exe).unwrap(), b"newest parked");
        assert!(!o1.exists() && !o2.exists());
    }

    fn set_mtime(path: &Path, secs: u64) {
        let f = fs::OpenOptions::new().write(true).open(path).unwrap();
        f.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(secs))
            .unwrap();
    }

    #[test]
    fn newest_parked_copy_is_chosen_by_mtime_not_name() {
        // `.old-9-…` sorts after `.old-10-…` by filename, so a name sort
        // would restore the older pid-9 copy. mtime must win.
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("velta.exe");
        let older = dir.path().join("velta.exe.old-9-100");
        let newer = dir.path().join("velta.exe.old-10-200");
        fs::write(&older, b"pid 9 older").unwrap();
        fs::write(&newer, b"pid 10 newer").unwrap();
        set_mtime(&older, 100);
        set_mtime(&newer, 200);
        cleanup_parked(&exe);
        assert_eq!(fs::read(&exe).unwrap(), b"pid 10 newer");
        assert!(!older.exists() && !newer.exists());
    }

    #[test]
    fn failed_restore_keeps_parked_copies() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("velta.exe");
        let o1 = dir.path().join("velta.exe.old-1-100");
        let o2 = dir.path().join("velta.exe.old-2-200");
        fs::write(&o1, b"older parked").unwrap();
        fs::write(&o2, b"newest parked").unwrap();
        // Unix: a non-writable directory makes rename fail.
        // Windows: the directory readonly bit does not block rename, but a
        // handle opened without FILE_SHARE_DELETE does.
        #[cfg(unix)]
        {
            let mut perms = fs::metadata(dir.path()).unwrap().permissions();
            perms.set_readonly(true);
            fs::set_permissions(dir.path(), perms).unwrap();
        }
        #[cfg(windows)]
        let _locks: Vec<fs::File> = [&o1, &o2]
            .into_iter()
            .map(|p| {
                use std::os::windows::fs::OpenOptionsExt;
                fs::OpenOptions::new()
                    .read(true)
                    .share_mode(1)
                    .open(p)
                    .unwrap()
            })
            .collect();
        cleanup_parked(&exe);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o755)).unwrap();
        }
        #[cfg(not(unix))]
        {
            let mut perms = fs::metadata(dir.path()).unwrap().permissions();
            #[allow(clippy::permissions_set_readonly_false)]
            perms.set_readonly(false);
            fs::set_permissions(dir.path(), perms).unwrap();
        }
        assert!(!exe.exists(), "restore must not invent a binary");
        assert_eq!(fs::read(&o1).unwrap(), b"older parked");
        assert_eq!(fs::read(&o2).unwrap(), b"newest parked");
    }

    #[test]
    fn parked_copy_recovers_the_missing_install_path() {
        // The missing install binary cannot start, so cleanup_old_exe only
        // sees a crash if a parked copy is the process that starts.
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("velta.exe");
        let older = dir.path().join("velta.exe.old-9-100");
        let newer = dir.path().join("velta.exe.old-10-200");
        fs::write(&older, b"pid 9 older").unwrap();
        fs::write(&newer, b"pid 10 newer").unwrap();
        set_mtime(&older, 100);
        set_mtime(&newer, 200);

        assert_eq!(install_exe_path(&exe), exe);
        assert_eq!(install_exe_path(&older), exe);
        assert_eq!(install_exe_path(&dir.path().join("velta.exe.old")), exe);
        assert_eq!(
            install_exe_path(&dir.path().join("velta.exe.notes")),
            dir.path().join("velta.exe.notes")
        );

        cleanup_parked(&install_exe_path(&older));
        assert_eq!(fs::read(&exe).unwrap(), b"pid 10 newer");
        assert!(!older.exists() && !newer.exists());
    }

    #[test]
    fn background_refresh_does_not_inherit_the_database_key() {
        let cmd = refresh_command(Path::new("velta"), Some(Path::new("/data")));
        assert!(cmd.get_envs().any(|e| e == ("VELTA_DB_KEY".as_ref(), None)));
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, ["--data-dir", "/data", "update", "--refresh-cache"]);
    }

    #[test]
    fn restart_path_survives_atomic_replace() {
        // Child: this process is the copied binary. Replace ourselves, then
        // report the path a restart would use.
        if std::env::var_os("VELTA_RESTART_PATH_PROBE").is_some() {
            let before = running_exe_path().unwrap();
            let bytes = fs::read(&before).unwrap();
            replace_executable(&before, &bytes).unwrap();
            let after = std::env::current_exe().unwrap();
            let resolved = restart_path(Some(before.clone())).unwrap();
            let fallback = restart_path(None).unwrap();
            println!("BEFORE={}", before.display());
            println!("AFTER={}", after.display());
            println!("RESOLVED={}", resolved.display());
            println!("FALLBACK={}", fallback.display());
            std::process::exit(0);
        }

        let dir = tempfile::tempdir().unwrap();
        let src = std::env::current_exe().unwrap();
        let dst = dir.path().join(if cfg!(windows) {
            "velta-probe.exe"
        } else {
            "velta-probe"
        });
        fs::copy(&src, &dst).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dst, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let out = std::process::Command::new(&dst)
            .args([
                "--exact",
                "update::tests::restart_path_survives_atomic_replace",
                "--nocapture",
            ])
            .env("VELTA_RESTART_PATH_PROBE", "1")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        assert!(
            out.status.success(),
            "probe failed: {stdout}
{stderr}"
        );
        let field = |name: &str| {
            plain_path(PathBuf::from(
                stdout
                    .lines()
                    .find_map(|l| l.strip_prefix(name))
                    .unwrap_or_else(|| {
                        panic!(
                            "missing {name} in {stdout}
{stderr}"
                        )
                    })
                    .to_string(),
            ))
        };
        let before = field("BEFORE=");
        let resolved = field("RESOLVED=");
        let fallback = field("FALLBACK=");
        let after = field("AFTER=");
        // fs::canonicalize returns a \\?\-prefixed verbatim path on Windows
        // while the probe prints plain paths; strip the prefix before
        // comparing, or every assert below fails on this platform alone.
        let real = plain_path(fs::canonicalize(&dst).unwrap());
        assert_eq!(Path::new(&before), real.as_path(), "captured before swap");
        assert_eq!(Path::new(&resolved), real.as_path(), "restart path");
        assert!(
            !resolved.ends_with(" (deleted)"),
            "restart path still deleted: {}",
            resolved.display()
        );
        assert_eq!(Path::new(&fallback), real.as_path(), "fallback after swap");
        assert!(
            !fallback.ends_with(" (deleted)"),
            "fallback still deleted: {}; current_exe after swap was {}",
            fallback.display(),
            after.display()
        );
        assert!(real.exists());
    }

    #[test]
    fn versions_txt_parsing() {
        let text = "# channels\n\n  stable = cli-v1.0.1  \npreview=cli-v1.0.2-preview\nfuture=cli-v9.0.0\nnot a pair\n";
        assert_eq!(
            parse_versions_txt(text),
            (
                Some("cli-v1.0.1".to_string()),
                Some("cli-v1.0.2-preview".to_string())
            )
        );
        // Invalid tags and a pre-release in stable are ignored.
        let bad = "stable=cli-v1.0.2-preview\npreview=v1.5.16\nstable=cli-v01.0.0\n";
        assert_eq!(parse_versions_txt(bad), (None, None));
        assert_eq!(parse_versions_txt("<html>404</html>"), (None, None));
    }

    #[test]
    fn versions_txt_channel_selection() {
        let text = "stable=cli-v1.0.1\npreview=cli-v1.0.2-preview\n";
        assert_eq!(
            pick_from_versions_txt(text, false).unwrap().tag_name,
            "cli-v1.0.1"
        );
        assert_eq!(
            pick_from_versions_txt(text, true).unwrap().tag_name,
            "cli-v1.0.2-preview"
        );

        // A newer stable wins over an older preview.
        let text = "stable=cli-v1.0.3\npreview=cli-v1.0.2-preview\n";
        assert_eq!(
            pick_from_versions_txt(text, true).unwrap().tag_name,
            "cli-v1.0.3"
        );
        assert_eq!(
            pick_from_versions_txt(text, false).unwrap().tag_name,
            "cli-v1.0.3"
        );

        // Only a preview published: stable finds nothing (API fallback),
        // preview uses it.
        let text = "preview=cli-v1.0.2-preview\n";
        assert!(pick_from_versions_txt(text, false).is_none());
        assert_eq!(
            pick_from_versions_txt(text, true).unwrap().tag_name,
            "cli-v1.0.2-preview"
        );
        // Only a stable published: preview uses it.
        let text = "stable=cli-v1.0.1\n";
        assert_eq!(
            pick_from_versions_txt(text, true).unwrap().tag_name,
            "cli-v1.0.1"
        );
        assert!(pick_from_versions_txt("", true).is_none());
    }

    #[test]
    fn versions_txt_release_uses_direct_download_urls() {
        let r = pick_from_versions_txt("stable=cli-v1.0.1\n", false).unwrap();
        assert_eq!(
            r.asset_url(SUMS_ASSET),
            Some("https://github.com/pbuzdin/velta/releases/download/cli-v1.0.1/SHA256SUMS.txt")
        );
        assert_eq!(
            r.asset_url(SUMS_SIG_ASSET),
            Some("https://github.com/pbuzdin/velta/releases/download/cli-v1.0.1/SHA256SUMS.txt.minisig")
        );
        assert_eq!(
            r.asset_url("velta-graphics-windows-x86_64.exe"),
            Some("https://github.com/pbuzdin/velta/releases/download/cli-v1.0.1/velta-graphics-windows-x86_64.exe")
        );
        assert_eq!(
            r.html_url,
            "https://github.com/pbuzdin/velta/releases/tag/cli-v1.0.1"
        );
    }

    // Vectors below were produced by minisign 0.12 (`-G -W` Ed25519 key, `-S -H`
    // prehashed signature, `-S -l` legacy signature) and cross-checked with
    // `minisign -V -H` in the velta-cli CI test job.
    const TEST_PUBLIC_KEY: &str = "RWQzip1RNgDZsd9PryCDh5nnFHSoJ9KMXyjjcvJxi9X3xDMZkCxRjAl8";
    const FIXTURE_TAG: &str = "cli-v1.0.4";
    const FIXTURE_SUMS: &str = include_str!("../tests/fixtures/SHA256SUMS.txt");
    const FIXTURE_SIG: &str = include_str!("../tests/fixtures/SHA256SUMS.txt.minisig");
    const LEGACY_FIXTURE_SIG: &str =
        include_str!("../tests/fixtures/SHA256SUMS-legacy.txt.minisig");

    #[test]
    fn minisign_signature_verifies_exact_sums_bytes() {
        assert!(PublicKey::from_base64(SUMS_PUBLIC_KEY).is_ok());
        assert!(verify_sums_signature_with(
            FIXTURE_SUMS.as_bytes(),
            FIXTURE_SIG,
            FIXTURE_TAG,
            TEST_PUBLIC_KEY
        )
        .is_ok());
        // CRLF line endings in the signature file itself are accepted.
        let crlf_sig = FIXTURE_SIG.replace("\r\n", "\n").replace('\n', "\r\n");
        assert!(verify_sums_signature_with(
            FIXTURE_SUMS.as_bytes(),
            &crlf_sig,
            FIXTURE_TAG,
            TEST_PUBLIC_KEY
        )
        .is_ok());

        for tampered in [
            FIXTURE_SUMS.replace("2cf2", "2cf3"),
            format!("{FIXTURE_SUMS}\n"),
            FIXTURE_SUMS.replace('\n', "\r\n"),
            String::new(),
        ] {
            assert!(
                verify_sums_signature_with(
                    tampered.as_bytes(),
                    FIXTURE_SIG,
                    FIXTURE_TAG,
                    TEST_PUBLIC_KEY
                )
                .is_err(),
                "tampered sums accepted: {tampered:?}"
            );
        }

        // Valid signature checked with the wrong public key, or checked by
        // the embedded production verifier against a test-key signature.
        let other_pubkey = "RWSoZTciI73P2HgP8j3F7uFxI3Hxp1KBf5TmdKNXBlzDQXCrzJU9qHPu";
        assert!(verify_sums_signature_with(
            FIXTURE_SUMS.as_bytes(),
            FIXTURE_SIG,
            FIXTURE_TAG,
            other_pubkey
        )
        .is_err());
        assert!(verify_sums_signature(FIXTURE_SUMS.as_bytes(), FIXTURE_SIG, FIXTURE_TAG).is_err());

        // Cross-tag replay: a valid signature for cli-v1.0.4 must not verify
        // for cli-v1.0.5, and editing the comment breaks its global signature.
        assert!(verify_sums_signature_with(
            FIXTURE_SUMS.as_bytes(),
            FIXTURE_SIG,
            "cli-v1.0.5",
            TEST_PUBLIC_KEY
        )
        .is_err());
        let edited_comment = FIXTURE_SIG.replace(
            "trusted comment: Velta CLI cli-v1.0.4",
            "trusted comment: Velta CLI cli-v1.0.5",
        );
        assert_ne!(edited_comment, FIXTURE_SIG);
        assert!(verify_sums_signature_with(
            FIXTURE_SUMS.as_bytes(),
            &edited_comment,
            "cli-v1.0.5",
            TEST_PUBLIC_KEY
        )
        .is_err());

        // Legacy non-prehashed signatures are refused (allow_legacy = false),
        // including a genuine legacy signature over the exact fixture bytes.
        assert!(verify_sums_signature_with(
            FIXTURE_SUMS.as_bytes(),
            LEGACY_FIXTURE_SIG,
            FIXTURE_TAG,
            TEST_PUBLIC_KEY
        )
        .is_err());

        let prefix = &FIXTURE_SIG[..FIXTURE_SIG.len() / 2];
        for bad in [
            "",
            "not a signature",
            FIXTURE_SIG.lines().next().unwrap(),
            prefix,
        ] {
            assert!(
                verify_sums_signature_with(
                    FIXTURE_SUMS.as_bytes(),
                    bad,
                    FIXTURE_TAG,
                    TEST_PUBLIC_KEY
                )
                .is_err(),
                "malformed signature accepted: {bad:?}"
            );
        }
    }

    #[tokio::test]
    async fn install_refuses_release_without_signature_asset() {
        let Ok(name) = current_asset_name() else {
            return;
        };
        let release = Release {
            version: v("9.9.9"),
            tag_name: "cli-v9.9.9".to_string(),
            notes: String::new(),
            html_url: String::new(),
            assets: vec![
                (
                    SUMS_ASSET.to_string(),
                    "https://github.com/pbuzdin/velta/releases/download/cli-v9.9.9/SHA256SUMS.txt"
                        .to_string(),
                ),
                (name, "https://example.invalid/velta".to_string()),
            ],
        };
        let err = install_release(&release, true, &|_| {})
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains(SUMS_SIG_ASSET), "{err}");
        assert!(err.contains("unsigned"), "{err}");
    }
}

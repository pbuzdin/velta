// picked.rs — V-07/#65: which arbitrary (outside app data) paths the
// renderer may hand to the file-reading commands.
//
// The renderer is not trusted to say "the user picked this". Rust-side
// evidence only:
//   1. the dialog plugin's open/save commands add every path they return to
//      the fs plugin's runtime scope (tauri-plugin-dialog commands.rs), so a
//      dialog pick shows up as `fs_scope().is_allowed(path)`;
//   2. files the OS handed to Velta ("Open with" / "Send to", argv and
//      RunEvent::Opened) are recorded here by `record` in queue_opened;
//   3. Velta's own media copies under AppLocalData (media_rel_allowed:
//      uploads/, xfer/out/, accounts/*-blobs/, accounts/xfer-in/), plus the
//      cache dir and temp-backup dir OUTSIDE AppLocalData. Other AppLocalData
//      files (key wraps in accounts/ root, DBs, p2p vault, logs) are never
//      implied by their dir, cache or pick overlap.
// lufi_open_file and prep_backup accept only these; allow_picked_path (which
// widens the renderer's fs scope) accepts only 1 and 2.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static OPENED: Mutex<Option<HashSet<PathBuf>>> = Mutex::new(None);

fn normalize(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Record a file path the OS opened Velta with (not a URL).
pub fn record(path: &Path) {
    let mut g = OPENED.lock().unwrap_or_else(|e| e.into_inner());
    g.get_or_insert_with(HashSet::new).insert(normalize(path));
}

fn was_opened(path: &Path) -> bool {
    let g = OPENED.lock().unwrap_or_else(|e| e.into_inner());
    g.as_ref().is_some_and(|s| s.contains(&normalize(path)))
}

/// True when `path` resolves to somewhere under one of `bases`. Both sides
/// are canonicalized when they exist, so `..` and symlinks cannot escape.
pub fn is_within(path: &Path, bases: &[PathBuf]) -> bool {
    let p = normalize(path);
    if p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return false;
    }
    bases.iter().any(|b| {
        let b = normalize(b);
        !b.as_os_str().is_empty() && p.starts_with(&b)
    })
}

/// Turn an opened-with argument (`file:///…` or a plain path) into a path,
/// or None for links and anything that is not an existing file.
pub fn opened_file_path(url: &str) -> Option<PathBuf> {
    let p = if let Some(rest) = url.strip_prefix("file://") {
        let rest = crate::percent_decode(rest);
        // file:///C:/x on Windows
        let rest = if rest.len() > 2 && rest.as_bytes()[0] == b'/' && rest.as_bytes()[2] == b':' {
            rest[1..].to_string()
        } else {
            rest
        };
        PathBuf::from(rest)
    } else if url.contains("://") || url.starts_with("data:") || url.starts_with("content:") {
        return None;
    } else {
        PathBuf::from(url)
    };
    p.is_file().then_some(p)
}

/// The V-07 gate. Err when the renderer names a path with no Rust-side
/// evidence of a user pick.
pub fn check<R: tauri::Runtime>(app: &tauri::AppHandle<R>, path: &Path) -> Result<(), String> {
    use tauri::Manager;
    if path.as_os_str().is_empty() {
        return Err("empty path".into());
    }
    let mut plain_bases = vec![std::env::temp_dir().join("velta-backup")];
    if let Ok(d) = app.path().app_cache_dir() {
        plain_bases.push(d);
    }
    let local = app.path().app_local_data_dir().ok();
    let outside = outside_app_data(path, local.as_deref());
    let picked = outside && user_pick(app, path);
    if path_allowed_without_pick(path, local.as_deref(), &plain_bases, picked) {
        Ok(())
    } else {
        Err("path was not picked by the user".into())
    }
}

/// AppLocalData containment check matching `local_media_allowed` normalization.
fn outside_app_data(path: &Path, local_data: Option<&Path>) -> bool {
    let Some(local) = local_data else { return true };
    let p = crate::without_verbatim(&normalize(path));
    let base = crate::without_verbatim(&normalize(local));
    base.as_os_str().is_empty() || !p.starts_with(&base)
}

/// Pure `check` decision: under AppLocalData ONLY `local_media_allowed`
/// decides (Windows `app_cache_dir()` equals `app_local_data_dir()`, so the
/// cache base must never admit the rest of AppLocalData). Outside it, plain
/// bases and explicit user-pick evidence apply.
fn path_allowed_without_pick(
    path: &Path,
    local_data: Option<&Path>,
    plain_bases: &[PathBuf],
    picked: bool,
) -> bool {
    if !outside_app_data(path, local_data) {
        return local_data.is_some_and(|l| local_media_allowed(path, l));
    }
    is_within(path, plain_bases) || picked
}

/// Velta's own AppLocalData file that the renderer may pass without a pick:
/// strictly a media subtree (`media_rel_allowed` — uploads/, xfer/out/,
/// accounts/*-blobs/, accounts/xfer-in/). Loose files in accounts/ such as
/// `dbkey.wrap` / `dbkey.wrap.hello` key wraps, `accounts.toml` or `dc.db`,
/// and Loop/p2p state or logs elsewhere under AppLocalData never pass.
pub fn local_media_allowed(path: &Path, local_data: &Path) -> bool {
    let p = crate::without_verbatim(&normalize(path));
    if p.as_os_str().is_empty() || p.components().any(|c| matches!(c, std::path::Component::ParentDir)) {
        return false;
    }
    let base = crate::without_verbatim(&normalize(local_data));
    if base.as_os_str().is_empty() {
        return false;
    }
    p.strip_prefix(&base).map(crate::media_rel_allowed).unwrap_or(false)
}

/// Rust-side evidence that the USER picked `path`: the OS opened Velta with
/// it, or a dialog pick put it in the fs plugin's runtime scope. Says nothing
/// about Velta's own dirs (the runtime fs scope starts empty; capability
/// scopes are not in it). allow_picked_path relies on that so the renderer
/// cannot add the account DBs to the fs scope.
pub fn user_pick<R: tauri::Runtime>(app: &tauri::AppHandle<R>, path: &Path) -> bool {
    use tauri_plugin_fs::FsExt;
    was_opened(path) || app.try_fs_scope().is_some_and(|s| s.is_allowed(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn within_rejects_escape_and_outside() {
        let base = std::env::temp_dir().join("velta-picked-test");
        std::fs::create_dir_all(base.join("uploads")).unwrap();
        std::fs::write(base.join("uploads/a.txt"), b"x").unwrap();
        let bases = vec![base.clone()];
        assert!(is_within(&base.join("uploads/a.txt"), &bases));
        assert!(!is_within(&base.join("../etc/passwd"), &bases));
        assert!(!is_within(Path::new("/etc/passwd"), &bases));
        assert!(!is_within(&base.join("uploads/../../x"), &bases));
        assert!(!is_within(Path::new("/x"), &[PathBuf::new()]));
    }

    #[test]
    fn opened_paths_only_for_files() {
        let f = std::env::temp_dir().join("velta-picked-open.txt");
        std::fs::write(&f, b"x").unwrap();
        assert_eq!(opened_file_path(f.to_str().unwrap()), Some(f.clone()));
        assert_eq!(opened_file_path("velta://invite"), None);
        assert_eq!(opened_file_path("https://i.delta.chat/#x"), None);
        assert_eq!(opened_file_path("content://x/y"), None);
        record(&f);
        assert!(was_opened(&f));
        assert!(!was_opened(Path::new("/etc/hostname")));
    }

    #[test]
    fn local_media_allowed_only_passes_media_subtrees() {
        let dir = std::env::temp_dir().join(format!("velta-picked-media-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("accounts/abc/dc.db-blobs")).unwrap();
        std::fs::create_dir_all(dir.join("accounts/p2p-blobs/peer")).unwrap();
        std::fs::create_dir_all(dir.join("uploads")).unwrap();
        std::fs::create_dir_all(dir.join("xfer/out")).unwrap();
        std::fs::create_dir_all(dir.join("p2p")).unwrap();

        let put = |rel: &str| {
            let p = dir.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&p, b"x").unwrap();
            p
        };
        for good in [
            "accounts/abc/dc.db-blobs/img.jpg",
            "accounts/p2p-blobs/peer/partial-note.txt",
            "accounts/xfer-in/file.bin",
            "uploads/staged.jpg",
            "xfer/out/abc123",
        ] {
            let p = put(good);
            assert!(local_media_allowed(&p, &dir), "allowed: {good}");
        }
        for bad in [
            "accounts/dbkey.wrap",
            "accounts/dbkey.wrap.hello",
            "accounts/accounts.toml",
            "accounts/abc/dc.db",
            "p2p/identity.key",
            "p2p/messages-ab.jsonl",
            "xfer/offers.json",
            "velta.log",
        ] {
            let p = put(bad);
            assert!(!local_media_allowed(&p, &dir), "refused: {bad}");
        }
        assert!(!local_media_allowed(&dir.join("uploads/../accounts/dbkey.wrap"), &dir));
        assert!(!local_media_allowed(&dir.join("uploads/sub/../../accounts/dbkey.wrap"), &dir));
        assert!(!local_media_allowed(&dir.join("uploads/not-here/../../accounts/new-wrap"), &dir));

        let target = dir.join("accounts/dbkey.wrap");
        let link = dir.join("uploads/escape.jpg");
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&target, &link).is_ok();
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&target, &link).is_ok();
        if linked {
            assert!(!local_media_allowed(&link, &dir), "symlink escape from uploads refused");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn overlapping_cache_and_local_data_uses_only_media_rule() {
        let root = std::env::temp_dir().join(format!("velta-picked-overlap-{}", std::process::id()));
        let local = root.join("data");
        let _ = std::fs::remove_dir_all(&root);
        for rel in [
            "accounts/dbkey.wrap",
            "accounts/dbkey.wrap.hello",
            "accounts/uuid/dc.db",
            "uploads/picked-looking.jpg",
        ] {
            let p = local.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, b"x").unwrap();
        }
        let outside_cache = root.join("cache/velta");
        std::fs::create_dir_all(&outside_cache).unwrap();
        let cached = outside_cache.join("upload.tmp");
        std::fs::write(&cached, b"x").unwrap();

        // Windows: app_cache_dir() == app_local_data_dir().
        let plain_bases = vec![local.clone(), std::env::temp_dir().join("velta-backup")];
        for rel in ["accounts/dbkey.wrap", "accounts/dbkey.wrap.hello", "accounts/uuid/dc.db"] {
            let p = local.join(rel);
            assert!(!path_allowed_without_pick(&p, Some(&local), &plain_bases, false), "cache admits {rel}");
            assert!(
                !path_allowed_without_pick(&p, Some(&local), &plain_bases, true),
                "pick evidence inside app data admits {rel}"
            );
            assert!(!outside_app_data(&p, Some(&local)));
        }
        assert!(path_allowed_without_pick(
            &local.join("uploads/picked-looking.jpg"),
            Some(&local),
            &plain_bases,
            false
        ));

        // Distinct cache dir: cache file outside AppLocalData still admitted, and pick evidence works outside.
        let distinct = vec![outside_cache.clone()];
        assert!(path_allowed_without_pick(&cached, Some(&local), &distinct, false));
        assert!(!path_allowed_without_pick(&cached, Some(&local), &[], false));
        assert!(outside_app_data(&cached, Some(&local)));
        assert!(path_allowed_without_pick(&root.join("elsewhere.bin"), Some(&local), &[], true));

        let _ = std::fs::remove_dir_all(&root);
    }
}

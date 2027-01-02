//! # Import/export module.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::pin::Pin;

use anyhow::{Context as _, Result, bail, ensure, format_err};
use futures::TryStreamExt;
use futures_lite::FutureExt;
use pgp::types::KeyDetails;
use pin_project::pin_project;

use tokio::fs::{self, File};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio_tar::Archive;

use crate::blob::BlobDirContents;
use crate::chat::delete_and_reset_all_device_msgs;
use crate::config::Config;
use crate::context::{Context, ContextBuilder};
use crate::events::EventType;
use crate::key::{self, DcKey, SignedSecretKey, self_fingerprint};
use crate::log::{LogExt, warn};
use crate::pgp::{autocrypt2, pgp_time};
use crate::qr::DCBACKUP_VERSION;
use crate::sql;
use crate::tools::{
    TempPathGuard, create_folder, delete_file, get_filesuffix_lc, read_file, time, usize_to_u64,
    write_file,
};

mod transfer;

pub(crate) use transfer::maybe_readd_backup_transfer_msg;
pub use transfer::{BackupAcceptor, BackupProvider, get_backup, send_backup};

// Name of the database file in the backup.
const DBFILE_BACKUP_NAME: &str = "dc_database_backup.sqlite";
pub(crate) const BLOBS_BACKUP_NAME: &str = "blobs_backup";

/// Import/export command.
#[derive(Debug, Display, Copy, Clone, PartialEq, Eq, FromPrimitive, ToPrimitive)]
#[repr(u32)]
pub enum ImexMode {
    /// Export all private keys and all public keys of the user to the
    /// directory given as `path`. The default key is written to the files
    /// `{public,private}-key-<addr>-default-<fingerprint>.asc`, if there are more keys, they are
    /// written to files as `{public,private}-key-<addr>-<id>-<fingerprint>.asc`.
    ExportSelfKeys = 1,

    /// Import private keys found in `path` if it is a directory, otherwise import a private key
    /// from `path`.
    /// The last imported key is made the default keys unless its name contains the string `legacy`.
    /// Public keys are not imported.
    ImportSelfKeys = 2,

    /// Export a backup to the directory given as `path` with the given `passphrase`.
    /// The backup contains all contacts, chats, images and other data and device independent settings.
    /// The backup does not contain device dependent settings as ringtones or LED notification settings.
    /// The name of the backup is `delta-chat-backup-<day>-<number>-<addr>.tar`.
    ExportBackup = 11,

    /// `path` is the file (not: directory) to import. The file is normally
    /// created by DC_IMEX_EXPORT_BACKUP and detected by imex_has_backup(). Importing a backup
    /// is only possible as long as the context is not configured or used in another way.
    ImportBackup = 12,

    /// Export a fully encrypted backup archive to the directory given as `path`.
    ///
    /// Unlike [`ImexMode::ExportBackup`], which keeps attachments as plaintext entries
    /// inside the TAR for interoperability, this encrypts the whole archive stream
    /// (inner SQLCipher-encrypted database plus attachments) with a key derived from
    /// the required non-empty `passphrase` (Argon2id) using AES-256-GCM chunk records.
    /// Import with [`ImexMode::ImportBackup`] or `import_backup`, which auto-detects
    /// this format. Output file keeps the `delta-chat-backup-*.tar` name so backup
    /// discovery finds it; contents are an authenticated encrypted container.
    ExportEncryptedBackup = 13,
}

/// Import/export things.
///
/// What to do is defined by the `what` parameter.
///
/// During execution of the job,
/// some events are sent out:
///
/// - A number of `DC_EVENT_IMEX_PROGRESS` events are sent and may be used to create
///   a progress bar or stuff like that. Moreover, you'll be informed when the imex-job is done.
///
/// - For each file written on export, the function sends `DC_EVENT_IMEX_FILE_WRITTEN`
///
/// Only one import-/export-progress can run at the same time.
/// To cancel an import-/export-progress, drop the future returned by this function.
pub async fn imex(
    context: &Context,
    what: ImexMode,
    path: &Path,
    passphrase: Option<String>,
) -> Result<()> {
    let cancel = context.alloc_ongoing().await?;

    let res = {
        let _guard = context.scheduler.pause(context).await?;
        imex_inner(context, what, path, passphrase)
            .race(async {
                cancel.recv().await.ok();
                Err(format_err!("canceled"))
            })
            .await
    };
    context.free_ongoing().await;

    if let Err(err) = res.as_ref() {
        // We are using Anyhow's .context() and to show the inner error, too, we need the {:#}:
        error!(context, "{:#}", err);
        warn!(context, "IMEX failed to complete: {:#}", err);
        context.emit_event(EventType::ImexProgress(0));
    } else {
        info!(context, "IMEX successfully completed");
        context.emit_event(EventType::ImexProgress(1000));
    }

    res
}

/// Returns the filename of the backup found (otherwise an error)
pub async fn has_backup(_context: &Context, dir_name: &Path) -> Result<String> {
    let mut dir_iter = tokio::fs::read_dir(dir_name).await?;
    let mut newest_backup_name = "".to_string();
    let mut newest_backup_path: Option<PathBuf> = None;

    while let Ok(Some(dirent)) = dir_iter.next_entry().await {
        let path = dirent.path();
        let name = dirent.file_name();
        let name: String = name.to_string_lossy().into();
        if name.starts_with("delta-chat")
            && name.ends_with(".tar")
            && (newest_backup_name.is_empty() || name > newest_backup_name)
        {
            // We just use string comparison to determine which backup is newer.
            // This works fine because the filenames have the form `delta-chat-backup-2023-10-18-00-foo@example.com.tar`
            newest_backup_path = Some(path);
            newest_backup_name = name;
        }
    }

    match newest_backup_path {
        Some(path) => Ok(path.to_string_lossy().into_owned()),
        None => bail!("no backup found in {}", dir_name.display()),
    }
}

async fn set_self_key(context: &Context, armored: &str) -> Result<()> {
    let secret_key = SignedSecretKey::from_asc(armored)?;
    let new_secret_key = key::store_self_keypair(context, secret_key.clone()).await?;
    ensure!(
        new_secret_key == secret_key,
        "Failed to import key because we already have a key"
    );

    info!(
        context,
        "Stored self key: {:?}.",
        secret_key.public_key().fingerprint()
    );
    Ok(())
}

async fn imex_inner(
    context: &Context,
    what: ImexMode,
    path: &Path,
    passphrase: Option<String>,
) -> Result<()> {
    info!(
        context,
        "{} path: {}",
        match what {
            ImexMode::ExportSelfKeys | ImexMode::ExportBackup => "Export",
            ImexMode::ExportEncryptedBackup => "Export",
            ImexMode::ImportSelfKeys | ImexMode::ImportBackup => "Import",
        },
        path.display()
    );
    ensure!(context.sql.is_open().await, "Database not opened.");
    context.emit_event(EventType::ImexProgress(1));

    if what == ImexMode::ExportBackup || what == ImexMode::ExportSelfKeys {
        // before we export anything, make sure the private key exists
        key::ensure_secret_key_exists(context)
            .await
            .context("Cannot create private key or private key not available")?;

        create_folder(context, path).await?;
    }

    match what {
        ImexMode::ExportSelfKeys => export_self_keys(context, path).await,
        ImexMode::ImportSelfKeys => import_self_keys(context, path).await,

        ImexMode::ExportBackup => {
            export_backup(context, path, passphrase.unwrap_or_default()).await
        }
        ImexMode::ExportEncryptedBackup => {
            export_encrypted_backup(context, path, passphrase.unwrap_or_default()).await
        }
        ImexMode::ImportBackup => {
            import_backup(context, path, passphrase.unwrap_or_default()).await
        }
    }
}

/// Imports backup into the currently open database.
///
/// On success the contents of the currently open database are replaced;
/// on failure the open database and its blobs are left unchanged.
///
/// `passphrase` is the passphrase used to open backup database. If backup is unencrypted, pass
/// empty string here.
async fn import_backup(
    context: &Context,
    backup_to_import: &Path,
    passphrase: String,
) -> Result<()> {
    let backup_file = File::open(backup_to_import).await?;
    let file_size = backup_file.metadata().await?.len();
    if file_size == 0 {
        bail!("backup file is empty");
    }
    info!(
        context,
        "Import \"{}\" ({} bytes) to \"{}\".",
        backup_to_import.display(),
        file_size,
        context.get_dbfile().display()
    );

    import_backup_stream(context, backup_file, file_size, passphrase).await?;
    Ok(())
}

/// Imports backup by reading a tar file from a stream.
///
/// `file_size` is used to calculate the progress
/// and emit progress events.
/// Ideally it is the sum of the entry
/// sizes without the header overhead,
/// but can be estimated as tar file size
/// in which case the progress is underestimated
/// and may not reach 99.9% by the end of import.
/// Underestimating is better than
/// overestimating because the progress
/// jumps to 100% instead of getting stuck at 99.9%
/// for some time.
pub(crate) async fn import_backup_stream<R: tokio::io::AsyncRead + Unpin>(
    context: &Context,
    backup_file: R,
    file_size: u64,
    passphrase: String,
) -> Result<()> {
    ensure!(
        !context.is_configured().await?,
        "Cannot import backups to accounts in use"
    );
    ensure!(
        !context.scheduler.is_running().await,
        "Cannot import backup, IO is running"
    );

    use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _};
    let mut reader = tokio::io::BufReader::new(backup_file);
    // `fill_buf()` may return fewer than the 16 magic bytes on a network
    // stream, so collect the prefix across reads before deciding the type.
    let mut prefix = Vec::with_capacity(ENCRYPTED_BACKUP_MAGIC.len());
    while prefix.len() < ENCRYPTED_BACKUP_MAGIC.len() {
        let head = reader.fill_buf().await?;
        if head.is_empty() {
            break;
        }
        let want = ENCRYPTED_BACKUP_MAGIC.len().saturating_sub(prefix.len());
        let take = head.len().min(want);
        prefix.extend_from_slice(head.get(..take).unwrap_or(&[]));
        reader.consume(take);
    }
    let is_encrypted = prefix.as_slice() == ENCRYPTED_BACKUP_MAGIC.as_slice();
    // Put the consumed prefix back in front of the remaining stream.
    let reader = std::io::Cursor::new(prefix).chain(reader);
    let backup_file = if is_encrypted {
        EncryptedOrPlainReader::Decrypted(Box::new(
            EncryptedBackupStreamReader::new(reader, passphrase.clone())
                .await
                .context("cannot open encrypted backup")?,
        ))
    } else {
        EncryptedOrPlainReader::Plain(reader)
    };

    #[cfg(not(target_arch = "wasm32"))]
    {
        // Restore into a separate temporary context first. The live pool is
        // never closed or reopened without the profile's key, and the live DB
        // file and blobs are untouched unless staging fully succeeds. Stage inside
        // the profile's own parent directory (writable app-private storage on
        // Android <=12, same filesystem as blobdir for O(1) rename) and encrypt
        // the staging DB with an ephemeral random passphrase so plaintext DB bytes
        // are never written to disk.
        let parent_dir = staging_parent_dir(context)?;
        fs::create_dir_all(&parent_dir)
            .await
            .with_context(|| format!("Failed to create staging parent directory {parent_dir:?}"))?;
        cleanup_stale_staging_dirs(context, &parent_dir).await;

        let staging_dir = tempfile::Builder::new()
            .prefix(STAGING_DIR_PREFIX)
            .tempdir_in(&parent_dir)
            .with_context(|| format!("Failed to create staging directory in {parent_dir:?}"))?;
        let staging = ContextBuilder::new(staging_dir.path().join("staging.sqlite"))
            .build()
            .await
            .context("Failed to create staging context")?;
        let staging_passphrase = StagingPassphrase::generate();
        staging
            .sql
            .open(&staging, staging_passphrase.as_str().to_string())
            .await?;

        let staged =
            import_backup_stream_inner(context, &staging, backup_file, file_size, passphrase).await;
        staging.sql.close().await;
        let staging_blobdir = staging.get_blobdir().to_path_buf();
        let staging_db = staging.get_dbfile().to_path_buf();
        drop(staging);

        let res = match staged {
            Err(e) => Err(e),
            Ok(blobs) => {
                commit_staged_backup(
                    context,
                    &staging_blobdir,
                    &staging_db,
                    staging_passphrase.as_str(),
                    &blobs,
                )
                .await
            }
        };
        drop(staging_passphrase);
        staging_dir.close().log_err(context).ok();
        res
    }

    #[cfg(target_arch = "wasm32")]
    {
        import_backup_stream_wasm(context, backup_file, file_size, passphrase).await
    }
}

/// Reader that emits progress events as bytes are read from it.
#[pin_project]
struct ProgressReader<R> {
    /// Wrapped reader.
    #[pin]
    inner: R,

    /// Number of bytes successfully read from the internal reader.
    read: u64,

    /// Total size of the backup .tar file expected to be read from the reader.
    /// Used to calculate the progress.
    file_size: u64,

    /// Last progress emitted to avoid emitting the same progress value twice.
    last_progress: u16,

    /// Context for emitting progress events.
    context: Context,
}

impl<R> ProgressReader<R> {
    fn new(r: R, context: Context, file_size: u64) -> Self {
        Self {
            inner: r,
            read: 0,
            file_size,
            last_progress: 1,
            context,
        }
    }
}

impl<R> AsyncRead for ProgressReader<R>
where
    R: AsyncRead,
{
    #[expect(clippy::arithmetic_side_effects)]
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.project();
        let before = buf.filled().len();
        let res = this.inner.poll_read(cx, buf);
        if let std::task::Poll::Ready(Ok(())) = res {
            *this.read = this
                .read
                .saturating_add(usize_to_u64(buf.filled().len() - before));

            let progress = imex_permille(*this.read, *this.file_size);
            if progress > *this.last_progress {
                this.context.emit_event(EventType::ImexProgress(progress));
                *this.last_progress = progress;
            }
        }
        res
    }
}

/// Unpacks and imports the backup into `staging`, checking version and running
/// migrations there. Progress events go to `context` (the live profile).
/// Cleanup is the caller's: dropping the staging context's temp dir after
/// closing its pool removes every staged file on success and failure alike.
async fn import_backup_stream_inner<R: tokio::io::AsyncRead + Unpin>(
    context: &Context,
    staging: &Context,
    backup_file: R,
    file_size: u64,
    passphrase: String,
) -> Result<Vec<PathBuf>> {
    let backup_file = ProgressReader::new(backup_file, context.clone(), file_size);
    let mut archive = Archive::new(backup_file);

    let mut entries = archive.entries().context("Failed to get archive entries")?;
    let unpack_dir = staging.get_blobdir();
    let mut staged_blobs = Vec::new();
    let mut seen_names = std::collections::HashSet::new();
    let mut unpacked_db_path: Option<PathBuf> = None;
    while let Some(mut f) = entries
        .try_next()
        .await
        .context("Failed to get next entry")?
    {
        // Regular files only: skip symlinks, hardlinks, directories and special
        // entries BEFORE unpack so no link or device node is ever created.
        if !f.header().entry_type().is_file() {
            continue;
        }
        // Use ONLY the sanitized path returned by unpack_in (None = skipped,
        // e.g. `..` traversal). Never join raw header `path` onto unpack_dir.
        let Some(unpacked) = f
            .unpack_in(unpack_dir)
            .await
            .context("Failed to unpack file")?
        else {
            continue;
        };
        if unpacked.file_name() == Some(OsStr::new(DBFILE_BACKUP_NAME)) {
            ensure!(unpacked_db_path.is_none(), "Duplicate database in backup");
            unpacked_db_path = Some(unpacked.clone());
            continue;
        }
        // async_tar unpacked to $BLOBDIR/BLOBS_BACKUP_NAME/, so we move the file afterwards.
        let Some(name) = unpacked.file_name().map(OsStr::to_os_string) else {
            warn!(context, "No file name");
            continue;
        };
        ensure!(
            seen_names.insert(name.clone()),
            "Duplicate file name in backup archive: {}",
            name.to_string_lossy()
        );
        let to_path = unpack_dir.join(&name);
        if unpacked != to_path {
            fs::rename(&unpacked, &to_path)
                .await
                .context("Failed to move file to blobdir")?;
        }
        staged_blobs.push(PathBuf::from(name));
    }

    let unpacked_database = unpacked_db_path.unwrap_or_else(|| unpack_dir.join(DBFILE_BACKUP_NAME));
    staging
        .sql
        .import(&unpacked_database, passphrase)
        .await
        .context("cannot import unpacked database")?;
    check_backup_version(staging).await?;
    fs::remove_file(&unpacked_database)
        .await
        .context("cannot remove unpacked database")
        .log_err(context)
        .ok();
    staging.sql.run_migrations(staging).await?;
    Ok(staged_blobs)
}

#[cfg(not(target_arch = "wasm32"))]
const STAGING_DIR_PREFIX: &str = ".velta-restore-staging-";

/// Ephemeral random passphrase for the restore staging SQLite database.
/// Overwrites its backing buffer on drop so the key does not linger in memory.
#[cfg(not(target_arch = "wasm32"))]
struct StagingPassphrase(String);

#[cfg(not(target_arch = "wasm32"))]
impl StagingPassphrase {
    fn generate() -> Self {
        let mut raw: [u8; 32] = rand::random();
        let encoded = hex::encode(raw);
        raw.fill(0);
        std::hint::black_box(&raw);
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
        Self(encoded)
    }

    fn as_str(&self) -> &str {
        &self.0
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for StagingPassphrase {
    fn drop(&mut self) {
        let mut bytes = std::mem::take(&mut self.0).into_bytes();
        bytes.fill(0);
        std::hint::black_box(&bytes);
        std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn staging_parent_dir(context: &Context) -> Result<PathBuf> {
    match context.get_dbfile().parent() {
        Some(parent) if !parent.as_os_str().is_empty() => Ok(parent.to_path_buf()),
        _ => std::env::current_dir().context("Failed to determine staging parent directory"),
    }
}

#[cfg(not(target_arch = "wasm32"))]
async fn cleanup_stale_staging_dirs(context: &Context, parent_dir: &Path) {
    let mut entries = match fs::read_dir(parent_dir).await {
        Ok(entries) => entries,
        Err(e) => {
            warn!(
                context,
                "Failed to scan {parent_dir:?} for stale restore staging dirs: {e:#}"
            );
            return;
        }
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with(STAGING_DIR_PREFIX) {
            continue;
        }
        if entry
            .file_type()
            .await
            .map(|ft| ft.is_dir())
            .unwrap_or(false)
        {
            fs::remove_dir_all(entry.path()).await.log_err(context).ok();
        }
    }
}

async fn move_staged_blob(from: &Path, to: &Path, target_blobdir: &Path) -> Result<()> {
    match fs::rename(from, to).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
            let tmp = TempPathGuard::new(
                target_blobdir.join(format!("tmp-imex-{}", rand::random::<u64>())),
            );
            fs::copy(from, &*tmp)
                .await
                .context("Failed to copy staged blob")?;
            fs::rename(&*tmp, to)
                .await
                .context("Failed to move file to blobdir")?;
            fs::remove_file(from).await.ok();
            Ok(())
        }
        Err(e) => Err(e).context("Failed to move staged blob to blobdir"),
    }
}

/// Moves staged blobs into `target_blobdir` and runs `import_db` under the
/// `attachment_migration` lock. Any existing live target blob is first renamed
/// aside into `rollback_dir` (zero copy on the same filesystem), and every
/// installed new blob is tracked. On ANY error from blob moves or `import_db`,
/// installed blobs are removed and all aside originals are renamed back, so the
/// live blob set matches the pre-commit state. `rollback_dir` is removed on both
/// success and failure.
async fn commit_blobs_with_rollback<F, Fut>(
    context: &Context,
    target_blobdir: &Path,
    staging_blobdir: &Path,
    rollback_dir: &Path,
    blobs: &[PathBuf],
    import_db: F,
) -> Result<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    // Serialize with any background plaintext-blob migration started at
    // open, or it could encrypt an old blob over the committed copy.
    let _migration = context.attachment_migration.lock().await;
    if fs::try_exists(rollback_dir).await? {
        fs::remove_dir_all(rollback_dir).await.ok();
    }
    fs::create_dir_all(rollback_dir)
        .await
        .context("Failed to create blob rollback directory")?;

    let mut installed: Vec<PathBuf> = Vec::new();
    let mut moved_aside: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut seen_targets = std::collections::HashSet::new();

    let committed: Result<()> = async {
        for rel in blobs {
            ensure!(
                rel.components().count() == 1 && rel.file_name().is_some(),
                "Unexpected staged blob path: {rel:?}"
            );
            ensure!(
                seen_targets.insert(rel.clone()),
                "Duplicate staged blob target: {rel:?}"
            );
            let from = staging_blobdir.join(rel);
            let to = target_blobdir.join(rel);
            if fs::try_exists(&to).await? {
                let aside = rollback_dir.join(format!("aside-{}", moved_aside.len()));
                fs::rename(&to, &aside)
                    .await
                    .context("Failed to set existing blob aside")?;
                moved_aside.push((aside, to.clone()));
            }
            move_staged_blob(&from, &to, target_blobdir).await?;
            installed.push(to);
        }
        import_db().await
    }
    .await;

    if let Err(e) = committed {
        for path in installed.iter().rev() {
            if let Err(re) = fs::remove_file(path).await {
                if re.kind() != std::io::ErrorKind::NotFound {
                    warn!(context, "Rollback failed to remove new blob {path:?}: {re}");
                }
            }
        }
        for (aside, to) in moved_aside.iter().rev() {
            if let Err(re) = fs::rename(aside, to).await {
                warn!(context, "Rollback failed to restore blob {to:?}: {re}");
            }
        }
        fs::remove_dir_all(rollback_dir).await.log_err(context).ok();
        return Err(e);
    }

    fs::remove_dir_all(rollback_dir).await.log_err(context).ok();
    Ok(())
}

/// Commits a validated staging restore to the live profile. Importing the
/// staged DB through the already-open live pool keeps its original key (and
/// encryption state) without needing to know or reopen with that key. Staging
/// already ran `run_migrations` and `sqlcipher_export` copied its schema and
/// `dbversion`, so nothing fallible runs after the live DB is replaced.
#[cfg(not(target_arch = "wasm32"))]
async fn commit_staged_backup(
    context: &Context,
    staging_blobdir: &Path,
    staging_db: &Path,
    staging_passphrase: &str,
    blobs: &[PathBuf],
) -> Result<()> {
    let target_blobdir = context.get_blobdir().to_path_buf();
    // Named with STAGING_DIR_PREFIX so cleanup_stale_staging_dirs also sweeps
    // crash-leftover rollback dirs on the next restore; same filesystem as
    // blobdir (staging parent dir), so `fs::rename` aside is zero-copy.
    let rollback_dir = staging_parent_dir(context)?.join(format!(
        "{STAGING_DIR_PREFIX}rollback-{:016x}",
        rand::random::<u64>()
    ));
    commit_blobs_with_rollback(
        context,
        &target_blobdir,
        staging_blobdir,
        &rollback_dir,
        blobs,
        async || {
            context
                .sql
                .import(staging_db, staging_passphrase.to_string())
                .await
                .context("cannot import staged database")
        },
    )
    .await?;

    // After sql.import replaced main via VACUUM + sqlcipher_export, bump the
    // schema_version cookie outside a transaction so all pooled connections
    // reload virtual-table schema (standalone #1174/#1200 restore no longer
    // runs live run_migrations which used to do this). Non-fallible after commit.
    context
        .sql
        .call(false, |conn| {
            let cur: i64 = conn.query_row("PRAGMA schema_version", [], |r| r.get(0))?;
            conn.pragma_update(None, "schema_version", cur.wrapping_add(1))?;
            Ok(())
        })
        .await
        .log_err(context)
        .ok();

    context.emit_event(EventType::ImexProgress(999));
    context.emit_event(EventType::AccountsItemChanged);

    crate::blob::migrate_plaintext_blobs(context)
        .await
        .log_err(context)
        .ok();

    delete_and_reset_all_device_msgs(context)
        .await
        .log_err(context)
        .ok();

    autocrypt2::ratchet_after_import(context, pgp_time())
        .await
        .log_err(context)
        .ok();
    Ok(())
}

#[cfg(target_arch = "wasm32")]
async fn import_backup_stream_wasm<R: tokio::io::AsyncRead + Unpin>(
    context: &Context,
    backup_file: R,
    file_size: u64,
    passphrase: String,
) -> Result<()> {
    // Never pass live `context` as staging. Staging has its OWN MemVfs DB name
    // and its OWN blobdir in tokio shim fs; live pool, live MemVfs DB and live
    // blobdir are untouched until staging passes unpack, DB header/passphrase
    // checks, backup_version check and migrations.
    let tag = format!("{:016x}", rand::random::<u64>());
    let staging_db_name = format!("velta-imex-staging-{tag}.sqlite");
    let staging = ContextBuilder::new(PathBuf::from(&staging_db_name))
        .build()
        .await
        .context("Failed to create wasm staging context")?;
    let staging_blobdir = staging.get_blobdir().to_path_buf();
    let work_dir = PathBuf::from(format!(".velta-imex-work-{tag}"));
    tokio::fs::create_dir_all(&work_dir).await.ok();

    let res = run_wasm_staged_restore(
        context,
        &staging,
        &staging_db_name,
        &work_dir,
        backup_file,
        file_size,
        passphrase,
    )
    .await;

    staging.sql.close().await;
    sql::wasm_sqlite_drop(&staging_db_name);
    tokio::fs::remove_dir_all(&staging_blobdir).await.ok();
    tokio::fs::remove_dir_all(&work_dir).await.ok();
    res
}

#[cfg(target_arch = "wasm32")]
async fn run_wasm_staged_restore<R: tokio::io::AsyncRead + Unpin>(
    context: &Context,
    staging: &Context,
    staging_db_name: &str,
    work_dir: &Path,
    backup_file: R,
    file_size: u64,
    passphrase: String,
) -> Result<()> {
    let blobs = import_backup_stream_inner(context, staging, backup_file, file_size, passphrase)
        .await
        .context("wasm backup staging failed")?;

    // Validated + migrated staging DB snapshot (plain SQLite via VACUUM INTO,
    // no config mutation). Also snapshot current live DB from its open pool so
    // even an unexpected live pool reopen failure can be rolled back.
    let staged_bytes = wasm_vacuum_snapshot_to_bytes(&staging.sql, work_dir).await?;
    let live_bytes = wasm_vacuum_snapshot_to_bytes(&context.sql, work_dir).await?;

    // Pre-write both snapshot files to tokio shim fs BEFORE touching live so
    // rollback never has to write a new file after a failure.
    let staged_shim_db = work_dir.join("staged.sqlite");
    let live_rollback_shim = work_dir.join("live-rollback.sqlite");
    tokio::fs::write(&staged_shim_db, &staged_bytes)
        .await
        .context("Failed to write staged wasm snapshot")?;
    tokio::fs::write(&live_rollback_shim, &live_bytes)
        .await
        .context("Failed to write live rollback snapshot")?;
    drop(staged_bytes);
    drop(live_bytes);

    let target_blobdir = context.get_blobdir().to_path_buf();
    let staging_blobdir = staging.get_blobdir().to_path_buf();
    let rollback_dir = work_dir.join(format!("blob-rollback-{staging_db_name}"));
    // Keep blob rollback dir inside work_dir's sibling storage: blobdir parent
    // (shim fs root) is fine for in-memory shim fs renames on wasm; place it in
    // work_dir? rollback_dir must be on same fs — tokio shim fs is ONE in-memory
    // store, so work_dir is same filesystem as target_blobdir.
    commit_blobs_with_rollback(
        context,
        &target_blobdir,
        &staging_blobdir,
        &rollback_dir,
        &blobs,
        async || {
            if let Err(e) = context.sql.import(&staged_shim_db, String::new()).await {
                // Restore prior live MemVfs DB from pre-written snapshot and
                // reopen pool on it; commit_blobs_with_rollback then restores blobs.
                if let Err(re) = context.sql.import(&live_rollback_shim, String::new()).await {
                    warn!(
                        context,
                        "wasm live DB rollback after failed import failed: {re:#}"
                    );
                }
                return Err(e).context("cannot import staged database");
            }
            Ok(())
        },
    )
    .await?;

    // Nothing fallible runs after commit (migrations already ran on staging).
    context.emit_event(EventType::ImexProgress(999));
    context.emit_event(EventType::AccountsItemChanged);

    crate::blob::migrate_plaintext_blobs(context)
        .await
        .log_err(context)
        .ok();

    delete_and_reset_all_device_msgs(context)
        .await
        .log_err(context)
        .ok();

    autocrypt2::ratchet_after_import(context, pgp_time())
        .await
        .log_err(context)
        .ok();
    Ok(())
}

/// Consistent plain-SQLite snapshot of an open `Sql` pool into bytes. Uses
/// `VACUUM INTO` on a fresh MemVfs name (never reads main file bypassing WAL),
/// then `sql::wasm_sqlite_export_to_memfs` moves it out of MemVfs into tokio
/// shim fs where it is read into memory and removed from both filesystems.
#[cfg(target_arch = "wasm32")]
async fn wasm_vacuum_snapshot_to_bytes(db: &sql::Sql, work_dir: &Path) -> Result<Vec<u8>> {
    tokio::fs::create_dir_all(work_dir)
        .await
        .context("Failed to create wasm snapshot directory")?;
    let vac_name = format!(
        "{}/vac-{:016x}.sqlite",
        work_dir.to_string_lossy(),
        rand::random::<u64>()
    );
    let dest = vac_name.clone();
    db.call(false, move |conn| {
        conn.execute("VACUUM INTO ?", (dest,))
            .context("failed to vacuum into wasm snapshot")?;
        Ok(())
    })
    .await?;
    sql::wasm_sqlite_export_to_memfs(&vac_name)?;
    let bytes = tokio::fs::read(&vac_name)
        .await
        .with_context(|| format!("failed to read wasm snapshot {vac_name}"))?;
    tokio::fs::remove_file(&vac_name).await.ok();
    sql::wasm_sqlite_drop(&vac_name);
    Ok(bytes)
}

/*******************************************************************************
 * Export backup
 ******************************************************************************/

/// Returns Ok((temp_db_path, temp_path, dest_path)) on success. Unencrypted database can be
/// written to temp_db_path. The backup can then be written to temp_path. If the backup succeeded,
/// it can be renamed to dest_path. This guarantees that the backup is complete.
fn get_next_backup_path(
    folder: &Path,
    fingerprint: &str,
    backup_time: i64,
) -> Result<(PathBuf, PathBuf, PathBuf)> {
    let folder = PathBuf::from(folder);
    let stem = chrono::DateTime::<chrono::Utc>::from_timestamp(backup_time, 0)
        .context("can't get next backup path")?
        // Don't change this file name format, in `dc_imex_has_backup` we use string comparison to determine which backup is newer:
        .format("delta-chat-backup-%Y-%m-%d")
        .to_string();

    // 64 backup files per day should be enough for everyone
    for i in 0..64 {
        let mut tempdbfile = folder.clone();
        tempdbfile.push(format!("{stem}-{i:02}-{fingerprint}.db"));

        let mut tempfile = folder.clone();
        tempfile.push(format!("{stem}-{i:02}-{fingerprint}.tar.part"));

        let mut destfile = folder.clone();
        destfile.push(format!("{stem}-{i:02}-{fingerprint}.tar"));

        if !tempdbfile.exists() && !tempfile.exists() && !destfile.exists() {
            return Ok((tempdbfile, tempfile, destfile));
        }
    }
    bail!("could not create backup file, disk full?");
}

/// Imports secret key from a file.
async fn import_secret_key(context: &Context, path: &Path) -> Result<()> {
    let buf = read_file(context, path).await?;
    let armored = std::string::String::from_utf8_lossy(&buf);
    set_self_key(context, &armored).await?;
    Ok(())
}

/// Imports secret keys from the provided file or directory.
///
/// If provided path is a file, ASCII-armored secret key is read from the file
/// and set as the default key.
///
/// If provided path is a directory, all files with .asc extension
/// containing secret keys are imported and the last successfully
/// imported which does not contain the string "legacy" in its filename
/// is set as the default.
#[expect(clippy::arithmetic_side_effects)]
async fn import_self_keys(context: &Context, path: &Path) -> Result<()> {
    let attr = tokio::fs::metadata(path).await?;

    if attr.is_file() {
        info!(
            context,
            "Importing secret key from {} as the default key.",
            path.display()
        );
        import_secret_key(context, path).await?;
        return Ok(());
    }

    let mut imported_cnt = 0;

    let mut dir_handle = tokio::fs::read_dir(&path).await?;
    while let Ok(Some(entry)) = dir_handle.next_entry().await {
        let entry_fn = entry.file_name();
        let name_f = entry_fn.to_string_lossy();
        let path_plus_name = path.join(&entry_fn);
        if let Some(suffix) = get_filesuffix_lc(&name_f) {
            if suffix != "asc" {
                continue;
            }
        } else {
            continue;
        };
        info!(
            context,
            "Considering key file: {}.",
            path_plus_name.display()
        );

        if let Err(err) = import_secret_key(context, &path_plus_name).await {
            warn!(
                context,
                "Failed to import secret key from {}: {:#}.",
                path_plus_name.display(),
                err
            );
            continue;
        }

        imported_cnt += 1;
    }
    ensure!(
        imported_cnt > 0,
        "No private keys found in {}.",
        path.display()
    );
    Ok(())
}

#[expect(clippy::arithmetic_side_effects)]
async fn export_self_keys(context: &Context, dir: &Path) -> Result<()> {
    let mut export_errors = 0;

    let keys = context
        .sql
        .query_map_vec(
            "SELECT id, private_key, id=(SELECT value FROM config WHERE keyname='key_id') FROM keypairs;",
            (),
            |row| {
                let id = row.get(0)?;
                let private_key_blob: Vec<u8> = row.get(1)?;
                let private_key = SignedSecretKey::from_slice(&private_key_blob);
                let is_default: i32 = row.get(2)?;

                Ok((id, private_key, is_default))
            },
        )
        .await?;
    for (id, private_key, is_default) in keys {
        let id = (is_default == 0).then_some(id);

        let Ok(private_key) = private_key else {
            export_errors += 1;
            continue;
        };

        if let Err(err) = export_key_to_asc_file(context, dir, id, &private_key).await {
            error!(context, "Failed to export private key: {:#}.", err);
            export_errors += 1;
        }

        let public_key = private_key.to_public_key();

        if let Err(err) = export_key_to_asc_file(context, dir, id, &public_key).await {
            error!(context, "Failed to export public key: {:#}.", err);
            export_errors += 1;
        }
    }

    ensure!(export_errors == 0, "errors while exporting keys");
    Ok(())
}

/// Returns the exported key file name inside `dir`.
async fn export_key_to_asc_file<T>(
    context: &Context,
    dir: &Path,
    id: Option<i64>,
    key: &T,
) -> Result<String>
where
    T: DcKey,
{
    let file_name = {
        let kind = match T::is_private() {
            false => "public",
            true => "private",
        };
        let id = id.map_or("default".into(), |i| i.to_string());
        let fp = key.dc_fingerprint().hex();
        format!("{kind}-key-{id}-{fp}.asc")
    };
    let path = dir.join(&file_name);
    info!(context, "Exporting key to {}.", path.display());

    // Delete the file if it already exists.
    delete_file(context, &path).await.ok();

    let content = key.to_asc().into_bytes();
    write_file(context, &path, &content)
        .await
        .with_context(|| format!("cannot write key to {}", path.display()))?;
    context.emit_event(EventType::ImexFileWritten(path));
    Ok(file_name)
}

/// Exports the database to a separate file with the given passphrase.
///
/// Set passphrase to empty string to export the database unencrypted.
#[expect(clippy::arithmetic_side_effects)]
async fn export_backup(context: &Context, dir: &Path, passphrase: String) -> Result<()> {
    // get a fine backup file name (the name includes the date so that multiple backup instances are possible)
    let now = time();
    let fingerprint = self_fingerprint(context).await?;
    let (temp_db_path, temp_path, dest_path) = get_next_backup_path(dir, fingerprint, now)?;
    let temp_db_path = TempPathGuard::new(temp_db_path);
    let temp_path = TempPathGuard::new(temp_path);

    export_database(context, &temp_db_path, passphrase)
        .await
        .context("could not export database")?;

    info!(
        context,
        "Backup '{}' to '{}'.",
        context.get_dbfile().display(),
        dest_path.display(),
    );

    let file = File::create(&temp_path).await?;
    let blobdir = BlobDirContents::new(context).await?;

    let mut file_size = 0;
    file_size += temp_db_path.metadata()?.len();
    for blob in blobdir.iter() {
        file_size += blob.plaintext_len(context)?
    }

    export_backup_stream(context, &temp_db_path, blobdir, file, file_size)
        .await
        .context("Exporting backup to file failed")?;
    fs::rename(temp_path, &dest_path).await?;
    context.emit_event(EventType::ImexFileWritten(dest_path));
    Ok(())
}

/// Writer that emits progress events as bytes are written into it.
#[pin_project]
struct ProgressWriter<W> {
    /// Wrapped writer.
    #[pin]
    inner: W,

    /// Number of bytes successfully written into the internal writer.
    written: u64,

    /// Total size of the backup .tar file expected to be written into the writer.
    /// Used to calculate the progress.
    file_size: u64,

    /// Last progress emitted to avoid emitting the same progress value twice.
    last_progress: u16,

    /// Context for emitting progress events.
    context: Context,
}

impl<W> ProgressWriter<W> {
    fn new(w: W, context: Context, file_size: u64) -> Self {
        Self {
            inner: w,
            written: 0,
            file_size,
            last_progress: 1,
            context,
        }
    }
}

impl<W> AsyncWrite for ProgressWriter<W>
where
    W: AsyncWrite,
{
    #[expect(clippy::arithmetic_side_effects)]
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<Result<usize, std::io::Error>> {
        let this = self.project();
        let res = this.inner.poll_write(cx, buf);
        if let std::task::Poll::Ready(Ok(written)) = res {
            *this.written = this.written.saturating_add(usize_to_u64(written));

            let progress = imex_permille(*this.written, *this.file_size);
            if progress > *this.last_progress {
                this.context.emit_event(EventType::ImexProgress(progress));
                *this.last_progress = progress;
            }
        }
        res
    }

    fn poll_flush(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), std::io::Error>> {
        self.project().inner.poll_flush(cx)
    }

    fn poll_shutdown(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), std::io::Error>> {
        self.project().inner.poll_shutdown(cx)
    }
}

/// Velta patch (#483): exports the database only (schema, messages, keys; no
/// blobdir entries). Same tar layout as [`export_backup_stream`] minus the
/// blobs, so `import_backup_stream` imports it unchanged.
pub(crate) async fn export_database_stream<W>(
    context: &Context,
    temp_db_path: &Path,
    writer: W,
    file_size: u64,
) -> Result<()>
where
    W: tokio::io::AsyncWrite + tokio::io::AsyncWriteExt + Unpin + Send + 'static,
{
    let writer = ProgressWriter::new(writer, context.clone(), file_size);
    let mut builder = tokio_tar::Builder::new(writer);

    builder
        .append_path_with_name(temp_db_path, DBFILE_BACKUP_NAME)
        .await?;

    builder.finish().await?;
    Ok(())
}

/// Exports the database and blobs into a stream.
pub(crate) async fn export_backup_stream<'a, W>(
    context: &'a Context,
    temp_db_path: &Path,
    blobdir: BlobDirContents<'a>,
    writer: W,
    file_size: u64,
) -> Result<()>
where
    W: tokio::io::AsyncWrite + tokio::io::AsyncWriteExt + Unpin + Send + 'static,
{
    let writer = ProgressWriter::new(writer, context.clone(), file_size);
    let mut builder = tokio_tar::Builder::new(writer);

    builder
        .append_path_with_name(temp_db_path, DBFILE_BACKUP_NAME)
        .await?;

    for blob in blobdir.iter() {
        let mut source = blob.open(context)?;
        let plaintext_len = source.len();
        let (writer, mut reader) = tokio::io::duplex(64 * 1024);
        let mut writer = tokio_util::io::SyncIoBridge::new(writer);
        let copy = tokio::task::spawn_blocking(move || std::io::copy(&mut source, &mut writer));
        let mut header = tokio_tar::Header::new_gnu();
        header.set_size(plaintext_len);
        header.set_mode(0o644);
        let path_in_archive = PathBuf::from(BLOBS_BACKUP_NAME).join(blob.as_name());
        builder
            .append_data(&mut header, path_in_archive, &mut reader)
            .await?;
        copy.await??;
    }

    builder.finish().await?;
    Ok(())
}

// Fully encrypted backup container (#1179), format version 1:
// Header (40 B): magic(16) | salt(16) | nonce_prefix(8).
// Chunk record: flags(1, bit0=LAST) | ct_len u32 BE | ct (AES-256-GCM + 16 B tag).
// Key: Argon2id(passphrase, salt, m=19456 KiB, t=2, p=1) -> 32 B.
// Chunk nonce: nonce_prefix(8) | chunk_index u32 BE; AAD: header(40) | index u32 BE | flags(1).
// Inner plaintext is the standard backup TAR (SQLCipher DB encrypted with the same
// passphrase + attachments), so import reuses the standard TAR import path once
// the outer stream is authenticated and decrypted. Plaintext tar/blobs never touch disk.
const ENCRYPTED_BACKUP_MAGIC: &[u8; 16] = b"VELTA-ENC-TAR01\0";
const ENCRYPTED_BACKUP_HEADER_LEN: usize = 40;
const ENCRYPTED_BACKUP_CHUNK_SIZE: usize = 65_536;
const ENCRYPTED_BACKUP_TAG_LEN: usize = 16;
const ENCRYPTED_BACKUP_MAX_RECORD_CT: usize = 65_552;
const ENCRYPTED_BACKUP_FLAG_LAST: u8 = 1;

fn derive_encrypted_backup_key(passphrase: &str, salt: &[u8]) -> Result<[u8; 32]> {
    use argon2::{Algorithm, Argon2, Params, Version};
    let params = Params::new(19_456, 2, 1, Some(32))
        .map_err(|e| anyhow::anyhow!("encrypted backup KDF params: {e}"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut key = [0u8; 32];
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|e| anyhow::anyhow!("encrypted backup passphrase KDF failed: {e}"))?;
    Ok(key)
}

fn encrypted_backup_chunk_inputs(
    header_bytes: &[u8],
    nonce_prefix: &[u8],
    index: u32,
    flags: u8,
) -> (Vec<u8>, Vec<u8>) {
    let mut nonce = Vec::with_capacity(12);
    nonce.extend_from_slice(nonce_prefix);
    nonce.extend_from_slice(&index.to_be_bytes());
    let mut aad = Vec::with_capacity(header_bytes.len().saturating_add(5));
    aad.extend_from_slice(header_bytes);
    aad.extend_from_slice(&index.to_be_bytes());
    aad.push(flags);
    (nonce, aad)
}

async fn read_backup_chunk<R: AsyncRead + Unpin>(
    reader: &mut R,
    buf: &mut [u8],
) -> std::io::Result<usize> {
    use tokio::io::AsyncReadExt as _;
    let target = buf.len();
    let mut filled = 0usize;
    while filled < target {
        let slice = buf.get_mut(filled..).unwrap_or(&mut []);
        let n = reader.read(slice).await?;
        if n == 0 {
            break;
        }
        filled = filled.saturating_add(n);
    }
    Ok(filled)
}

async fn encrypt_backup_stream_to_file(
    reader: tokio::io::DuplexStream,
    file: File,
    cipher: aes_gcm::Aes256Gcm,
    header_bytes: Vec<u8>,
    nonce_prefix: Vec<u8>,
) -> Result<()> {
    use aes_gcm::aead::{Aead as _, Payload};
    use tokio::io::AsyncWriteExt as _;

    let mut reader = reader;
    let mut writer = tokio::io::BufWriter::new(file);
    writer.write_all(&header_bytes).await?;

    let mut current = vec![0u8; ENCRYPTED_BACKUP_CHUNK_SIZE];
    let mut next = vec![0u8; ENCRYPTED_BACKUP_CHUNK_SIZE];
    let mut cur_len = read_backup_chunk(&mut reader, &mut current).await?;
    let mut index: u32 = 0;

    loop {
        let next_len = if cur_len < ENCRYPTED_BACKUP_CHUNK_SIZE {
            0
        } else {
            read_backup_chunk(&mut reader, &mut next).await?
        };
        let is_last = next_len == 0;
        let flags = if is_last {
            ENCRYPTED_BACKUP_FLAG_LAST
        } else {
            0
        };
        let plain = current.get(..cur_len).unwrap_or(&[]);
        let (nonce, aad) =
            encrypted_backup_chunk_inputs(&header_bytes, &nonce_prefix, index, flags);
        let ct = cipher
            .encrypt(
                aes_gcm::Nonce::from_slice(&nonce),
                Payload {
                    msg: plain,
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow::anyhow!("encrypted backup chunk encryption failed"))?;
        let ct_len = u32::try_from(ct.len()).context("encrypted backup record too large")?;
        let mut rec_hdr = Vec::with_capacity(5);
        rec_hdr.push(flags);
        rec_hdr.extend_from_slice(&ct_len.to_be_bytes());
        writer.write_all(&rec_hdr).await?;
        writer.write_all(&ct).await?;

        if is_last {
            break;
        }
        index = index
            .checked_add(1)
            .context("encrypted backup has too many chunks")?;
        std::mem::swap(&mut current, &mut next);
        cur_len = next_len;
    }
    writer.flush().await?;
    writer.shutdown().await?;
    Ok(())
}

/// Exports a fully encrypted backup archive (database and attachments protected).
async fn export_encrypted_backup(context: &Context, dir: &Path, passphrase: String) -> Result<()> {
    use aes_gcm::{Aes256Gcm, KeyInit as _};

    ensure!(
        !passphrase.is_empty(),
        "encrypted backup requires a non-empty passphrase"
    );

    key::ensure_secret_key_exists(context)
        .await
        .context("Cannot create private key or private key not available")?;
    create_folder(context, dir).await?;

    let now = time();
    let fingerprint = self_fingerprint(context).await?;
    let (temp_db_path, temp_path, dest_path) = get_next_backup_path(dir, fingerprint, now)?;
    let temp_db_path = TempPathGuard::new(temp_db_path);
    let temp_path = TempPathGuard::new(temp_path);

    export_database(context, &temp_db_path, passphrase.clone())
        .await
        .context("could not export database")?;

    let blobdir = BlobDirContents::new(context).await?;
    let mut file_size = temp_db_path.metadata()?.len();
    for blob in blobdir.iter() {
        file_size = file_size.saturating_add(blob.plaintext_len(context)?);
    }

    let salt: [u8; 16] = rand::random();
    let nonce_prefix: [u8; 8] = rand::random();
    let mut header_bytes = Vec::with_capacity(ENCRYPTED_BACKUP_HEADER_LEN);
    header_bytes.extend_from_slice(ENCRYPTED_BACKUP_MAGIC);
    header_bytes.extend_from_slice(&salt);
    header_bytes.extend_from_slice(&nonce_prefix);
    ensure!(
        header_bytes.len() == ENCRYPTED_BACKUP_HEADER_LEN,
        "encrypted backup header size mismatch"
    );

    let salt_for_kdf = salt.to_vec();
    let kdf_pass = passphrase.clone();
    let mut key =
        tokio::task::spawn_blocking(move || derive_encrypted_backup_key(&kdf_pass, &salt_for_kdf))
            .await
            .context("encrypted backup KDF task failed")??;
    let cipher = Aes256Gcm::new_from_slice(key.as_slice())
        .map_err(|_| anyhow::anyhow!("invalid encrypted backup key"))?;
    zeroize::Zeroize::zeroize(&mut key);

    info!(
        context,
        "Fully encrypted backup '{}' to '{}'.",
        context.get_dbfile().display(),
        dest_path.display(),
    );

    let (tx_pipe, rx_pipe) = tokio::io::duplex(262_144);
    let file = File::create(&temp_path).await?;
    let pump = tokio::spawn(encrypt_backup_stream_to_file(
        rx_pipe,
        file,
        cipher,
        header_bytes,
        nonce_prefix.to_vec(),
    ));

    let export_res =
        export_backup_stream(context, &temp_db_path, blobdir, tx_pipe, file_size).await;
    match export_res {
        Ok(()) => {
            let pump_res = pump
                .await
                .context("encrypted backup encryption task failed")?;
            pump_res?;
            fs::rename(temp_path, &dest_path).await?;
            context.emit_event(EventType::ImexFileWritten(dest_path));
            Ok(())
        }
        Err(err) => {
            let _ = pump.await;
            Err(err).context("Exporting encrypted backup to file failed")
        }
    }
}

enum EncryptedBackupStage {
    Header,
    Body,
    VerifyEof,
    Done,
}

struct EncryptedBackupStreamReader<R> {
    inner: R,
    cipher: aes_gcm::Aes256Gcm,
    header_bytes: Vec<u8>,
    nonce_prefix: Vec<u8>,
    next_index: u32,
    stage: EncryptedBackupStage,
    hdr: [u8; 5],
    hdr_pos: usize,
    cur_flags: u8,
    record: Vec<u8>,
    rec_pos: usize,
    plain: Vec<u8>,
    pos: usize,
    last_seen: bool,
}

impl<R: AsyncRead + Unpin> EncryptedBackupStreamReader<R> {
    async fn new(reader: R, passphrase: String) -> Result<Self> {
        use aes_gcm::KeyInit as _;
        use tokio::io::AsyncReadExt as _;

        let mut reader = reader;
        let mut header = vec![0u8; ENCRYPTED_BACKUP_HEADER_LEN];
        reader
            .read_exact(&mut header)
            .await
            .context("encrypted backup header is truncated")?;
        ensure!(
            header.starts_with(ENCRYPTED_BACKUP_MAGIC.as_slice()),
            "not an encrypted backup archive"
        );
        let salt = header
            .get(16..32)
            .map(|s| s.to_vec())
            .context("encrypted backup header salt missing")?;
        let nonce_prefix = header
            .get(32..40)
            .map(|s| s.to_vec())
            .context("encrypted backup header nonce missing")?;

        let mut key =
            tokio::task::spawn_blocking(move || derive_encrypted_backup_key(&passphrase, &salt))
                .await
                .context("encrypted backup KDF task failed")??;
        let cipher = aes_gcm::Aes256Gcm::new_from_slice(key.as_slice())
            .map_err(|_| anyhow::anyhow!("invalid encrypted backup key"))?;
        zeroize::Zeroize::zeroize(&mut key);

        let mut this = Self {
            inner: reader,
            cipher,
            header_bytes: header,
            nonce_prefix,
            next_index: 0,
            stage: EncryptedBackupStage::Header,
            hdr: [0u8; 5],
            hdr_pos: 0,
            cur_flags: 0,
            record: Vec::new(),
            rec_pos: 0,
            plain: Vec::new(),
            pos: 0,
            last_seen: false,
        };
        // Authenticate and decrypt the first chunk before any tar/DB import runs,
        // so a wrong passphrase fails without touching blobdir or current DB.
        let _has_first = std::future::poll_fn(|cx| this.poll_next_plain(cx))
            .await
            .context("cannot decrypt encrypted backup")?;
        Ok(this)
    }

    /// Loads the next non-empty plaintext chunk into `self.plain`; false at clean EOF.
    /// Call only when the previous chunk is fully consumed (`pos >= plain.len()`).
    fn poll_next_plain(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<bool>> {
        use aes_gcm::aead::{Aead as _, Payload};

        loop {
            match self.stage {
                EncryptedBackupStage::Done => {
                    return std::task::Poll::Ready(Ok(false));
                }
                EncryptedBackupStage::VerifyEof => {
                    let mut extra = [0u8; 1];
                    let mut rb = ReadBuf::new(&mut extra);
                    match Pin::new(&mut self.inner).poll_read(cx, &mut rb) {
                        std::task::Poll::Pending => return std::task::Poll::Pending,
                        std::task::Poll::Ready(Err(e)) => {
                            self.stage = EncryptedBackupStage::Done;
                            return std::task::Poll::Ready(Err(e));
                        }
                        std::task::Poll::Ready(Ok(())) => {
                            self.stage = EncryptedBackupStage::Done;
                            if rb.filled().is_empty() {
                                return std::task::Poll::Ready(Ok(false));
                            }
                            return std::task::Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "trailing data after encrypted backup end",
                            )));
                        }
                    }
                }
                EncryptedBackupStage::Header => {
                    while self.hdr_pos < self.hdr.len() {
                        let start = self.hdr_pos;
                        let dst = self.hdr.get_mut(start..).unwrap_or(&mut []);
                        let mut rb = ReadBuf::new(dst);
                        match Pin::new(&mut self.inner).poll_read(cx, &mut rb) {
                            std::task::Poll::Pending => return std::task::Poll::Pending,
                            std::task::Poll::Ready(Err(e)) => {
                                self.stage = EncryptedBackupStage::Done;
                                return std::task::Poll::Ready(Err(e));
                            }
                            std::task::Poll::Ready(Ok(())) => {
                                let n = rb.filled().len();
                                if n == 0 {
                                    self.stage = EncryptedBackupStage::Done;
                                    return std::task::Poll::Ready(Err(std::io::Error::new(
                                        std::io::ErrorKind::UnexpectedEof,
                                        "truncated encrypted backup record header",
                                    )));
                                }
                                self.hdr_pos = self.hdr_pos.saturating_add(n);
                            }
                        }
                    }
                    let flags = self.hdr.first().copied().unwrap_or(2);
                    let len_arr: [u8; 4] = self
                        .hdr
                        .get(1..5)
                        .and_then(|s| s.try_into().ok())
                        .unwrap_or([0; 4]);
                    let ct_len = usize::try_from(u32::from_be_bytes(len_arr)).unwrap_or(usize::MAX);
                    if flags > ENCRYPTED_BACKUP_FLAG_LAST
                        || !(ENCRYPTED_BACKUP_TAG_LEN..=ENCRYPTED_BACKUP_MAX_RECORD_CT)
                            .contains(&ct_len)
                        || (flags == 0 && ct_len != ENCRYPTED_BACKUP_MAX_RECORD_CT)
                    {
                        self.stage = EncryptedBackupStage::Done;
                        return std::task::Poll::Ready(Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidData,
                            "invalid encrypted backup record header",
                        )));
                    }
                    self.cur_flags = flags;
                    self.record.clear();
                    self.record.resize(ct_len, 0);
                    self.rec_pos = 0;
                    self.stage = EncryptedBackupStage::Body;
                }
                EncryptedBackupStage::Body => {
                    while self.rec_pos < self.record.len() {
                        let start = self.rec_pos;
                        let dst = self.record.get_mut(start..).unwrap_or(&mut []);
                        let mut rb = ReadBuf::new(dst);
                        match Pin::new(&mut self.inner).poll_read(cx, &mut rb) {
                            std::task::Poll::Pending => return std::task::Poll::Pending,
                            std::task::Poll::Ready(Err(e)) => {
                                self.stage = EncryptedBackupStage::Done;
                                return std::task::Poll::Ready(Err(e));
                            }
                            std::task::Poll::Ready(Ok(())) => {
                                let n = rb.filled().len();
                                if n == 0 {
                                    self.stage = EncryptedBackupStage::Done;
                                    return std::task::Poll::Ready(Err(std::io::Error::new(
                                        std::io::ErrorKind::UnexpectedEof,
                                        "truncated encrypted backup record body",
                                    )));
                                }
                                self.rec_pos = self.rec_pos.saturating_add(n);
                            }
                        }
                    }
                    let index = self.next_index;
                    let (nonce, aad) = encrypted_backup_chunk_inputs(
                        &self.header_bytes,
                        &self.nonce_prefix,
                        index,
                        self.cur_flags,
                    );
                    let next_index = match index.checked_add(1) {
                        Some(i) => i,
                        None => {
                            self.stage = EncryptedBackupStage::Done;
                            return std::task::Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "encrypted backup chunk index overflow",
                            )));
                        }
                    };
                    match self.cipher.decrypt(
                        aes_gcm::Nonce::from_slice(&nonce),
                        Payload {
                            msg: self.record.as_slice(),
                            aad: &aad,
                        },
                    ) {
                        Ok(pt) => {
                            self.next_index = next_index;
                            self.last_seen = self.cur_flags == ENCRYPTED_BACKUP_FLAG_LAST;
                            self.plain = pt;
                            self.pos = 0;
                            self.stage = if self.last_seen {
                                EncryptedBackupStage::VerifyEof
                            } else {
                                self.hdr_pos = 0;
                                EncryptedBackupStage::Header
                            };
                            if !self.plain.is_empty() {
                                return std::task::Poll::Ready(Ok(true));
                            }
                        }
                        Err(_) => {
                            self.stage = EncryptedBackupStage::Done;
                            return std::task::Poll::Ready(Err(std::io::Error::new(
                                std::io::ErrorKind::InvalidData,
                                "encrypted backup authentication failed (wrong passphrase or corrupted file)",
                            )));
                        }
                    }
                }
            }
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for EncryptedBackupStreamReader<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        out: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        while this.pos >= this.plain.len() {
            match this.poll_next_plain(cx) {
                std::task::Poll::Pending => return std::task::Poll::Pending,
                std::task::Poll::Ready(Err(e)) => return std::task::Poll::Ready(Err(e)),
                std::task::Poll::Ready(Ok(false)) => return std::task::Poll::Ready(Ok(())),
                std::task::Poll::Ready(Ok(true)) => {}
            }
        }
        if out.remaining() == 0 {
            return std::task::Poll::Ready(Ok(()));
        }
        let n = this
            .plain
            .len()
            .saturating_sub(this.pos)
            .min(out.remaining());
        let end = this.pos.saturating_add(n);
        if let Some(src) = this.plain.get(this.pos..end) {
            out.put_slice(src);
        }
        this.pos = end;
        std::task::Poll::Ready(Ok(()))
    }
}

enum EncryptedOrPlainReader<R> {
    Plain(R),
    Decrypted(Box<EncryptedBackupStreamReader<R>>),
}

impl<R: AsyncRead + Unpin> AsyncRead for EncryptedOrPlainReader<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Plain(r) => Pin::new(r).poll_read(cx, buf),
            Self::Decrypted(r) => Pin::new(r.as_mut()).poll_read(cx, buf),
        }
    }
}

/// Exports the database to *dest*, encrypted using *passphrase*.
///
/// The directory of *dest* must already exist, if *dest* itself exists it will be
/// overwritten.
///
/// This also verifies that IO is not running during the export.
async fn export_database(context: &Context, dest: &Path, passphrase: String) -> Result<()> {
    ensure!(
        !context.scheduler.is_running().await,
        "cannot export backup, IO is running"
    );

    // TODO: Maybe introduce camino crate for UTF-8 paths where we need them.
    let dest = dest
        .to_str()
        .with_context(|| format!("path {} is not valid unicode", dest.display()))?;

    context.set_config(Config::BccSelf, Some("1")).await?;
    context
        .sql
        .set_raw_config_int("backup_version", DCBACKUP_VERSION)
        .await?;
    sql::housekeeping(context).await.log_err(context).ok();
    context
        .sql
        .call_write(|conn| {
            conn.execute("VACUUM;", ())
                .map_err(|err| warn!(context, "Vacuum failed, exporting anyway {err}"))
                .ok();
            conn.execute("ATTACH DATABASE ? AS backup KEY ?", (dest, passphrase))
                .context("failed to attach backup database")?;
            // The export goes to a temporary file, which needs no journal and no syncs;
            // sqlcipher_export() would otherwise sync after each of its statements.
            conn.execute_batch("PRAGMA backup.journal_mode=OFF; PRAGMA backup.synchronous=OFF")
                .ok();
            let res = conn
                .query_row("SELECT sqlcipher_export('backup')", [], |_row| Ok(()))
                .context("failed to export to attached backup database");
            conn.execute(
                "UPDATE backup.config SET value='0' WHERE keyname='verified_one_on_one_chats';",
                [],
            )
            .ok(); // Deprecated 2025-07. If verified_one_on_one_chats was not set, this errors, which we ignore
            // Velta patch (#393): karma is local. The table holds salted
            // hashes of the route address; the salt makes those hashes
            // reversible for an IPv4. Neither leaves in a backup.
            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_karma", [])
                .context("failed to drop relay karma from backup")?;
            conn.execute("DROP TABLE IF EXISTS backup.velta_smtp_cooldown", [])
                .context("failed to drop relay cooldown from backup")?;
            conn.execute(
                "DELETE FROM backup.config                  WHERE keyname IN ('ui.velta.karma_salt', 'ui.velta.karma', 'ui.velta.karma_stick')",
                [],
            )
            .context("failed to drop relay karma config from backup")?;
            conn.execute("DETACH DATABASE backup", [])
                .context("failed to detach backup database")?;
            res?;
            Ok(())
        })
        .await
}

async fn check_backup_version(context: &Context) -> Result<()> {
    let version = (context.sql.get_raw_config_int("backup_version").await?).unwrap_or(2);
    ensure!(
        version <= DCBACKUP_VERSION,
        "This profile is from a newer version of Delta Chat. Please update Delta Chat and try again (profile version is v{version}, the latest supported is v{DCBACKUP_VERSION})"
    );
    Ok(())
}

/// Thousandths of `total`, capped at 999 so the final 1000 stays the caller's.
/// A zero total is an empty file or a lied size: dividing would panic the import.
#[expect(clippy::arithmetic_side_effects)]
fn imex_permille(done: u64, total: u64) -> u16 {
    if total == 0 {
        return 0;
    }
    std::cmp::min(1000u64.saturating_mul(done) / total, 999) as u16
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use tokio::task;

    use super::*;
    use crate::config::Config;
    use crate::test_utils::{TestContext, TestContextManager, alice_keypair};

    #[test]
    fn imex_permille_empty_file_does_not_divide() {
        assert_eq!(imex_permille(0, 0), 0);
        assert_eq!(imex_permille(1, 0), 0);
        assert_eq!(imex_permille(50, 100), 500);
        assert_eq!(imex_permille(100, 100), 999);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_export_public_key_to_asc_file() {
        let context = TestContext::new().await;
        let key = alice_keypair().to_public_key();
        let blobdir = Path::new("$BLOBDIR");
        let filename = export_key_to_asc_file(&context.ctx, blobdir, None, &key)
            .await
            .unwrap();
        assert!(filename.starts_with("public-key-default-"));
        assert!(filename.ends_with(".asc"));
        let blobdir = context.ctx.get_blobdir().to_str().unwrap();
        let filename = format!("{blobdir}/{filename}");
        let bytes = tokio::fs::read(&filename).await.unwrap();

        assert_eq!(bytes, key.to_asc().into_bytes());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_private_key_exported_to_asc_file() {
        let context = TestContext::new().await;
        let key = alice_keypair();
        let blobdir = Path::new("$BLOBDIR");
        let filename = export_key_to_asc_file(&context.ctx, blobdir, None, &key)
            .await
            .unwrap();
        let fingerprint = filename
            .strip_prefix("private-key-default-")
            .unwrap()
            .strip_suffix(".asc")
            .unwrap();
        assert_eq!(fingerprint, key.dc_fingerprint().hex());
        let blobdir = context.ctx.get_blobdir().to_str().unwrap();
        let filename = format!("{blobdir}/{filename}");
        let bytes = tokio::fs::read(&filename).await.unwrap();

        assert_eq!(bytes, key.to_asc().into_bytes());

        let alice = &TestContext::new().await;
        if let Err(err) = imex(alice, ImexMode::ImportSelfKeys, Path::new(&filename), None).await {
            panic!("got error on import: {err:#}");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_export_and_import_key_from_dir() {
        let export_dir = tempfile::tempdir().unwrap();

        let context = TestContext::new_alice().await;
        if let Err(err) = imex(
            &context.ctx,
            ImexMode::ExportSelfKeys,
            export_dir.path(),
            None,
        )
        .await
        {
            panic!("got error on export: {err:#}");
        }

        let context2 = TestContext::new().await;
        if let Err(err) = imex(
            &context2.ctx,
            ImexMode::ImportSelfKeys,
            export_dir.path(),
            None,
        )
        .await
        {
            panic!("got error on import: {err:#}");
        }
        context2.assert_warn("Failed to import secret key").await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_second_key() -> Result<()> {
        let alice = &TestContext::new_alice().await;
        let chat = alice.create_chat(alice).await;
        let sent = alice.send_text(chat.id, "Encrypted with old key").await;
        let export_dir = tempfile::tempdir()?;

        let alice = &TestContext::new().await;
        alice.configure_addr("alice@example.org").await;
        imex(alice, ImexMode::ExportSelfKeys, export_dir.path(), None).await?;

        let alice = &TestContext::new_alice().await;
        let old_key = key::load_self_secret_key(alice).await?;

        assert!(
            imex(alice, ImexMode::ImportSelfKeys, export_dir.path(), None)
                .await
                .is_err()
        );

        // Importing a second key is not allowed anymore,
        // even as a non-default key.
        assert_eq!(key::load_self_secret_key(alice).await?, old_key);

        let msg = alice.recv_msg(&sent).await;
        assert!(msg.get_showpadlock());
        assert_eq!(msg.chat_id, alice.get_self_chat().await.id);
        assert_eq!(msg.get_text(), "Encrypted with old key");

        alice
            .assert_warns_or_errors(&[
                "Failed to import key because we already have a key",
                "rPGP error: unexpected block type: PGP PUBLIC KEY BLOCK",
                "IMEX failed to complete",
                "No private keys found in",
            ])
            .await;

        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_export_and_import_backup() -> Result<()> {
        let backup_dir = tempfile::tempdir().unwrap();

        let context1 = TestContext::new_alice().await;
        assert!(context1.is_configured().await?);

        let context2 = TestContext::new().await;
        assert!(!context2.is_configured().await?);
        assert!(has_backup(&context2, backup_dir.path()).await.is_err());

        // export from context1
        assert!(
            imex(&context1, ImexMode::ExportBackup, backup_dir.path(), None)
                .await
                .is_ok()
        );
        let _event = context1
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::ImexProgress(1000)))
            .await;

        // import to context2
        let backup = has_backup(&context2, backup_dir.path()).await?;

        // Import of unencrypted backup with incorrect "foobar" backup passphrase fails.
        assert!(
            imex(
                &context2,
                ImexMode::ImportBackup,
                backup.as_ref(),
                Some("foobar".to_string())
            )
            .await
            .is_err()
        );
        context2.assert_error("file is not a database").await;
        context2.assert_warn("IMEX failed to complete").await;

        assert!(
            imex(&context2, ImexMode::ImportBackup, backup.as_ref(), None)
                .await
                .is_ok()
        );
        let _event = context2
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::ImexProgress(1000)))
            .await;

        assert!(context2.is_configured().await?);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_export_import_chatmail_backup() -> Result<()> {
        let backup_dir = tempfile::tempdir().unwrap();

        let context1 = &TestContext::new_alice().await;

        // `bcc_self` is enabled by default for test contexts. Unset it.
        context1.set_config(Config::BccSelf, None).await?;

        // Check that the settings are displayed correctly.
        assert_eq!(
            context1.get_config(Config::BccSelf).await?,
            Some("0".to_string())
        );

        assert_eq!(context1.get_config_bool(Config::IsMuted).await?, false);
        context1.set_config_bool(Config::IsMuted, true).await?;
        assert_eq!(context1.get_config_bool(Config::IsMuted).await?, true);

        imex(context1, ImexMode::ExportBackup, backup_dir.path(), None).await?;
        let _event = context1
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::ImexProgress(1000)))
            .await;

        let context2 = &TestContext::new().await;
        let backup = has_backup(context2, backup_dir.path()).await?;
        imex(context2, ImexMode::ImportBackup, backup.as_ref(), None).await?;
        let _event = context2
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::ImexProgress(1000)))
            .await;
        assert!(context2.is_configured().await?);
        for ctx in [context1, context2] {
            // BccSelf should be enabled automatically when exporting a backup
            assert_eq!(ctx.get_config_bool(Config::BccSelf).await?, true);
            assert_eq!(ctx.get_config_bool(Config::IsMuted).await?, true);
        }
        Ok(())
    }

    /// Tests that [`crate::qr::DCBACKUP_VERSION`] is checked correctly.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_backup_fails_because_of_dcbackup_version() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let context1 = tcm.alice().await;
        let context2 = tcm.unconfigured().await;

        assert!(context1.is_configured().await?);
        assert!(!context2.is_configured().await?);

        let backup_dir = tempfile::tempdir().unwrap();

        tcm.section("export from context1");
        assert!(
            imex(&context1, ImexMode::ExportBackup, backup_dir.path(), None)
                .await
                .is_ok()
        );
        let _event = context1
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::ImexProgress(1000)))
            .await;
        let backup = has_backup(&context2, backup_dir.path()).await?;
        let modified_backup = backup_dir.path().join("modified_backup.tar");

        tcm.section("Change backup_version to be higher than DCBACKUP_VERSION");
        {
            let unpack_dir = tempfile::tempdir().unwrap();
            let mut ar = Archive::new(File::open(&backup).await?);
            ar.unpack(&unpack_dir).await?;

            let sql = sql::Sql::new(unpack_dir.path().join(DBFILE_BACKUP_NAME));
            sql.open(&context2, "".to_string()).await?;
            assert_eq!(
                sql.get_raw_config_int("backup_version").await?.unwrap(),
                DCBACKUP_VERSION
            );
            sql.set_raw_config_int("backup_version", DCBACKUP_VERSION + 1)
                .await?;
            sql.close().await;

            let modified_backup_file = File::create(&modified_backup).await?;
            let mut builder = tokio_tar::Builder::new(modified_backup_file);
            builder.append_dir_all("", unpack_dir.path()).await?;
            builder.finish().await?;
        }

        tcm.section("import to context2");
        let err = imex(&context2, ImexMode::ImportBackup, &modified_backup, None)
            .await
            .unwrap_err();
        assert!(err.to_string().starts_with("This profile is from a newer version of Delta Chat. Please update Delta Chat and try again"));

        // Some UIs show the error from the event to the user.
        // Therefore, it must also be a user-facing string, rather than some technical info:
        context2.assert_error("This profile is from a newer version of Delta Chat. Please update Delta Chat and try again").await;

        context2.assert_warn("IMEX failed to complete").await;

        context2
            .evtracker
            .get_matching(|evt| matches!(evt, EventType::ImexProgress(0)))
            .await;

        assert!(!context2.is_configured().await?);

        Ok(())
    }

    /// This is a regression test for
    /// https://github.com/deltachat/deltachat-android/issues/2263
    /// where the config cache wasn't reset properly after a backup.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_backup_reset_config_cache() -> Result<()> {
        let backup_dir = tempfile::tempdir()?;
        let context1 = TestContext::new_alice().await;
        let context2 = TestContext::new().await;
        assert!(!context2.is_configured().await?);

        // export from context1
        imex(&context1, ImexMode::ExportBackup, backup_dir.path(), None).await?;

        // import to context2
        let backup = has_backup(&context2, backup_dir.path()).await?;
        let context2_cloned = context2.clone();
        let handle = task::spawn(async move {
            imex(
                &context2_cloned,
                ImexMode::ImportBackup,
                backup.as_ref(),
                None,
            )
            .await
            .unwrap();
        });

        while !handle.is_finished() {
            // The database is still unconfigured;
            // fill the config cache with the old value.
            context2.is_configured().await.ok();
            tokio::time::sleep(Duration::from_micros(1)).await;
        }

        // Assert that the config cache has the new value now.
        assert!(context2.is_configured().await?);

        Ok(())
    }

    fn bytes_contain(haystack: &[u8], needle: &[u8]) -> bool {
        !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
    }

    async fn decrypt_all_ok(path: &Path, pass: &str) -> bool {
        use tokio::io::AsyncReadExt as _;
        let f = tokio::fs::File::open(path).await.unwrap();
        match EncryptedBackupStreamReader::new(f, pass.to_string()).await {
            Ok(mut reader) => {
                let mut out = Vec::new();
                reader.read_to_end(&mut out).await.is_ok() && !out.is_empty()
            }
            Err(_) => false,
        }
    }

    async fn count_blob_files_with_bytes(ctx: &Context, needle: &[u8]) -> usize {
        let mut count = 0;
        let mut dir = tokio::fs::read_dir(ctx.get_blobdir()).await.unwrap();
        while let Some(entry) = dir.next_entry().await.unwrap() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            if let Ok(reader) = crate::blob::open_blob(ctx, &path)
                && let Ok(bytes) = reader.read_all()
                && bytes == needle
            {
                count += 1;
            }
        }
        count
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_fully_encrypted_backup_hides_attachments_and_restores() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_id = alice.create_chat_id(&bob).await;

        let secret_blob: Vec<u8> = (0..32_768).map(|_| rand::random::<u8>()).collect();
        let needle = &secret_blob[..256];
        let mut msg = crate::message::Message::new(crate::message::Viewtype::File);
        msg.set_text("attachment carrier".to_string());
        msg.set_file_from_bytes(&alice, "secret-payload.bin", &secret_blob)?;
        crate::chat::send_msg(&alice, chat_id, &mut msg).await?;
        for i in 0..40 {
            crate::chat::send_text_msg(&alice, chat_id, format!("filler message {i}")).await?;
        }

        // Baseline: interoperable TAR still writes attachment plaintext.
        let std_dir = tempfile::tempdir()?;
        imex(
            &alice,
            ImexMode::ExportBackup,
            std_dir.path(),
            Some("tar-pass".into()),
        )
        .await?;
        let std_backup = has_backup(&alice, std_dir.path()).await?;
        assert!(std_backup.ends_with(".tar"));
        let std_bytes = tokio::fs::read(&std_backup).await?;
        assert!(bytes_contain(&std_bytes, DBFILE_BACKUP_NAME.as_bytes()));
        assert!(
            bytes_contain(&std_bytes, needle),
            "standard TAR baseline keeps attachment plaintext"
        );

        // Standard TAR still imports through ImportBackup with its passphrase.
        let std_restore = tcm.unconfigured().await;
        imex(
            &std_restore,
            ImexMode::ImportBackup,
            Path::new(&std_backup),
            Some("tar-pass".into()),
        )
        .await?;
        assert!(std_restore.is_configured().await?);

        // Fully encrypted option: nothing plaintext of inner TAR/blobs leaks.
        let enc_dir = tempfile::tempdir()?;
        imex(
            &alice,
            ImexMode::ExportEncryptedBackup,
            enc_dir.path(),
            Some("full-archive-pass".into()),
        )
        .await?;
        let enc_backup = has_backup(&alice, enc_dir.path()).await?;
        let enc_bytes = tokio::fs::read(&enc_backup).await?;
        assert!(enc_bytes.starts_with(ENCRYPTED_BACKUP_MAGIC));
        assert!(enc_bytes.len() > ENCRYPTED_BACKUP_CHUNK_SIZE * 4);
        assert!(
            !bytes_contain(&enc_bytes, needle),
            "attachment plaintext leaked"
        );
        assert!(!bytes_contain(&enc_bytes, DBFILE_BACKUP_NAME.as_bytes()));
        assert!(!bytes_contain(&enc_bytes, BLOBS_BACKUP_NAME.as_bytes()));
        assert!(decrypt_all_ok(Path::new(&enc_backup), "full-archive-pass").await);

        // Wrong passphrase fails before inner import touches DB or blobdir.
        let wrong_target = tcm.unconfigured().await;
        assert!(
            imex_inner(
                &wrong_target,
                ImexMode::ImportBackup,
                Path::new(&enc_backup),
                Some("wrong-passphrase-000".to_string()),
            )
            .await
            .is_err()
        );
        assert!(wrong_target.sql.is_open().await);
        assert!(!wrong_target.is_configured().await?);

        // Auto-detected restore with correct passphrase on the same fresh account.
        imex(
            &wrong_target,
            ImexMode::ImportBackup,
            Path::new(&enc_backup),
            Some("full-archive-pass".into()),
        )
        .await?;
        assert!(wrong_target.is_configured().await?);
        assert_eq!(
            count_blob_files_with_bytes(&wrong_target, &secret_blob).await,
            1,
            "imported attachment plaintext must match original blob bytes"
        );

        // Outer container tamper cases all fail authentication/format checks.
        assert!(!decrypt_all_ok(Path::new(&enc_backup), "wrong-passphrase").await);
        let tamper_dir = tempfile::tempdir()?;

        // Truncations at several byte offsets.
        for cut in [
            10usize,
            ENCRYPTED_BACKUP_HEADER_LEN - 1,
            ENCRYPTED_BACKUP_HEADER_LEN + 3,
            ENCRYPTED_BACKUP_HEADER_LEN + 30,
            enc_bytes.len() - 20,
            enc_bytes.len() - 1,
        ] {
            let p = tamper_dir.path().join(format!("trunc-{cut}.tar"));
            tokio::fs::write(&p, &enc_bytes[..cut]).await?;
            assert!(
                !decrypt_all_ok(&p, "full-archive-pass").await,
                "cut {cut} passed"
            );
        }

        // Trailing bytes after LAST record rejected.
        let appended = tamper_dir.path().join("appended.tar");
        let mut app_bytes = enc_bytes.clone();
        app_bytes.extend_from_slice(b"trailing-junk");
        tokio::fs::write(&appended, &app_bytes).await?;
        assert!(!decrypt_all_ok(&appended, "full-archive-pass").await);

        // Bit flips in salt, nonce prefix, first chunk, and final tag all rejected.
        for pos in [
            20usize,
            35usize,
            60usize,
            enc_bytes.len() / 2,
            enc_bytes.len() - 1,
        ] {
            let mut flipped = enc_bytes.clone();
            flipped[pos] ^= 0x01;
            let p = tamper_dir.path().join(format!("flip-{pos}.tar"));
            tokio::fs::write(&p, &flipped).await?;
            assert!(
                !decrypt_all_ok(&p, "full-archive-pass").await,
                "flip {pos} passed"
            );
        }

        // Swapping first two records breaks AAD index binding.
        let r1_len = {
            let mut h = [0u8; 4];
            h.copy_from_slice(&enc_bytes[46..50]);
            5 + u32::from_be_bytes(h) as usize
        };
        let r2_start = ENCRYPTED_BACKUP_HEADER_LEN + r1_len;
        if r2_start < enc_bytes.len() - ENCRYPTED_BACKUP_HEADER_LEN {
            let mut h2 = [0u8; 4];
            h2.copy_from_slice(&enc_bytes[r2_start + 1..r2_start + 5]);
            let r2_len = 5 + u32::from_be_bytes(h2) as usize;
            let mut swapped = Vec::with_capacity(enc_bytes.len());
            swapped.extend_from_slice(&enc_bytes[..ENCRYPTED_BACKUP_HEADER_LEN]);
            swapped.extend_from_slice(&enc_bytes[r2_start..r2_start + r2_len]);
            swapped.extend_from_slice(&enc_bytes[ENCRYPTED_BACKUP_HEADER_LEN..r2_start]);
            swapped.extend_from_slice(&enc_bytes[r2_start + r2_len..]);
            let sp = tamper_dir.path().join("swapped.tar");
            tokio::fs::write(&sp, &swapped).await?;
            assert!(
                !decrypt_all_ok(&sp, "full-archive-pass").await,
                "swapped passed"
            );
        }

        // Non-canonical partial non-last chunk header rejected.
        let bad_len = tamper_dir.path().join("partial-nonlast.tar");
        let mut bad_bytes = vec![0u8; ENCRYPTED_BACKUP_HEADER_LEN + 5];
        bad_bytes[..ENCRYPTED_BACKUP_HEADER_LEN]
            .copy_from_slice(&enc_bytes[..ENCRYPTED_BACKUP_HEADER_LEN]);
        bad_bytes[ENCRYPTED_BACKUP_HEADER_LEN] = 0;
        bad_bytes[ENCRYPTED_BACKUP_HEADER_LEN + 1..ENCRYPTED_BACKUP_HEADER_LEN + 5]
            .copy_from_slice(&(100u32).to_be_bytes());
        tokio::fs::write(&bad_len, &bad_bytes).await?;
        assert!(!decrypt_all_ok(&bad_len, "full-archive-pass").await);

        // Empty passphrase is rejected for the fully encrypted option without leftover TAR.
        let empty_dir = tempfile::tempdir()?;
        assert!(
            imex_inner(
                &alice,
                ImexMode::ExportEncryptedBackup,
                empty_dir.path(),
                Some(String::new()),
            )
            .await
            .is_err()
        );
        assert!(
            imex_inner(
                &alice,
                ImexMode::ExportEncryptedBackup,
                empty_dir.path(),
                None,
            )
            .await
            .is_err()
        );
        assert!(has_backup(&alice, empty_dir.path()).await.is_err());
        Ok(())
    }

    /// Tests importing a backup from Delta Chat 1.30.3 for Android (core v1.86.0).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_import_ancient_backup() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let context = &tcm.unconfigured().await;

        let backup_path = Path::new("test-data/core-1.86.0-backup.tar");
        imex(context, ImexMode::ImportBackup, backup_path, None).await?;

        Ok(())
    }

    fn velta_test_db_key() -> String {
        format!("x'{}'", "ab".repeat(32))
    }

    #[allow(deprecated)]
    async fn new_velta_encrypted_unconfigured(dir: &Path) -> Result<Context> {
        let ctx = crate::context::ContextBuilder::new(dir.join("db.sqlite"))
            .build()
            .await?;
        assert!(ctx.open(velta_test_db_key()).await?);
        assert_eq!(ctx.sql.is_encrypted().await, Some(true));
        Ok(ctx)
    }

    fn assert_db_file_unreadable_without_key(dbfile: &Path) {
        let conn = rusqlite::Connection::open(dbfile).unwrap();
        assert!(
            conn.query_row("SELECT count(*) FROM sqlite_master", [], |_row| Ok(()))
                .is_err(),
            "database file must still be encrypted on disk"
        );
    }

    fn read_plaintext_blob(ctx: &Context, name: &str) -> Result<Vec<u8>> {
        let path = ctx.get_blobdir().join(name);
        crate::blob::BlobObject::from_path(ctx, &path)?.read_bytes(ctx)
    }

    async fn export_alice_with_avatar() -> Result<(tempfile::TempDir, PathBuf, String, Vec<u8>)> {
        let alice = TestContext::new_alice().await;
        alice
            .set_config(Config::Displayname, Some("Velta Restore Alice"))
            .await?;
        let src_dir = tempfile::tempdir()?;
        let avatar_src = src_dir.path().join("avatar.png");
        fs::write(&avatar_src, crate::test_utils::AVATAR_64x64_BYTES).await?;
        alice
            .set_config(Config::Selfavatar, Some(avatar_src.to_str().unwrap()))
            .await?;

        let backup_dir = tempfile::tempdir()?;
        imex(&alice, ImexMode::ExportBackup, backup_dir.path(), None).await?;
        let backup = PathBuf::from(has_backup(&alice, backup_dir.path()).await?);

        let mut entries = fs::read_dir(alice.get_blobdir()).await?;
        let mut found = None;
        while let Some(entry) = entries.next_entry().await? {
            if entry.file_type().await?.is_file() {
                found = Some(entry);
                break;
            }
        }
        let entry = found.expect("avatar blob in alice blobdir");
        let name = entry.file_name().to_string_lossy().into_owned();
        let bytes = fs::read(entry.path()).await?;
        Ok((backup_dir, backup, name, bytes))
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_failed_import_keeps_encryption_and_retry() -> Result<()> {
        let (_backup_dir, backup, blob_name, backup_blob) = export_alice_with_avatar().await?;
        let expected_name = Some("Velta Restore Alice".to_string());

        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;
        target
            .sql
            .set_raw_config("pre_import_marker", Some("before"))
            .await?;
        fs::write(
            target.get_blobdir().join(&blob_name),
            b"original target blob",
        )
        .await?;
        assert!(!target.is_configured().await?);

        let failed = imex(
            &target,
            ImexMode::ImportBackup,
            &backup,
            Some("wrong-backup-passphrase".to_string()),
        )
        .await;
        assert!(failed.is_err());
        assert!(target.sql.is_open().await);
        assert_eq!(target.sql.is_encrypted().await, Some(true));
        assert_eq!(
            target.sql.get_raw_config("pre_import_marker").await?,
            Some("before".to_string())
        );
        assert_eq!(
            read_plaintext_blob(&target, &blob_name)?,
            b"original target blob"
        );
        assert_db_file_unreadable_without_key(target.get_dbfile());

        // The original encrypted DB must still open with its original key.
        target.sql.close().await;
        target.sql.open(&target, velta_test_db_key()).await?;
        assert_eq!(
            target.sql.get_raw_config("pre_import_marker").await?,
            Some("before".to_string())
        );

        // Retry into the same profile: data restores AND storage stays encrypted.
        imex(&target, ImexMode::ImportBackup, &backup, None).await?;
        assert!(target.is_configured().await?);
        assert_eq!(
            target.get_config(Config::Displayname).await?,
            expected_name.clone()
        );
        assert_eq!(target.sql.is_encrypted().await, Some(true));
        assert_eq!(read_plaintext_blob(&target, &blob_name)?, backup_blob);
        assert_db_file_unreadable_without_key(target.get_dbfile());

        target.sql.close().await;
        target.sql.open(&target, velta_test_db_key()).await?;
        assert!(target.is_configured().await?);
        assert_eq!(target.get_config(Config::Displayname).await?, expected_name);
        assert_eq!(target.sql.is_encrypted().await, Some(true));
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_failed_import_keeps_original_db_and_blobs() -> Result<()> {
        let (backup_dir, backup, blob_name, _blob_bytes) = export_alice_with_avatar().await?;
        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;

        // Failure AFTER sql.import would run (backup_version too new).
        let unpack_dir = tempfile::tempdir()?;
        let mut ar = Archive::new(File::open(&backup).await?);
        ar.unpack(unpack_dir.path()).await?;
        let backup_sql = sql::Sql::new(unpack_dir.path().join(DBFILE_BACKUP_NAME));
        backup_sql.open(&target, "".to_string()).await?;
        backup_sql
            .set_raw_config_int("backup_version", DCBACKUP_VERSION + 1)
            .await?;
        backup_sql.close().await;

        let modified_backup = backup_dir.path().join("future-backup.tar");
        {
            let file = File::create(&modified_backup).await?;
            let mut builder = tokio_tar::Builder::new(file);
            builder.append_dir_all("", unpack_dir.path()).await?;
            builder.finish().await?;
        }
        target
            .sql
            .set_raw_config("pre_import_marker", Some("before"))
            .await?;
        fs::write(
            target.get_blobdir().join(&blob_name),
            b"original target blob",
        )
        .await?;

        let err = imex(&target, ImexMode::ImportBackup, &modified_backup, None)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("newer version of Delta Chat"));

        assert!(!target.is_configured().await?);
        assert_eq!(target.sql.is_encrypted().await, Some(true));
        assert_eq!(
            target.sql.get_raw_config("pre_import_marker").await?,
            Some("before".to_string())
        );
        assert_eq!(
            read_plaintext_blob(&target, &blob_name)?,
            b"original target blob"
        );
        assert_db_file_unreadable_without_key(target.get_dbfile());

        target.sql.close().await;
        target.sql.open(&target, velta_test_db_key()).await?;
        assert_eq!(
            target.sql.get_raw_config("pre_import_marker").await?,
            Some("before".to_string())
        );
        Ok(())
    }



    /// `AsyncRead` wrapper that yields at most 1-3 bytes per `poll_read`,
    /// like a network stream delivering short reads.
    struct ShortReadReader<R> {
        inner: R,
        calls: usize,
    }

    impl<R: AsyncRead + Unpin> AsyncRead for ShortReadReader<R> {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut std::task::Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            let limit = 1usize.saturating_add(self.calls % 3);
            self.calls = self.calls.saturating_add(1);
            let limit = limit.min(buf.remaining());
            if limit == 0 {
                return std::task::Poll::Ready(Ok(()));
            }
            let mut tmp = [0u8; 3];
            let mut small = ReadBuf::new(tmp.get_mut(..limit).unwrap_or(&mut []));
            match Pin::new(&mut self.inner).poll_read(cx, &mut small) {
                std::task::Poll::Ready(Ok(())) => {
                    buf.put_slice(small.filled());
                    std::task::Poll::Ready(Ok(()))
                }
                other => other,
            }
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_encrypted_backup_detected_with_short_reads() -> Result<()> {
        let mut tcm = TestContextManager::new();
        let alice = tcm.alice().await;
        let bob = tcm.bob().await;
        let chat_id = alice.create_chat_id(&bob).await;
        crate::chat::send_text_msg(&alice, chat_id, "short read marker".to_string()).await?;

        let enc_dir = tempfile::tempdir()?;
        imex(
            &alice,
            ImexMode::ExportEncryptedBackup,
            enc_dir.path(),
            Some("short-read-pass".into()),
        )
        .await?;
        let enc_backup = has_backup(&alice, enc_dir.path()).await?;
        let enc_size = tokio::fs::metadata(&enc_backup).await?.len();

        // Encrypted backup delivered 1-3 bytes per read is still detected and restored.
        let target = tcm.unconfigured().await;
        let file = File::open(&enc_backup).await?;
        import_backup_stream(
            &target,
            ShortReadReader {
                inner: file,
                calls: 0,
            },
            enc_size,
            "short-read-pass".to_string(),
        )
        .await?;
        assert!(target.is_configured().await?);
        let found: Option<i64> = target
            .sql
            .query_row_optional(
                "SELECT id FROM msgs WHERE txt = ?",
                ("short read marker",),
                |row| row.get(0),
            )
            .await?;
        assert!(found.is_some(), "restored message missing");

        // Standard plaintext TAR delivered 1-3 bytes per read still restores.
        let std_dir = tempfile::tempdir()?;
        imex(
            &alice,
            ImexMode::ExportBackup,
            std_dir.path(),
            Some("tar-pass".into()),
        )
        .await?;
        let std_backup = has_backup(&alice, std_dir.path()).await?;
        let std_size = tokio::fs::metadata(&std_backup).await?.len();
        let std_target = tcm.unconfigured().await;
        let file = File::open(&std_backup).await?;
        import_backup_stream(
            &std_target,
            ShortReadReader {
                inner: file,
                calls: 0,
            },
            std_size,
            "tar-pass".to_string(),
        )
        .await?;
        assert!(std_target.is_configured().await?);

        // Inputs shorter than the magic (including empty) are not misdetected
        // and fail cleanly instead of hanging or panicking.
        for tiny in [&b""[..], &b"VELTA"[..], &ENCRYPTED_BACKUP_MAGIC[..8]] {
            let tiny_target = tcm.unconfigured().await;
            let res = import_backup_stream(
                &tiny_target,
                ShortReadReader {
                    inner: tiny,
                    calls: 0,
                },
                tiny.len() as u64,
                "short-read-pass".to_string(),
            )
            .await;
            assert!(res.is_err());
            assert!(!tiny_target.is_configured().await?);
        }
        Ok(())
    }



    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_staging_dir_in_profile_parent_and_cleans_stale() -> Result<()> {
        let (_backup_dir, backup, blob_name, backup_blob) = export_alice_with_avatar().await?;
        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;

        let parent_dir = staging_parent_dir(&target)?;
        assert_eq!(parent_dir, target_dir.path());

        let stale_dir = parent_dir.join(format!("{STAGING_DIR_PREFIX}stale-crash"));
        fs::create_dir_all(&stale_dir).await?;
        fs::write(stale_dir.join("leftover.sqlite"), b"stale").await?;
        let keep_dir = parent_dir.join("keep-sibling-dir");
        fs::create_dir_all(&keep_dir).await?;

        imex(&target, ImexMode::ImportBackup, &backup, None).await?;

        assert!(target.is_configured().await?);
        assert_eq!(read_plaintext_blob(&target, &blob_name)?, backup_blob);
        assert_db_file_unreadable_without_key(target.get_dbfile());
        assert!(
            !fs::try_exists(&stale_dir).await?,
            "stale staging dir must be removed before restore"
        );
        assert!(
            fs::try_exists(&keep_dir).await?,
            "unrelated sibling dir must not be removed"
        );

        let mut entries = fs::read_dir(&parent_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let name = entry.file_name();
            assert!(
                !name.to_string_lossy().starts_with(STAGING_DIR_PREFIX),
                "no staging directory should remain after restore: {name:?}"
            );
        }
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_staging_db_encrypted_and_blobs_moved() -> Result<()> {
        let (_backup_dir, backup, blob_name, backup_blob) = export_alice_with_avatar().await?;
        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;

        let parent_dir = staging_parent_dir(&target)?;
        let staging_dir = tempfile::Builder::new()
            .prefix(STAGING_DIR_PREFIX)
            .tempdir_in(&parent_dir)?;
        assert_eq!(staging_dir.path().parent(), Some(target_dir.path()));

        let staging = ContextBuilder::new(staging_dir.path().join("staging.sqlite"))
            .build()
            .await?;
        let pass1 = StagingPassphrase::generate();
        let pass2 = StagingPassphrase::generate();
        assert_eq!(pass1.as_str().len(), 64);
        assert_ne!(pass1.as_str(), pass2.as_str());
        drop(pass2);

        staging
            .sql
            .open(&staging, pass1.as_str().to_string())
            .await?;
        let backup_file = File::open(&backup).await?;
        let file_size = backup_file.metadata().await?.len();
        let blobs =
            import_backup_stream_inner(&target, &staging, backup_file, file_size, String::new())
                .await?;
        staging.sql.close().await;
        let staging_blobdir = staging.get_blobdir().to_path_buf();
        let staging_db = staging.get_dbfile().to_path_buf();
        drop(staging);

        // Staged DB on disk must be SQLCipher-encrypted (not plaintext SQLite).
        assert_db_file_unreadable_without_key(&staging_db);
        let raw_db = fs::read(&staging_db).await?;
        assert!(
            !raw_db.starts_with(b"SQLite format 3\0"),
            "staging DB must not have plaintext SQLite header"
        );
        assert!(
            !raw_db
                .windows("Velta Restore Alice".len())
                .any(|w| w == b"Velta Restore Alice"),
            "staging DB must not contain plaintext backup contents on disk"
        );

        let staged_blob_path = staging_blobdir.join(&blob_name);
        assert!(fs::try_exists(&staged_blob_path).await?);

        commit_staged_backup(
            &target,
            &staging_blobdir,
            &staging_db,
            pass1.as_str(),
            &blobs,
        )
        .await?;

        // Same-filesystem rename moves the blob instead of leaving a duplicate copy.
        assert!(
            !fs::try_exists(&staged_blob_path).await?,
            "staged blob should have been moved via rename"
        );
        assert!(target.is_configured().await?);
        assert_eq!(
            target.get_config(Config::Displayname).await?,
            Some("Velta Restore Alice".to_string())
        );
        assert_eq!(read_plaintext_blob(&target, &blob_name)?, backup_blob);
        assert_db_file_unreadable_without_key(target.get_dbfile());
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_unpack_ignores_traversal_and_symlink_entries() -> Result<()> {
        let (_backup_dir, backup, _blob_name, _backup_blob) = export_alice_with_avatar().await?;
        let src_unpack = tempfile::tempdir()?;
        let mut ar = Archive::new(File::open(&backup).await?);
        ar.unpack(src_unpack.path()).await?;
        let db_bytes = fs::read(src_unpack.path().join(DBFILE_BACKUP_NAME)).await?;

        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;
        let staging_dir = tempfile::tempdir()?;
        let staging = ContextBuilder::new(staging_dir.path().join("staging.sqlite"))
            .build()
            .await?;
        let staging_pass = StagingPassphrase::generate();
        staging
            .sql
            .open(&staging, staging_pass.as_str().to_string())
            .await?;
        let unpack_dir = staging.get_blobdir().to_path_buf();
        // File OUTSIDE unpack_dir that a `../` raw header path would reach under the
        // old unpack_dir.join(raw_header_path) code:
        let outside_path = staging_dir.path().join("outside_sentinel.bin");
        let secret_bytes = b"ORIGINAL OUTSIDE SECRET BYTES";
        fs::write(&outside_path, secret_bytes).await?;

        let crafted_dir = tempfile::tempdir()?;
        let crafted_tar = crafted_dir.path().join("crafted.tar");
        {
            let file = File::create(&crafted_tar).await?;
            let mut builder = tokio_tar::Builder::new(file);

            // 1. Real backup DB at tar root.
            let mut h_db = tokio_tar::Header::new_gnu();
            h_db.set_mode(0o644);
            h_db.set_size(db_bytes.len() as u64);
            builder
                .append_data(&mut h_db, DBFILE_BACKUP_NAME, &db_bytes[..])
                .await?;

            // 2. Traversal regular-file entry `../outside_sentinel.bin` via raw header name bytes.
            let trav_name = b"../outside_sentinel.bin";
            let evil_body = b"ATTACKER PAYLOAD";
            let mut h_trav = tokio_tar::Header::new_gnu();
            {
                let b = h_trav.as_mut_bytes();
                b[..100].fill(0);
                b[..trav_name.len()].copy_from_slice(trav_name);
                b[156] = b'0'; // regular file
            }
            h_trav.set_mode(0o644);
            h_trav.set_size(evil_body.len() as u64);
            h_trav.set_cksum();
            builder.append(&h_trav, &evil_body[..]).await?;

            // 3. Symlink entry inside blobs_backup pointing outside.
            let sym_name = b"blobs_backup/evil_link.bin";
            let mut h_sym = tokio_tar::Header::new_gnu();
            {
                let b = h_sym.as_mut_bytes();
                b[..100].fill(0);
                b[..sym_name.len()].copy_from_slice(sym_name);
                b[156] = b'2'; // symlink
            }
            h_sym.set_link_name("outside_sentinel.bin")?;
            h_sym.set_mode(0o644);
            h_sym.set_size(0);
            h_sym.set_cksum();
            builder.append(&h_sym, &[][..]).await?;

            // 4. One legitimate blob that MUST still be imported.
            let mut h_good = tokio_tar::Header::new_gnu();
            h_good.set_mode(0o644);
            h_good.set_size(b"good blob".len() as u64);
            builder
                .append_data(
                    &mut h_good,
                    format!("{BLOBS_BACKUP_NAME}/good_keep.bin"),
                    &b"good blob"[..],
                )
                .await?;

            builder.finish().await?;
        }

        let file = File::open(&crafted_tar).await?;
        let size = file.metadata().await?.len();
        let blobs =
            import_backup_stream_inner(&target, &staging, file, size, String::new()).await?;

        assert_eq!(blobs, vec![PathBuf::from("good_keep.bin")]);
        assert_eq!(
            fs::read(unpack_dir.join("good_keep.bin")).await?,
            b"good blob".to_vec()
        );
        // Outside file untouched at original location, not moved or deleted.
        assert_eq!(fs::read(&outside_path).await?, secret_bytes.to_vec());
        // Symlink entry never created any filesystem node in staging blobdir.
        assert!(
            fs::symlink_metadata(unpack_dir.join("evil_link.bin"))
                .await
                .is_err()
        );
        assert!(
            fs::symlink_metadata(unpack_dir.join("outside_sentinel.bin"))
                .await
                .is_err()
        );

        staging.sql.close().await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_unpack_rejects_duplicate_blob_basenames() -> Result<()> {
        let (_backup_dir, backup, _blob_name, _backup_blob) = export_alice_with_avatar().await?;
        let src_unpack = tempfile::tempdir()?;
        let mut ar = Archive::new(File::open(&backup).await?);
        ar.unpack(src_unpack.path()).await?;
        let db_bytes = fs::read(src_unpack.path().join(DBFILE_BACKUP_NAME)).await?;

        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;
        target
            .sql
            .set_raw_config("pre_import_marker", Some("before"))
            .await?;
        fs::write(target.get_blobdir().join("shared.bin"), b"ORIGINAL SHARED").await?;

        let dup_dir = tempfile::tempdir()?;
        let dup_tar = dup_dir.path().join("dup.tar");
        {
            let file = File::create(&dup_tar).await?;
            let mut builder = tokio_tar::Builder::new(file);
            let mut h_db = tokio_tar::Header::new_gnu();
            h_db.set_mode(0o644);
            h_db.set_size(db_bytes.len() as u64);
            builder
                .append_data(&mut h_db, DBFILE_BACKUP_NAME, &db_bytes[..])
                .await?;
            for sub in ["dir_a", "dir_b"] {
                let mut h = tokio_tar::Header::new_gnu();
                h.set_mode(0o644);
                h.set_size(b"payload".len() as u64);
                builder
                    .append_data(
                        &mut h,
                        format!("{BLOBS_BACKUP_NAME}/{sub}/shared.bin"),
                        &b"payload"[..],
                    )
                    .await?;
            }
            builder.finish().await?;
        }

        let err = imex(&target, ImexMode::ImportBackup, &dup_tar, None)
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("Duplicate file name"),
            "expected duplicate rejection, got: {err:#}"
        );
        assert_eq!(
            read_plaintext_blob(&target, "shared.bin")?,
            b"ORIGINAL SHARED".to_vec()
        );
        assert_eq!(
            target.sql.get_raw_config("pre_import_marker").await?,
            Some("before".to_string())
        );
        assert!(!target.is_configured().await?);
        assert!(target.sql.is_open().await);

        let parent_dir = staging_parent_dir(&target)?;
        let mut entries = fs::read_dir(&parent_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            assert!(
                !entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(STAGING_DIR_PREFIX),
                "no staging/rollback directory may remain after failed restore: {entry:?}"
            );
        }
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_commit_rollback_restores_overwritten_blobs_on_db_failure() -> Result<()> {
        let target_dir = tempfile::tempdir()?;
        let target = new_velta_encrypted_unconfigured(target_dir.path()).await?;
        target
            .sql
            .set_raw_config("pre_import_marker", Some("before"))
            .await?;

        fs::write(target.get_blobdir().join("victim.bin"), b"OLD VICTIM").await?;
        fs::write(target.get_blobdir().join("second.bin"), b"OLD SECOND").await?;
        assert_eq!(
            read_plaintext_blob(&target, "victim.bin")?,
            b"OLD VICTIM".to_vec()
        );

        let staged_dir = tempfile::tempdir_in(target_dir.path())?;
        fs::write(staged_dir.path().join("victim.bin"), b"NEW VICTIM").await?;
        fs::write(staged_dir.path().join("second.bin"), b"NEW SECOND").await?;
        fs::write(staged_dir.path().join("added.bin"), b"NEW ADDED").await?;
        let staged_blobdir = staged_dir.path().to_path_buf();
        // Nonexistent parent dir -> ATTACH in sql.import fails BEFORE resetting live DB.
        let missing_staging_db = target_dir
            .path()
            .join("no-such-staging-subdir")
            .join("staging.sqlite");

        let err = commit_staged_backup(
            &target,
            &staged_blobdir,
            &missing_staging_db,
            "staging-pass",
            &[
                PathBuf::from("victim.bin"),
                PathBuf::from("second.bin"),
                PathBuf::from("added.bin"),
            ],
        )
        .await
        .unwrap_err();
        assert!(
            format!("{err:#}").contains("cannot import staged database"),
            "unexpected error: {err:#}"
        );

        assert_eq!(
            read_plaintext_blob(&target, "victim.bin")?,
            b"OLD VICTIM".to_vec()
        );
        assert_eq!(
            read_plaintext_blob(&target, "second.bin")?,
            b"OLD SECOND".to_vec()
        );
        assert!(!fs::try_exists(target.get_blobdir().join("added.bin")).await?);
        assert!(target.sql.is_open().await);
        assert_eq!(
            target.sql.get_raw_config("pre_import_marker").await?,
            Some("before".to_string())
        );

        drop(staged_dir);
        let parent_dir = staging_parent_dir(&target)?;
        let mut entries = fs::read_dir(&parent_dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            assert!(
                !entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(STAGING_DIR_PREFIX),
                "rollback directory must be cleaned up: {entry:?}"
            );
        }
        Ok(())
    }
}

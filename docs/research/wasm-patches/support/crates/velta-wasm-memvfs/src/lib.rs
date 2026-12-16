//! Safe access to sqlite-wasm-rs 0.6's in-memory SQLite VFS.
//!
//! sqlite-wasm-rs 0.5 exposed a safe MemVfsUtil::new(). In 0.6 the handle
//! comes from the unsafe MemVfsUtil::get(), which only works once the VFS
//! is installed (sqlite3_os_init, run by sqlite3_initialize). Core forbids
//! unsafe code, so the unsafe calls live here and the wasm series (#331)
//! and the velta-wasm wrapper use these safe functions.

#[cfg(target_arch = "wasm32")]
mod imp {
    use sqlite_wasm_rs::vfs::{
        memvfs::MemVfsUtil, transfer::DbTransfer as _, VfsFilesManager as _,
    };

    fn handle() -> Result<MemVfsUtil, String> {
        // SAFETY: the wasm worker is single-threaded, which is the threading
        // contract of MemVfsUtil::get(); nothing else touches the SQLite VFS
        // registry concurrently. sqlite3_initialize is idempotent and installs
        // the memory VFS through sqlite3_os_init.
        unsafe {
            if sqlite_wasm_rs::sqlite3_initialize() != sqlite_wasm_rs::SQLITE_OK {
                return Err("sqlite3_initialize failed".to_string());
            }
            MemVfsUtil::get().map_err(|e| format!("sqlite memory vfs unavailable: {e}"))
        }
    }

    pub fn names() -> Result<Vec<String>, String> {
        handle()?.names().map_err(|e| e.to_string())
    }

    pub fn export_db(name: &str) -> Result<Vec<u8>, String> {
        handle()?.export_db(name).map_err(|e| e.to_string())
    }

    pub fn remove(name: &str) -> Result<bool, String> {
        handle()?.remove(name).map_err(|e| e.to_string())
    }

    /// Import after validating the SQLite header.
    pub fn import_db(name: &str, data: &[u8]) -> Result<(), String> {
        handle()?.import_db(name, data).map_err(|e| e.to_string())
    }

    /// Import without header checks (encrypted images).
    pub fn import_db_unchecked(name: &str, data: &[u8]) -> Result<(), String> {
        handle()?
            .import_db_unchecked(name, data)
            .map_err(|e| e.to_string())
    }
}

#[cfg(not(target_arch = "wasm32"))]
mod imp {
    const NOT_WASM: &str = "the sqlite memory VFS exists only on wasm32";

    pub fn names() -> Result<Vec<String>, String> {
        Err(NOT_WASM.to_string())
    }
    pub fn export_db(_name: &str) -> Result<Vec<u8>, String> {
        Err(NOT_WASM.to_string())
    }
    pub fn remove(_name: &str) -> Result<bool, String> {
        Err(NOT_WASM.to_string())
    }
    pub fn import_db(_name: &str, _data: &[u8]) -> Result<(), String> {
        Err(NOT_WASM.to_string())
    }
    pub fn import_db_unchecked(_name: &str, _data: &[u8]) -> Result<(), String> {
        Err(NOT_WASM.to_string())
    }
}

pub use imp::{export_db, import_db, import_db_unchecked, names, remove};

//! #424: desktop sidecar built from the SAME shim crate as the KMP cdylib.
//!
//! A small, deliberate re-implementation of what `deltachat-rpc-server` does:
//! one yerpc JSON-lines session over stdio — a line on stdin is `sendLine`,
//! an `emit_line` from the session is a line on stdout, framing
//! byte-compatible. Everything Velta adds in the shim (keyed-DB migration
//! `db_key`, the p2p loop, attachment crypto) rides along automatically,
//! which is the point of the unification: "the shim supports X" is a single
//! fact again.
//!
//! Desktop keeps a sidecar PROCESS (crash isolation preserved); Android
//! keeps the in-process cdylib. JSON-RPC stays the only core contract.
//!
//! Env, mirroring the JNI `startCore` arguments:
//! - `VELTA_ACCOUNTS_DIR` — accounts root (required)
//! - `VELTA_DB_KEY` — 64-hex DEK fallback read once at startup, then scrubbed
//!   from the environment into the in-memory key slot; empty/absent = keyless
//! - `--db-key-stdin` — read the DEK from the first stdin line instead of
//!   `VELTA_DB_KEY` (#916, used by the Tauri desktop shell)

use std::io::{BufRead, Read};

const DB_KEY_STDIN_FLAG: &str = "--db-key-stdin";
/// Longest accepted handshake line: `x'<64 hex>'` plus slack.
const MAX_KEY_LINE: usize = 256;

/// Reads exactly one line (up to `\n`) byte by byte, so no JSON-RPC byte
/// that follows it is buffered away from the stdin loop below. Returns the
/// trimmed line (empty = keyless). EOF before a newline is an error: the
/// shell died before handing the key over, and starting keyless could
/// misread an encrypted profile.
fn read_key_line(r: &mut impl Read) -> std::io::Result<String> {
    let mut buf: Vec<u8> = Vec::with_capacity(MAX_KEY_LINE);
    let mut byte = [0u8; 1];
    loop {
        if r.read(&mut byte)? == 0 {
            buf.fill(0);
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "stdin closed before the db key line",
            ));
        }
        if byte[0] == b'\n' {
            break;
        }
        if buf.len() >= MAX_KEY_LINE {
            buf.fill(0);
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "db key line too long",
            ));
        }
        buf.push(byte[0]);
    }
    let line = String::from_utf8_lossy(&buf).trim().to_string();
    buf.fill(0);
    Ok(line)
}

fn main() {
    // release-version-pins.test.mjs runs this before anything else: print the
    // vendored core's version (the binary's identity) and exit.
    if std::env::args().any(|a| a == "--version") {
        println!("velta-rpc-server {}", deltachat::constants::DC_VERSION_STR.trim());
        return;
    }
    let accounts_dir = match std::env::var("VELTA_ACCOUNTS_DIR") {
        Ok(dir) if !dir.is_empty() => dir,
        _ => {
            eprintln!("velta-rpc-server: VELTA_ACCOUNTS_DIR is required");
            std::process::exit(2);
        }
    };
    // #916: the Tauri desktop shell passes `--db-key-stdin` and writes the
    // DEK as the first stdin line, so the key never sits in this process's
    // environment block (`/proc/<pid>/environ`, PEB env inspectors) or on
    // the command line. Without the flag (benches, tests, legacy callers)
    // `VELTA_DB_KEY` is read once here, then scrubbed and kept only in the
    // in-memory key slot (core patch #20 reads `velta_attachment::sql_key`).
    let db_key = if std::env::args().any(|a| a == DB_KEY_STDIN_FLAG) {
        match read_key_line(&mut std::io::stdin().lock()) {
            Ok(k) => k,
            Err(e) => {
                eprintln!("velta-rpc-server: could not read the db key from stdin: {e}");
                std::process::exit(2);
            }
        }
    } else {
        std::env::var("VELTA_DB_KEY").unwrap_or_default()
    };
    // Whatever delivered the key, do not leave a copy in the environment.
    #[allow(unused_unsafe, deprecated)]
    unsafe {
        std::env::remove_var("VELTA_DB_KEY");
    }

    // Same start path the JNI entry uses: db-key prepare + worker + session.
    if velta_rpc_shim::start_core(accounts_dir, db_key) != 1 {
        eprintln!("velta-rpc-server: core failed to start");
        std::process::exit(1);
    }

    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if line.is_empty() {
            continue;
        }
        // -1 = no live session (worker died): stop pumping, the shell
        // notices via the sidecar-status surface and respawns us.
        if velta_rpc_shim::send_line(line) != 0 {
            break;
        }
    }
    velta_rpc_shim::stop_core_wait();
}

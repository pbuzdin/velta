// webxdc_archive.rs — #1012: webxdc app files read straight from the
// account's .xdc blob in the shell, instead of get_webxdc_blob (whole files
// as base64 JSON-RPC). Only STORE and DEFLATE entries are read; anything this
// reader does not handle (encrypted entries, other methods, a corrupt
// directory) reports Unsupported and the protocol handler falls back to
// get_webxdc_blob.

use std::io::Read;

/// Largest entry this reader inflates (zip-bomb guard). Matches core's
/// 32 MiB `get_webxdc_blob` entry cap (#1186) so shell local reads cannot
/// bypass the core cap with 32–128 MiB entries.
pub const MAX_ENTRY_BYTES: u64 = 32 * 1024 * 1024;

/// Largest whole `.xdc` archive cached in memory (per-entry cap stays 32 MiB).
pub const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;

const EOCD_SIG: u32 = 0x0605_4b50;
const EOCD64_SIG: u32 = 0x0606_4b50;
const LOC64_SIG: u32 = 0x0706_4b50;
const CENTRAL_SIG: u32 = 0x0201_4b50;
const LOCAL_SIG: u32 = 0x0403_4b50;
const MAX_ENTRIES: u64 = 200_000;

/// Outcome of a local archive lookup.
#[derive(Debug, PartialEq, Eq)]
pub enum Entry {
    Found(Vec<u8>),
    /// The archive has no entry with that exact name.
    Missing,
    /// The archive uses a feature this reader does not implement, or is corrupt.
    Unsupported,
}

fn le16(b: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([b[at], b[at + 1]])
}
fn le32(b: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]])
}
fn le64(b: &[u8], at: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[at..at + 8]);
    u64::from_le_bytes(a)
}

/// Reads the entry named exactly `name` (raw bytes, like the core's
/// find_zip_entry) from the zip archive `zip`.
pub fn read_zip_entry(zip: &[u8], name: &str) -> Entry {
    read_zip_entry_inner(zip, name.as_bytes()).unwrap_or(Entry::Unsupported)
}

fn read_zip_entry_inner(zip: &[u8], name: &[u8]) -> Option<Entry> {
    let len = zip.len();
    if len < 22 {
        return None;
    }
    let tail_len = len.min(22 + 0xFFFF);
    let tail = &zip[len - tail_len..];
    let at = (0..=tail.len() - 22).rev().find(|&i| {
        le32(tail, i) == EOCD_SIG && i + 22 + le16(tail, i + 20) as usize == tail.len()
    })?;
    let mut count = le16(tail, at + 10) as u64;
    let mut cd_len = le32(tail, at + 12) as u64;
    let mut cd_off = le32(tail, at + 16) as u64;
    if at >= 20 && le32(tail, at - 20) == LOC64_SIG {
        let e64 = le64(tail, at - 20 + 8) as usize;
        if e64.checked_add(56)? > len || le32(zip, e64) != EOCD64_SIG {
            return None;
        }
        count = le64(zip, e64 + 32);
        cd_len = le64(zip, e64 + 40);
        cd_off = le64(zip, e64 + 48);
    }
    if count > MAX_ENTRIES {
        return None;
    }
    let cd_end = cd_off.checked_add(cd_len)?;
    if cd_end > len as u64 {
        return None;
    }
    let cd = &zip[cd_off as usize..cd_end as usize];
    let mut p = 0usize;
    for _ in 0..count {
        if p + 46 > cd.len() || le32(cd, p) != CENTRAL_SIG {
            return None;
        }
        let flags = le16(cd, p + 8);
        let method = le16(cd, p + 10);
        let crc = le32(cd, p + 16);
        let mut csize = le32(cd, p + 20) as u64;
        let mut size = le32(cd, p + 24) as u64;
        let nlen = le16(cd, p + 28) as usize;
        let xlen = le16(cd, p + 30) as usize;
        let clen = le16(cd, p + 32) as usize;
        let mut offset = le32(cd, p + 42) as u64;
        let end = p + 46 + nlen + xlen + clen;
        if end > cd.len() {
            return None;
        }
        let entry_name = &cd[p + 46..p + 46 + nlen];
        if entry_name == name {
            // Zip64 extra: only the fields whose 32-bit slot is saturated, in order.
            let mut x = p + 46 + nlen;
            let xend = x + xlen;
            while x + 4 <= xend {
                let (id, l) = (le16(cd, x), le16(cd, x + 2) as usize);
                if x + 4 + l > xend {
                    break;
                }
                if id == 1 {
                    let mut q = x + 4;
                    for f in [&mut size, &mut csize, &mut offset] {
                        if *f == u32::MAX as u64 && q + 8 <= x + 4 + l {
                            *f = le64(cd, q);
                            q += 8;
                        }
                    }
                }
                x += 4 + l;
            }
            if flags & 1 != 0 || (method != 0 && method != 8) {
                return Some(Entry::Unsupported);
            }
            if size > MAX_ENTRY_BYTES || csize > MAX_ENTRY_BYTES {
                return Some(Entry::Unsupported);
            }
            let lh = usize::try_from(offset).ok()?;
            if lh.checked_add(30)? > len || le32(zip, lh) != LOCAL_SIG {
                return None;
            }
            let data = lh + 30 + le16(zip, lh + 26) as usize + le16(zip, lh + 28) as usize;
            let data_end = data.checked_add(usize::try_from(csize).ok()?)?;
            if data_end > len {
                return None;
            }
            let raw = &zip[data..data_end];
            let out = if method == 0 {
                raw.to_vec()
            } else {
                // Never preallocate from the untrusted header `size`: a tiny
                // corrupt deflate entry with size=32 MiB would force a large
                // allocation. Grow from empty bounded by .take(MAX + 1).
                let mut out = Vec::new();
                flate2::read::DeflateDecoder::new(raw)
                    .take(MAX_ENTRY_BYTES + 1)
                    .read_to_end(&mut out)
                    .ok()?;
                out
            };
            if out.len() as u64 != size || crc32fast::hash(&out) != crc {
                return None;
            }
            return Some(Entry::Found(out));
        }
        p = end;
    }
    Some(Entry::Missing)
}

#[cfg(test)]
pub mod testzip {
    use std::io::Write;

    /// Builds a zip in memory: (name, data, deflate?).
    pub fn build(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data, deflate) in entries {
            let crc = crc32fast::hash(data);
            let comp = if *deflate {
                let mut e =
                    flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
                e.write_all(data).unwrap();
                e.finish().unwrap()
            } else {
                data.to_vec()
            };
            let method: u16 = if *deflate { 8 } else { 0 };
            let off = out.len() as u32;
            out.extend_from_slice(&LOCAL_SIG_B);
            out.extend_from_slice(&[20, 0, 0, 0]);
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&[0; 4]);
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&comp);
            central.extend_from_slice(&CENTRAL_SIG_B);
            central.extend_from_slice(&[20, 0, 20, 0, 0, 0]);
            central.extend_from_slice(&method.to_le_bytes());
            central.extend_from_slice(&[0; 4]);
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name.len() as u16).to_le_bytes());
            central.extend_from_slice(&[0; 6]);
            central.extend_from_slice(&[0; 6]);
            central.extend_from_slice(&off.to_le_bytes());
            central.extend_from_slice(name.as_bytes());
        }
        let cd_off = out.len() as u32;
        let n = entries.len() as u16;
        out.extend_from_slice(&central);
        out.extend_from_slice(&EOCD_SIG_B);
        out.extend_from_slice(&[0; 4]);
        out.extend_from_slice(&n.to_le_bytes());
        out.extend_from_slice(&n.to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&cd_off.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }
    const LOCAL_SIG_B: [u8; 4] = 0x0403_4b50u32.to_le_bytes();
    const CENTRAL_SIG_B: [u8; 4] = 0x0201_4b50u32.to_le_bytes();
    const EOCD_SIG_B: [u8; 4] = 0x0605_4b50u32.to_le_bytes();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_stored_and_deflated_entries_by_exact_name() {
        let big = vec![b'x'; 100_000];
        let zip = testzip::build(&[
            ("index.html", b"<html>hi</html>", false),
            ("assets/app.js", &big, true),
            ("../escape.txt", b"nope", false),
        ]);
        assert_eq!(
            read_zip_entry(&zip, "index.html"),
            Entry::Found(b"<html>hi</html>".to_vec())
        );
        assert_eq!(read_zip_entry(&zip, "assets/app.js"), Entry::Found(big));
        // An entry literally named with ".." is only returned for that exact
        // request; nothing is ever written to disk, so there is no zip-slip.
        assert_eq!(
            read_zip_entry(&zip, "../escape.txt"),
            Entry::Found(b"nope".to_vec())
        );
        assert_eq!(read_zip_entry(&zip, "missing.css"), Entry::Missing);
        // Exact match only, like the core: no ./ or .. aliasing.
        assert_eq!(read_zip_entry(&zip, "./index.html"), Entry::Missing);
        assert_eq!(read_zip_entry(&zip, "assets/../index.html"), Entry::Missing);
    }

    #[test]
    fn corrupt_or_tampered_archives_are_unsupported() {
        assert_eq!(
            read_zip_entry(b"not a zip", "index.html"),
            Entry::Unsupported
        );
        let mut zip = testzip::build(&[("a.txt", b"hello hello hello", true)]);
        // Flip a byte in the compressed data: inflate or CRC fails.
        zip[35] ^= 0xff;
        assert_eq!(read_zip_entry(&zip, "a.txt"), Entry::Unsupported);
        let zip = testzip::build(&[("a.txt", b"hello", false)]);
        assert_eq!(
            read_zip_entry(&zip[..zip.len() - 5], "a.txt"),
            Entry::Unsupported
        );
    }

    #[test]
    fn entry_cap_is_32_mib_and_size_header_never_preallocates() {
        assert_eq!(MAX_ENTRY_BYTES, 32 * 1024 * 1024);

        // Header claims >32 MiB on tiny deflate body -> Unsupported before any read.
        let mut zip = testzip::build(&[("bomb.js", b"tiny", true)]);
        let cd = zip
            .windows(4)
            .rposition(|w| w == CENTRAL_SIG.to_le_bytes())
            .unwrap();
        zip[cd + 24..cd + 28].copy_from_slice(&(MAX_ENTRY_BYTES as u32 + 1).to_le_bytes());
        assert_eq!(read_zip_entry(&zip, "bomb.js"), Entry::Unsupported);

        // Header claims exactly 32 MiB but deflate body is corrupt/truncated:
        // bounded streaming inflate fails without a 32 MiB upfront allocation.
        let mut zip2 = testzip::build(&[("bomb2.js", b"tiny", true)]);
        let cd2 = zip2
            .windows(4)
            .rposition(|w| w == CENTRAL_SIG.to_le_bytes())
            .unwrap();
        zip2[cd2 + 24..cd2 + 28].copy_from_slice(&(MAX_ENTRY_BYTES as u32).to_le_bytes());
        assert_eq!(read_zip_entry(&zip2, "bomb2.js"), Entry::Unsupported);

        // A valid entry at the cap boundary works normally (small sample).
        let ok_zip = testzip::build(&[("ok.js", b"console.log(1)", true)]);
        assert_eq!(
            read_zip_entry(&ok_zip, "ok.js"),
            Entry::Found(b"console.log(1)".to_vec())
        );
    }

    #[test]
    fn encrypted_entries_are_left_to_the_core() {
        let mut zip = testzip::build(&[("a.txt", b"secret", false)]);
        let cd = zip
            .windows(4)
            .rposition(|w| w == 0x0201_4b50u32.to_le_bytes())
            .unwrap();
        zip[cd + 8] |= 1;
        assert_eq!(read_zip_entry(&zip, "a.txt"), Entry::Unsupported);
    }
}

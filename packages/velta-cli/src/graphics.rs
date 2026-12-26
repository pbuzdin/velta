//! Optional terminal graphics (--features graphics): bounded, pure-Rust,
//! in-memory image decoding plus ratatui-image rendering.

use std::io::Cursor;

use anyhow::{bail, Context, Result};
use deltachat::attachment::AttachmentReader;
use image::{DynamicImage, ImageReader};
use ratatui::layout::Rect;
use ratatui::Frame;
use ratatui_image::picker::Picker;
use ratatui_image::protocol::StatefulProtocol;
use ratatui_image::{Resize, StatefulImage};

/// Largest attachment file we will read for a preview.
pub const MAX_FILE_BYTES: u64 = 16 * 1024 * 1024;
/// Largest width or height we will decode.
pub const MAX_DIMENSION: u32 = 4096;
/// Decoder allocation cap.
pub const MAX_ALLOC_BYTES: u64 = 128 * 1024 * 1024;

fn too_big_file() -> anyhow::Error {
    anyhow::anyhow!(
        "image is larger than {} MiB",
        MAX_FILE_BYTES / (1024 * 1024)
    )
}

/// Read and decode an image fully in memory (never writes temp files).
/// `blob` comes from the core's `open_blob`, which decrypts the attachments
/// of an encrypted profile; the file on disk is ciphertext there.
pub fn decode_bounded(blob: AttachmentReader) -> Result<DynamicImage> {
    if blob.len() > MAX_FILE_BYTES {
        return Err(too_big_file());
    }
    let bytes = blob.read_all().context("reading the attachment")?;
    decode_bounded_bytes(&bytes)
}

fn reader(bytes: &[u8]) -> Result<ImageReader<Cursor<&[u8]>>> {
    let r = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .context("reading the image header")?;
    if r.format().is_none() {
        bail!("unsupported image format");
    }
    Ok(r)
}

pub fn decode_bounded_bytes(bytes: &[u8]) -> Result<DynamicImage> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(too_big_file());
    }
    // Header-only dimension check before any pixel buffer is allocated.
    let (w, h) = reader(bytes)?
        .into_dimensions()
        .context("reading image dimensions")?;
    if w == 0 || h == 0 || w > MAX_DIMENSION || h > MAX_DIMENSION {
        bail!("image dimensions {w}x{h} exceed {MAX_DIMENSION}x{MAX_DIMENSION}");
    }
    let mut r = reader(bytes)?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_DIMENSION);
    limits.max_image_height = Some(MAX_DIMENSION);
    limits.max_alloc = Some(MAX_ALLOC_BYTES);
    r.limits(limits);
    r.decode().context("decoding the image")
}

pub struct Graphics {
    picker: Picker,
}

impl Graphics {
    /// Query the terminal for its graphics protocol. Call before the TUI
    /// starts reading input.
    pub fn detect() -> Self {
        let picker = Picker::from_query_stdio().unwrap_or_else(|_| Picker::halfblocks());
        keep_kitty_placeholder_colors(picker.protocol_type());
        Self { picker }
    }

    pub fn protocol_name(&self) -> String {
        format!("{:?}", self.picker.protocol_type()).to_lowercase()
    }

    pub fn prepare(&self, img: DynamicImage) -> StatefulProtocol {
        self.picker.new_resize_protocol(img)
    }
}

/// Kitty draws images with Unicode placeholders (U=1), which carry the image
/// id in each cell's foreground colour. crossterm drops foreground colours when
/// NO_COLOR is set, so those previews come out blank (#981). Here the colour
/// is protocol data, not decoration, so keep emitting it for Kitty.
fn keep_kitty_placeholder_colors(protocol: ratatui_image::picker::ProtocolType) {
    if protocol == ratatui_image::picker::ProtocolType::Kitty {
        crossterm::style::force_color_output(true);
    }
}

pub fn render(frame: &mut Frame, area: Rect, proto: &mut StatefulProtocol) {
    frame.render_stateful_widget(
        StatefulImage::default().resize(Resize::Fit(None)),
        area,
        proto,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::CrosstermBackend;
    use ratatui::Terminal;
    use ratatui_image::picker::ProtocolType;

    use image::{ImageBuffer, Rgb};

    fn png(w: u32, h: u32) -> Vec<u8> {
        let img: ImageBuffer<Rgb<u8>, Vec<u8>> = ImageBuffer::from_pixel(w, h, Rgb([200, 30, 30]));
        let mut out = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(img)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn decodes_small_png() {
        let img = decode_bounded_bytes(&png(8, 4)).unwrap();
        assert_eq!((img.width(), img.height()), (8, 4));
    }

    #[test]
    fn rejects_oversized_dimensions() {
        let err = decode_bounded_bytes(&png(MAX_DIMENSION + 1, 1)).unwrap_err();
        assert!(format!("{err:#}").contains("exceed"), "{err:#}");
    }

    #[test]
    fn rejects_oversized_files() {
        let big = vec![0u8; (MAX_FILE_BYTES + 1) as usize];
        assert!(decode_bounded_bytes(&big).is_err());
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("big.png");
        let f = std::fs::File::create(&p).unwrap();
        f.set_len(MAX_FILE_BYTES + 1).unwrap();
        assert!(decode_bounded(AttachmentReader::open(&p, None).unwrap()).is_err());
    }

    #[test]
    fn rejects_non_images() {
        assert!(decode_bounded_bytes(b"not an image at all").is_err());
    }

    const CHILD: &str = "VELTA_TEST_GRAPHICS_CHILD";
    const CHILD_FIX: &str = "VELTA_TEST_GRAPHICS_FIX";

    /// Draw one preview through the real crossterm backend and return the bytes
    /// the terminal would receive.
    fn draw_through_crossterm(protocol: ProtocolType, fix: bool) -> String {
        let mut picker = Picker::halfblocks();
        picker.set_protocol_type(protocol);
        if fix {
            keep_kitty_placeholder_colors(picker.protocol_type());
        }
        let mut proto = picker.new_resize_protocol(decode_bounded_bytes(&png(16, 8)).unwrap());
        let mut out = Vec::new();
        {
            let mut term = Terminal::new(CrosstermBackend::new(&mut out)).unwrap();
            term.draw(|f| render(f, f.area(), &mut proto)).unwrap();
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    /// crossterm reads NO_COLOR once per process, so each case runs in a fresh
    /// child process with the environment it needs. Returns the drawn bytes.
    fn emitted(test: &str, protocol: &str, no_color: bool, fix: bool) -> String {
        if let Ok(case) = std::env::var(CHILD) {
            let protocol = match case.as_str() {
                "kitty" => ProtocolType::Kitty,
                _ => ProtocolType::Halfblocks,
            };
            let fix = std::env::var(CHILD_FIX).as_deref() == Ok("1");
            print!("<<{}>>", draw_through_crossterm(protocol, fix));
            std::process::exit(0);
        }
        let mut cmd = std::process::Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", test, "--nocapture"])
            .env(CHILD, protocol)
            .env(CHILD_FIX, if fix { "1" } else { "0" })
            .env_remove("NO_COLOR")
            // Terminal::new asks crossterm for the window size, which fails
            // when TERM is unset (as on CI).
            .env("TERM", "xterm");
        if no_color {
            cmd.env("NO_COLOR", "1");
        }
        let out = cmd.output().unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        assert!(
            out.status.success(),
            "{stdout} STDERR {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let start = stdout.find("<<").expect("child output") + 2;
        let end = stdout.rfind(">>").expect("child output");
        stdout[start..end].to_string()
    }

    /// Truecolor foreground SGR: how Kitty placeholder cells carry the image id.
    fn has_fg_color(bytes: &str) -> bool {
        bytes.contains("[38;2;") || bytes.contains(";38;2;")
    }

    #[test]
    fn no_color_blanks_kitty_placeholders_without_the_fix() {
        let bytes = emitted(
            "graphics::tests::no_color_blanks_kitty_placeholders_without_the_fix",
            "kitty",
            true,
            false,
        );
        assert!(bytes.contains('\u{10EEEE}'), "placeholders missing");
        assert!(
            !has_fg_color(&bytes),
            "expected NO_COLOR to drop fg: {bytes:?}"
        );
    }

    #[test]
    fn kitty_placeholders_keep_their_id_color_with_no_color() {
        let bytes = emitted(
            "graphics::tests::kitty_placeholders_keep_their_id_color_with_no_color",
            "kitty",
            true,
            true,
        );
        assert!(bytes.contains('\u{10EEEE}'), "placeholders missing");
        assert!(has_fg_color(&bytes), "fg id colour missing: {bytes:?}");
    }

    #[test]
    fn kitty_placeholders_keep_their_id_color_without_no_color() {
        let bytes = emitted(
            "graphics::tests::kitty_placeholders_keep_their_id_color_without_no_color",
            "kitty",
            false,
            true,
        );
        assert!(has_fg_color(&bytes), "fg id colour missing: {bytes:?}");
    }

    #[test]
    fn no_color_is_still_honoured_for_halfblocks() {
        let bytes = emitted(
            "graphics::tests::no_color_is_still_honoured_for_halfblocks",
            "halfblocks",
            true,
            true,
        );
        assert!(
            !has_fg_color(&bytes),
            "halfblocks should stay uncoloured: {bytes:?}"
        );
        let plain = emitted(
            "graphics::tests::no_color_is_still_honoured_for_halfblocks",
            "halfblocks",
            false,
            true,
        );
        assert!(
            has_fg_color(&plain),
            "halfblocks normally coloured: {plain:?}"
        );
    }
}

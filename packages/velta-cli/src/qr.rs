//! Unicode half-block QR rendering for the terminal (no image decoder needed).

use anyhow::{Context, Result};
use qrcode::{Color, QrCode};

/// Render `data` as a QR code using `▀`, `▄`, `█` and spaces: two module rows
/// per text line. Dark modules are drawn as the "dark" colour on a light
/// background... inverted here so the code scans on dark terminals too:
/// we render modules as blocks on the terminal background with a quiet zone
/// of light blocks. Callers print it as-is.
pub fn render_half_blocks(data: &str) -> Result<String> {
    let code = QrCode::new(data.as_bytes()).context("encoding the QR code")?;
    let width = code.width();
    let colors = code.to_colors();
    let quiet = 2usize;
    let size = width + quiet * 2;
    // true = dark module
    let dark = |x: usize, y: usize| -> bool {
        if x < quiet || y < quiet || x >= quiet + width || y >= quiet + width {
            return false;
        }
        colors[(y - quiet) * width + (x - quiet)] == Color::Dark
    };
    let mut out = String::new();
    let mut y = 0;
    while y < size {
        for x in 0..size {
            let top = dark(x, y);
            let bottom = y + 1 < size && dark(x, y + 1);
            // Light modules are drawn as blocks so the code has a light
            // background regardless of the terminal theme.
            out.push(match (top, bottom) {
                (false, false) => '█',
                (true, false) => '▄',
                (false, true) => '▀',
                (true, true) => ' ',
            });
        }
        out.push('\n');
        y += 2;
    }
    Ok(out)
}

/// The same code with explicit colours: white foreground on black background,
/// so light modules are white and dark modules black on light and dark
/// terminal themes alike. Without this the code is inverted on light themes.
/// Every line ends with a reset so the colours do not leak.
pub fn with_fixed_colors(qr: &str) -> String {
    let mut out = String::with_capacity(qr.len() + qr.lines().count() * 12);
    for line in qr.lines() {
        out.push_str("\x1b[97;40m");
        out.push_str(line);
        out.push_str("\x1b[0m\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_half_blocks_with_quiet_zone() {
        let s = render_half_blocks("OPENPGP4FPR:0123456789").unwrap();
        let lines: Vec<&str> = s.lines().collect();
        let w = lines[0].chars().count();
        assert!(lines.iter().all(|l| l.chars().count() == w));
        // Quiet zone: first two rows are light => first line all full blocks.
        assert!(lines[0].chars().all(|c| c == '█'));
        assert!(lines
            .iter()
            .all(|l| l.chars().all(|c| matches!(c, '█' | '▀' | '▄' | ' '))));
        // Two module rows per line, quiet zone included.
        assert_eq!(lines.len(), w.div_ceil(2));
        // The top-left finder pattern starts at (2,2): dark.
        assert!(
            matches!(lines[1].chars().nth(2), Some(' ') | Some('▄')),
            "finder corner is dark"
        );
    }

    #[test]
    fn fixed_colors_wrap_every_line_and_reset() {
        let s = render_half_blocks("OPENPGP4FPR:0123456789").unwrap();
        let c = with_fixed_colors(&s);
        let lines: Vec<&str> = c.lines().collect();
        assert_eq!(lines.len(), s.lines().count());
        for (plain, colored) in s.lines().zip(&lines) {
            assert_eq!(*colored, format!("\x1b[97;40m{plain}\x1b[0m"));
        }
    }

    #[test]
    fn rejects_too_large_payload() {
        assert!(render_half_blocks(&"x".repeat(10_000)).is_err());
    }
}

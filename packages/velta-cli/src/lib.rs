//! Velta CLI/TUI library (#928).

pub mod cli;
pub mod core_client;
#[cfg(feature = "graphics")]
pub mod graphics;
pub mod mentions;
pub mod qr;
pub mod receive;
pub mod relay;
pub mod security;
pub mod slash;
pub mod tui;
pub mod update;

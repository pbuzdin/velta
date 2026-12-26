use anyhow::Result;
use clap::Parser;
use velta_cli::cli::{self, Cli};
use velta_cli::core_client::{self, Client, UnlockOptions};

fn main() {
    let cli = Cli::parse();
    if let Err(e) = real_main(&cli) {
        eprintln!(
            "velta: {}",
            velta_cli::security::sanitize_terminal_text(&format!("{e:#}"), true)
        );
        std::process::exit(1);
    }
}

fn real_main(cli: &Cli) -> Result<()> {
    let data_dir = cli.data_dir();
    // Key custody happens before the runtime exists, so installing the key
    // into this process's environment cannot race other threads.
    // Only `create`, `receive` and `tui` may set up a brand-new profile.
    let allow_create = matches!(
        cli.command,
        cli::Command::Create { .. } | cli::Command::Receive { .. } | cli::Command::Tui { .. }
    );
    let _key = core_client::prepare_key(
        &data_dir,
        &UnlockOptions {
            db_key_stdin: cli.db_key_stdin,
            interactive: !cli.no_prompt,
        },
        allow_create,
    )?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()?;
    // The TUI's nested async futures (send_text, reload, etc.) overflow the
    // Windows main thread's default 1 MiB stack. Run block_on on a big thread.
    std::thread::scope(|s| {
        let handle = std::thread::Builder::new()
            .stack_size(16 * 1024 * 1024)
            .spawn_scoped(s, || {
                rt.block_on(async {
                    let mut client = Client::open(&data_dir).await?;
                    cli::run(cli, &mut client).await
                })
            })
            .expect("spawning the async runtime thread");
        match handle.join() {
            Ok(r) => r,
            Err(e) => std::panic::resume_unwind(e),
        }
    })
}

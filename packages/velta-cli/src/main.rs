use anyhow::Result;
use clap::Parser;
use velta_cli::cli::{self, Cli};
use velta_cli::core_client::{self, Client, UnlockOptions};

fn main() {
    let cli = Cli::parse();
    let result = real_main(&cli);
    // After the command, so the notice never mixes into its output, and also
    // when it failed. Never for `velta update` itself or the TUI.
    if !matches!(
        cli.command,
        cli::Command::Tui { .. } | cli::Command::Update { .. }
    ) && velta_cli::update::cli_notice_allowed(
        velta_cli::update::checks_disabled(cli.no_update_check),
        cli.json,
        std::io::IsTerminal::is_terminal(&std::io::stderr()),
    ) {
        velta_cli::update::cli_notice(cli.data_dir.as_deref());
    }
    if let Err(e) = result {
        eprintln!(
            "velta: {}",
            velta_cli::security::sanitize_terminal_text(&format!("{e:#}"), true)
        );
        std::process::exit(1);
    }
}

fn real_main(cli: &Cli) -> Result<()> {
    cli.validate()?;
    velta_cli::update::cleanup_old_exe();
    // `velta update` never opens the profile, so it never asks for its key.
    if let Some(args) = cli.update_args() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        return rt.block_on(velta_cli::update::run_update(
            &args,
            cli.data_dir.as_deref(),
            cli.json,
        ));
    }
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
            db_key_file: cli.db_key_file.clone(),
            interactive: !cli.no_prompt,
            desktop_profile: cli.desktop_profile,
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

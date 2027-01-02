//! TUI: chat list | message timeline + composer, or one pane at a time on
//! narrow terminals (portrait phones, narrow tmux splits).

use std::collections::HashMap;
use std::io::{self, stdout, Stdout};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::Result;
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableMouseCapture, Event, EventStream, KeyCode,
    KeyEvent, KeyEventKind, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen, SetTitle,
};
use futures_util::StreamExt;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Alignment, Constraint, Direction, Layout, Rect};
use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{
    Block, Borders, Clear, List, ListItem, ListState, Padding, Paragraph, Widget, Wrap,
};
use ratatui::Terminal;
use std::path::{Path, PathBuf};

use crate::cli::{Cli, LayoutMode};
use deltachat::chat::ChatId;
use deltachat::Event as CoreEvent;
use deltachat::EventEmitter;
use deltachat::EventType;

use crate::core_client::{self, ChatRow, Client, MsgRow, SendOutcome};
use crate::receive::ReceiveSession;
use crate::security::sanitize_line;
use velta_transfer::IncomingTap;

const PAGE: usize = 50;
/// Most composer lines shown at once.
const COMPOSER_LINES: usize = 5;
/// Longest time one pass spends taking core events off the queue.
const EVENT_DRAIN_BUDGET: Duration = Duration::from_millis(20);
/// Shortest gap between two event-driven reloads, so a long sync costs a few
/// reloads per second instead of one per event burst.
const RELOAD_INTERVAL: Duration = Duration::from_millis(250);
/// `auto` layout: fewer columns than this show one pane at a time.
const SPLIT_MIN_WIDTH: u16 = 80;
/// Below this width or height the panes are replaced by a short notice.
const MIN_WIDTH: u16 = 20;
const MIN_HEIGHT: u16 = 8;

/// The layout actually drawn.
#[derive(PartialEq, Eq, Clone, Copy, Debug)]
enum PaneLayout {
    Split,
    Single,
}

fn resolve_layout(mode: LayoutMode, width: u16) -> PaneLayout {
    match mode {
        LayoutMode::Split => PaneLayout::Split,
        LayoutMode::Single => PaneLayout::Single,
        LayoutMode::Auto if width < SPLIT_MIN_WIDTH => PaneLayout::Single,
        LayoutMode::Auto => PaneLayout::Split,
    }
}

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
enum Focus {
    Chats,
    Timeline,
    Compose,
}

#[derive(Clone, Debug)]
struct ReplyTarget {
    msg_id: u32,
    from: String,
    preview: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TuiOverlayRequest {
    ReceiveProfile,
    InviteQr(Option<u32>),
    About,
}

struct App {
    chats: Vec<ChatRow>,
    chat_state: ListState,
    msgs: Vec<MsgRow>,
    /// Lines scrolled up from the bottom of the timeline.
    scroll_up: usize,
    /// Explicitly selected message row in the timeline (`None` = follow newest / wheel scroll).
    msg_selected: Option<usize>,
    focus: Focus,
    composer: String,
    /// Chat the text in `composer` belongs to.
    composer_chat: Option<u32>,
    /// Unsent drafts of chats that are not open, keyed by chat id, so a
    /// draft can never follow the selection into another chat.
    drafts: HashMap<u32, String>,
    /// The chat being written to vanished from the list. Keys are held back
    /// until Esc or a click, so the rest of the sentence cannot act on (or go
    /// to) the chat that got selected instead.
    chat_gone: bool,
    reply_to: Option<ReplyTarget>,
    /// Mention candidates for `members_chat` (cached per open chat).
    members: Vec<crate::mentions::Member>,
    members_chat: Option<u32>,
    mention_sel: usize,
    mention_dismissed: bool,
    slash_sel: usize,
    slash_dismissed: bool,
    requested_overlay: Option<TuiOverlayRequest>,
    status: String,
    account: Option<u32>,
    graphics_on: bool,
    preview: Option<Preview>,
    quit: bool,
    /// A message sent from here that the relay has not accepted yet.
    pending_send: Option<u32>,
    /// Layout preference (`--layout`, cycled with `L`).
    layout: LayoutMode,
    /// Terminal width of the last draw, so keys resolve `auto` the same way.
    width: u16,
    /// A newer Velta CLI release, when the startup check found one.
    update: Option<crate::update::TuiUpdate>,
    update_modal: Option<UpdateModal>,
    /// Where the update check keeps its cache (for dismissing a version),
    /// `None` when the host has no user cache directory.
    update_cache: Option<PathBuf>,
    /// Wrapped row count per message, keyed by (message id, width, content hash),
    /// so drawing does not re-run the word wrapper on the whole history.
    wrap_rows_cache: HashMap<(u32, u16), WrapCacheEntry>,
    /// Quit and start the newly installed binary.
    restart: bool,
    /// Executable installed by the update, captured before the swap.
    restart_exe: Option<PathBuf>,
    show_help: bool,
}

#[derive(PartialEq, Eq, Clone, Copy)]
enum InstallState {
    Idle,
    Working,
    Installed,
    Failed,
}

struct UpdateModal {
    scroll: u16,
    state: InstallState,
    message: String,
}

/// Messages from the background update tasks.
enum UpdateMsg {
    Found(crate::update::TuiUpdate),
    Progress(String),
    Installed(PathBuf),
    Failed(String),
}

impl App {
    fn pane_layout(&self) -> PaneLayout {
        resolve_layout(self.layout, self.width)
    }

    fn single_pane(&self) -> bool {
        self.pane_layout() == PaneLayout::Single
    }
}

struct ReceiveUi {
    qr_blocks: String,
    device_name: String,
    lan_active: bool,
    pending_tap: Option<(String, String)>,
    confirmed_tap: Option<(String, String)>,
    progress_permille: Option<u16>,
    note: String,
}

enum Preview {
    #[cfg(feature = "graphics")]
    Image(Box<ratatui_image::protocol::StatefulProtocol>),
    Text(String),
}

// Velta design tokens (velta.cc/design, dark primary): no pure black or white.
const BG: Color = Color::Rgb(0x0f, 0x0f, 0x14); // --bg
const BG_CHAT: Color = Color::Rgb(0x0b, 0x0b, 0x10); // --bg-chat (QR surface)
const BG_SELECTED: Color = Color::Rgb(0x2b, 0x52, 0x78); // --bg-bubble-out, selected row
const ACCENT: Color = Color::Rgb(0x5a, 0xa2, 0xe6); // --accent (actions / focused verb)
const TEXT: Color = Color::Rgb(0xf2, 0xf2, 0xf5); // --text
const TEXT_DIM: Color = Color::Rgb(0x8b, 0x8b, 0x96); // --text-dim
const ERROR: Color = Color::Rgb(0xf0, 0x71, 0x78); // error highlight

fn theme_base() -> Style {
    Style::default().fg(TEXT).bg(BG)
}

fn theme_selected() -> Style {
    Style::default()
        .fg(TEXT)
        .bg(BG_SELECTED)
        .add_modifier(Modifier::BOLD)
}

fn theme_dim() -> Style {
    theme_base().fg(TEXT_DIM)
}

fn theme_focus_border() -> Style {
    theme_base().fg(ACCENT).add_modifier(Modifier::BOLD)
}

static MOUSE_ENABLED: AtomicBool = AtomicBool::new(false);

type Term = Terminal<CrosstermBackend<Stdout>>;

struct TerminalGuard;

impl TerminalGuard {
    fn enter(mouse: bool) -> Result<(Self, Term)> {
        enable_raw_mode()?;
        // Created before the next step, so a failure there still leaves raw
        // mode (and mouse mode if enabled) through `Drop`.
        let guard = Self;
        MOUSE_ENABLED.store(mouse, Ordering::SeqCst);
        execute!(stdout(), EnterAlternateScreen)?;
        execute!(stdout(), SetTitle("Velta CLI"))?;
        if mouse {
            execute!(stdout(), EnableMouseCapture)?;
        }
        // Without this a paste arrives as key presses: its first newline sends
        // and the rest runs as commands. crossterm parses pastes on Unix only;
        // on Windows the paste markers themselves would arrive as keys.
        #[cfg(unix)]
        execute!(stdout(), crossterm::event::EnableBracketedPaste)?;
        let term = Terminal::new(CrosstermBackend::new(stdout()))?;
        Ok((guard, term))
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        restore_terminal();
    }
}

fn restore_terminal() {
    if MOUSE_ENABLED.swap(false, Ordering::SeqCst) {
        let _ = execute!(io::stdout(), DisableMouseCapture);
    }
    let _ = disable_raw_mode();
    let _ = execute!(io::stdout(), DisableBracketedPaste, LeaveAlternateScreen);
}

/// Drop input that is still unread, so the rest of a paste is not run by the
/// shell after we quit. Bounded: input may keep coming.
fn discard_pending_input() {
    let end = Instant::now() + Duration::from_secs(2);
    while Instant::now() < end
        && matches!(crossterm::event::poll(Duration::from_millis(50)), Ok(true))
        && crossterm::event::read().is_ok()
    {}
}

fn install_panic_hook() {
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        restore_terminal();
        prev(info);
    }));
}

/// With the key piped to stdin (`--db-key-stdin`), stdin is the pipe, so the
/// graphics query cannot read the terminal's replies and falls back to
/// half-blocks. On macOS crossterm also reads keys from `/dev/tty`, which
/// kqueue cannot poll, and it panics. The terminal device behind stdout can
/// be polled, so make it stdin; the key has been read by now.
#[cfg(unix)]
fn stdin_from_terminal() {
    use std::io::IsTerminal;
    if !io::stdin().is_terminal() && stdout().is_terminal() {
        let _ = rustix::stdio::dup2_stdin(stdout());
    }
}

pub async fn run(cli: &Cli, client: &mut Client) -> Result<()> {
    let graphics_on = cli.graphics_enabled();
    // Before graphics detection, which queries the terminal through stdin.
    #[cfg(unix)]
    stdin_from_terminal();
    #[cfg(feature = "graphics")]
    let gfx = if graphics_on {
        Some(crate::graphics::Graphics::detect())
    } else {
        None
    };

    install_panic_hook();
    let mouse_on = !cli.no_mouse();
    let (guard, mut term) = TerminalGuard::enter(mouse_on)?;
    client.accounts.start_io().await;

    let mut app = App {
        chats: Vec::new(),
        chat_state: ListState::default(),
        msgs: Vec::new(),
        scroll_up: 0,
        msg_selected: None,
        focus: Focus::Chats,
        composer: String::new(),
        composer_chat: None,
        drafts: HashMap::new(),
        chat_gone: false,
        reply_to: None,
        members: Vec::new(),
        members_chat: None,
        mention_sel: 0,
        mention_dismissed: false,
        slash_sel: 0,
        slash_dismissed: false,
        requested_overlay: None,
        status: String::new(),
        account: cli.account,
        graphics_on,
        preview: None,
        quit: false,
        pending_send: None,
        layout: match cli.command {
            crate::cli::Command::Tui { layout, .. } => layout,
            _ => LayoutMode::Auto,
        },
        width: term.size().map(|s| s.width).unwrap_or(SPLIT_MIN_WIDTH),
        show_help: false,
        update: None,
        update_modal: None,
        update_cache: crate::update::cache_path(cli.data_dir.as_deref()),
        wrap_rows_cache: HashMap::new(),
        restart: false,
        restart_exe: None,
    };
    #[cfg(feature = "graphics")]
    if let Some(g) = &gfx {
        app.status = format!("graphics: {}", g.protocol_name());
    }

    let check_updates = !crate::update::checks_disabled(cli.no_update_check);
    let res = async {
        // No configured account yet: create one, or receive it from another
        // device, instead of failing.
        if core_client::configured_account_ids(client).await.is_empty() {
            // What the screen just left wants the next one to show.
            let mut note = String::new();
            let id = loop {
                match onboard(&mut term, client, &mut note).await? {
                    OnboardExit::Created(id) => break Some(id),
                    OnboardExit::Receive => {
                        match receive_overlay(&mut term, client, &mut note).await? {
                            ReceiveExit::Done(id) => break Some(id),
                            ReceiveExit::Back => continue,
                            ReceiveExit::Quit => break None,
                        }
                    }
                    OnboardExit::Quit => break None,
                }
            };
            let Some(id) = id else { return Ok(()) };
            app.account = Some(id);
        }
        event_loop(
            &mut term,
            &mut app,
            client,
            mouse_on,
            check_updates,
            #[cfg(feature = "graphics")]
            gfx.as_ref(),
        )
        .await
    }
    .await;

    client.accounts.stop_io().await;
    discard_pending_input();
    drop(guard);
    res?;
    if app.restart {
        restart_into_new_binary(app.restart_exe.as_deref(), cli.db_key_stdin)?;
    }
    Ok(())
}

/// Start the binary that was just installed, with the same arguments.
///
/// `installed` is the path captured before the atomic replace. On Linux and
/// Termux, `current_exe` afterwards is `<path> (deleted)` and cannot be run.
///
/// With `--db-key-stdin` the first process has already consumed the key, so
/// the new one gets it the same way, through a pipe on its stdin.
fn restart_into_new_binary(installed: Option<&Path>, db_key_stdin: bool) -> Result<()> {
    let exe = crate::update::restart_path(installed.map(Path::to_path_buf))?;
    let cmd = restart_command(&exe);
    #[cfg(unix)]
    {
        use anyhow::Context;
        use std::os::unix::process::CommandExt;
        let mut cmd = cmd;
        if db_key_stdin {
            // Session key held in memory only, never in VELTA_DB_KEY env.
            let key = crate::core_client::session_key_hex_for_restart()
                .and_then(|hex| crate::security::DbKey::parse(hex.as_str()));
            if let Some(key) = key {
                cmd.stdin(key_pipe(&key).context("updated; start velta again")?);
            }
        }
        let err = cmd.exec();
        Err(err).context("updated, but could not restart; start velta again")
    }
    #[cfg(not(unix))]
    {
        let _ = (cmd, db_key_stdin);
        println!("velta was updated. Start velta again to use the new version.");
        Ok(())
    }
}

/// A pipe that holds the key line and then ends. The key exists only in the
/// kernel's pipe buffer until the new process reads it.
#[cfg(unix)]
fn key_pipe(key: &crate::security::DbKey) -> io::Result<io::PipeReader> {
    use std::io::Write;
    let (reader, mut writer) = io::pipe()?;
    let line = zeroize::Zeroizing::new(format!("{}\n", key.hex()));
    // Far below the pipe capacity, so this cannot block without a reader.
    writer.write_all(line.as_bytes())?;
    Ok(reader)
}

fn restart_command(exe: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new(exe);
    cmd.args(std::env::args_os().skip(1));
    // Key this process handed to the core. The new process gets its own from
    // the keyring, stdin or the prompt and ignores an inherited one.
    cmd.env_remove("VELTA_DB_KEY");
    cmd
}

// ---------------------------------------------------------------------------
// Onboarding: create the first account
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum ObField {
    Choice,
    Relay,
    Name,
}

struct Onboard {
    /// false = autopick, true = custom relay.
    custom: bool,
    relay: String,
    name: String,
    field: ObField,
    status: String,
    busy: bool,
}

impl Onboard {
    fn fields(&self) -> Vec<ObField> {
        if self.custom {
            vec![ObField::Choice, ObField::Relay, ObField::Name]
        } else {
            vec![ObField::Choice, ObField::Name]
        }
    }

    fn step(&mut self, forward: bool) {
        let f = self.fields();
        let i = f.iter().position(|x| *x == self.field).unwrap_or(0);
        let n = f.len();
        self.field = f[if forward {
            (i + 1) % n
        } else {
            (i + n - 1) % n
        }];
    }

    fn choice(&self) -> Result<crate::relay::RelayChoice> {
        if self.custom {
            crate::relay::parse_relay(&self.relay)
        } else {
            Ok(crate::relay::RelayChoice::Auto)
        }
    }
}

fn draw_onboard(f: &mut ratatui::Frame, ob: &Onboard) {
    if too_small(f.area()) {
        draw_too_small(f);
        return;
    }
    let active = theme_selected();
    let dim = theme_dim();
    let mark = |on: bool| if on { "(•) " } else { "( ) " };
    let field_style = |fld: ObField| {
        if ob.field == fld && !ob.busy {
            active
        } else {
            Style::default()
        }
    };
    let choice_style = |selected: bool| {
        if ob.field == ObField::Choice && !ob.busy && selected {
            active
        } else {
            Style::default()
        }
    };
    let cursor = |fld: ObField| {
        if ob.field == fld && !ob.busy {
            "▏"
        } else {
            ""
        }
    };
    let mut lines = vec![
        Line::from(Span::styled(
            format!("Welcome to Velta CLI v{}", crate::update::CURRENT_VERSION),
            theme_base().add_modifier(Modifier::BOLD),
        )),
        Line::from("This profile has no account yet. Create one or receive from your phone:"),
        Line::default(),
        Line::from(vec![
            Span::styled(
                format!("{}Autopick fastest relay", mark(!ob.custom)),
                choice_style(!ob.custom),
            ),
            Span::raw("    "),
            Span::styled(
                format!("{}Enter relay domain", mark(ob.custom)),
                choice_style(ob.custom),
            ),
        ]),
    ];
    if ob.custom {
        lines.push(Line::from(vec![
            Span::raw("Relay:  "),
            Span::styled(
                format!(
                    "{}{}",
                    crate::security::sanitize_line(&crate::relay::mask_relay_display(&ob.relay)),
                    cursor(ObField::Relay)
                ),
                field_style(ObField::Relay),
            ),
        ]));
        lines.push(Line::from(Span::styled(
            "        domain, https:// URL, or dcaccount:/dclogin: link",
            dim,
        )));
    }
    lines.push(Line::from(vec![
        Span::raw("Name:   "),
        Span::styled(
            format!(
                "{}{}",
                crate::security::sanitize_line(&ob.name),
                cursor(ObField::Name)
            ),
            field_style(ObField::Name),
        ),
        Span::styled("  (optional)", dim),
    ]));
    lines.push(Line::default());
    lines.push(Line::from(Span::styled(
        if ob.busy {
            "Esc / Ctrl+C: cancel creation"
        } else if ob.field == ObField::Choice {
            "Tab / ↑↓: move   ←→: choose relay mode   Enter: create   R: receive from another device   Esc / Ctrl+C: quit"
        } else {
            "Tab / ↑↓: move   Enter: create   Esc / Ctrl+C: quit"
        },
        dim,
    )));
    lines.push(Line::default());
    let status_style = if ob.busy {
        dim
    } else if !ob.status.is_empty() {
        theme_base().fg(ERROR)
    } else {
        Style::default()
    };
    lines.push(Line::from(Span::styled(
        crate::security::sanitize_terminal_text(&ob.status, true),
        status_style,
    )));
    f.render_widget(Block::default().style(theme_base()), f.area());
    let block = Block::default()
        .borders(Borders::ALL)
        .padding(Padding::horizontal(1))
        .title(Span::styled(" Velta · new account ", theme_focus_border()))
        .style(theme_base())
        .border_style(theme_dim());
    f.render_widget(
        Paragraph::new(lines)
            .style(theme_base())
            .block(block)
            .wrap(Wrap { trim: false }),
        f.area(),
    );
}

/// How the welcome screen was left.
enum OnboardExit {
    /// An account was created.
    Created(u32),
    /// The user asked to receive a profile from another device instead.
    Receive,
    /// The user quit.
    Quit,
}

/// Shows the welcome screen. `note` is what the previous screen wants it to
/// start with, and is not changed here.
async fn onboard(term: &mut Term, client: &mut Client, note: &mut String) -> Result<OnboardExit> {
    let mut ob = Onboard {
        custom: false,
        relay: String::new(),
        name: String::new(),
        field: ObField::Choice,
        status: std::mem::take(note),
        busy: false,
    };
    let mut input = EventStream::new();
    loop {
        term.draw(|f| draw_onboard(f, &ob))?;
        let ev = input.next().await;
        let key = match ev {
            Some(Ok(Event::Key(k))) if k.kind != KeyEventKind::Release => k,
            Some(Ok(Event::Paste(text))) if !ob.busy => {
                let text: String = text.chars().filter(|c| !c.is_control()).collect();
                match ob.field {
                    ObField::Relay => ob.relay.push_str(text.trim()),
                    ObField::Name => ob.name.push_str(&text),
                    ObField::Choice => {}
                }
                continue;
            }
            Some(Ok(_)) => continue,
            Some(Err(e)) => return Err(e.into()),
            None => return Ok(OnboardExit::Quit),
        };
        let ctrl_c =
            key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c');
        if ctrl_c || key.code == KeyCode::Esc {
            return Ok(OnboardExit::Quit);
        }
        match key.code {
            KeyCode::Tab | KeyCode::Down => ob.step(true),
            KeyCode::BackTab | KeyCode::Up => ob.step(false),
            KeyCode::Left | KeyCode::Right if ob.field == ObField::Choice => {
                ob.custom = !ob.custom;
            }
            KeyCode::Char(' ') if ob.field == ObField::Choice => ob.custom = !ob.custom,
            // Only on the choice line: below it, `r` is typed text.
            KeyCode::Char('r') | KeyCode::Char('R')
                if !ob.busy && ob.field == ObField::Choice && types_text(&key) =>
            {
                return Ok(OnboardExit::Receive);
            }
            KeyCode::Backspace => match ob.field {
                ObField::Relay => {
                    ob.relay.pop();
                }
                ObField::Name => {
                    ob.name.pop();
                }
                ObField::Choice => {}
            },
            KeyCode::Char(c) if !c.is_control() && types_text(&key) => match ob.field {
                ObField::Relay => ob.relay.push(c),
                ObField::Name => ob.name.push(c),
                ObField::Choice => {}
            },
            KeyCode::Enter => {
                let choice = match ob.choice() {
                    Ok(c) => c,
                    Err(e) => {
                        ob.status = format!("{e:#}");
                        ob.field = ObField::Relay;
                        continue;
                    }
                };
                ob.busy = true;
                ob.status = "Creating…".into();
                let result = run_creation(term, client, &mut ob, &mut input, choice).await;
                ob.busy = false;
                match result {
                    Ok(Some(created)) => return Ok(OnboardExit::Created(created)),
                    Ok(None) => return Ok(OnboardExit::Quit),
                    Err(e) => {
                        ob.status = format!(
                            "Could not create the account: {}",
                            crate::security::sanitize_terminal_text(&format!("{e:#}"), true)
                        );
                    }
                }
            }
            _ => {}
        }
    }
}

/// Run creation while keeping the screen live. Ok(None): the user cancelled
/// and chose to leave.
async fn run_creation(
    term: &mut Term,
    client: &mut Client,
    ob: &mut Onboard,
    input: &mut EventStream,
    choice: crate::relay::RelayChoice,
) -> Result<Option<u32>> {
    core_client::mark_encrypted_storage(client.root());
    let (ptx, mut prx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    let name = ob.name.clone();
    let mut quit_after = false;
    let control = core_client::CreateControl {
        progress: Some(ptx),
        cancel: Some(cancel_rx),
    };
    let mut creation = Box::pin(core_client::create_account(
        client,
        &choice,
        Some(name.as_str()),
        &control,
    ));
    loop {
        term.draw(|f| draw_onboard(f, ob))?;
        tokio::select! {
            biased;
            r = &mut creation => {
                return match r {
                    Ok(c) => Ok(Some(c.id)),
                    Err(_) if quit_after => Ok(None),
                    Err(e) => Err(e),
                };
            }
            Some(line) = prx.recv() => {
                ob.status = line;
            }
            ev = input.next() => {
                if let Some(Ok(Event::Key(k))) = ev {
                    if k.kind != KeyEventKind::Release {
                        let ctrl_c = k.modifiers.contains(KeyModifiers::CONTROL)
                            && k.code == KeyCode::Char('c');
                        if ctrl_c || k.code == KeyCode::Esc {
                            quit_after = true;
                            ob.status = "Cancelling…".into();
                            let _ = cancel_tx.send(true);
                        }
                    }
                }
            }
        }
    }
}

fn selected_chat(app: &App) -> Option<&ChatRow> {
    app.chat_state.selected().and_then(|i| app.chats.get(i))
}

/// Keep `composer` tied to the selected chat. When the selection moved (mouse
/// click or wheel, keys, or a chat list reload), the draft of the chat that
/// was open is kept under its own chat id and the newly selected chat's own
/// draft is shown, so Enter can only ever send a draft to the chat it was
/// written in.
fn sync_composer_chat(app: &mut App) {
    let selected = selected_chat(app).map(|c| c.id);
    if selected == app.composer_chat {
        return;
    }
    app.reply_to = None;
    app.msg_selected = None;
    app.mention_sel = 0;
    app.mention_dismissed = false;
    if let Some(prev) = app.composer_chat {
        let text = std::mem::take(&mut app.composer);
        if text.is_empty() {
            app.drafts.remove(&prev);
        } else {
            app.drafts.insert(prev, text);
        }
    }
    // Otherwise nothing is bound yet: text already in the composer belongs
    // to the chat that is open now.
    app.composer_chat = selected;
    if let Some(id) = selected {
        if let Some(draft) = app.drafts.remove(&id) {
            app.composer = draft;
        }
    } else {
        app.composer.clear();
    }
}

const CHAT_GONE_COMPOSING: &str = "chat is gone, its draft is kept; press Esc";

async fn reload_chats(app: &mut App, client: &Client) -> Result<()> {
    let ctx = client.context(app.account)?;
    // Bind the draft to the chat that is open before the list can move.
    sync_composer_chat(app);
    let keep = selected_chat(app).map(|c| c.id);
    app.chats = core_client::list_chats(&ctx).await?;
    let kept = keep.and_then(|id| app.chats.iter().position(|c| c.id == id));
    // Composing without a chat (`/new ...`): the first chat to appear must
    // not become the recipient of the text.
    let composing_unbound = keep.is_none() && app.focus == Focus::Compose;
    if app.chats.is_empty() || composing_unbound {
        app.chat_state.select(None);
    } else {
        app.chat_state.select(Some(kept.unwrap_or(0)));
    }
    // The open chat may have disappeared from the list.
    sync_composer_chat(app);
    if keep.is_some() && kept.is_none() {
        if app.focus == Focus::Compose {
            app.chat_gone = true;
            app.status = CHAT_GONE_COMPOSING.into();
        } else {
            app.status = "the open chat is gone from the list".into();
        }
        app.focus = Focus::Chats;
    }
    Ok(())
}

async fn reload_msgs(app: &mut App, client: &Client) -> Result<()> {
    let Some(chat) = selected_chat(app).map(|c| c.id) else {
        app.msgs.clear();
        app.msg_selected = None;
        return Ok(());
    };
    let prev_sel_id = app.msg_selected.and_then(|i| app.msgs.get(i)).map(|m| m.id);
    let ctx = client.context(app.account)?;
    let want = app.msgs.len().max(PAGE);
    app.msgs = core_client::messages(&ctx, chat, want, None).await?;
    if app.msg_selected.is_some() {
        app.msg_selected = prev_sel_id
            .and_then(|id| app.msgs.iter().position(|m| m.id == id))
            .or_else(|| app.msgs.len().checked_sub(1));
    }
    if app.members_chat != Some(chat) {
        app.members = core_client::chat_mention_members(&ctx, chat)
            .await
            .unwrap_or_default();
        app.members_chat = Some(chat);
    }
    Ok(())
}

async fn load_older(app: &mut App, client: &Client) -> Result<()> {
    let (Some(chat), Some(oldest)) = (selected_chat(app).map(|c| c.id), app.msgs.first().cloned())
    else {
        return Ok(());
    };
    let ctx = client.context(app.account)?;
    let mut older = core_client::older_messages(&ctx, chat, PAGE, &oldest).await?;
    // Never show a message twice, whatever happened to the anchor.
    older.retain(|m| !app.msgs.iter().any(|have| have.id == m.id));
    if older.is_empty() {
        app.status = "start of chat".into();
        return Ok(());
    }
    let added = older.len();
    older.append(&mut app.msgs);
    app.msgs = older;
    if let Some(s) = app.msg_selected {
        app.msg_selected = Some(s + added);
    }
    Ok(())
}

async fn reload_chats_soft(app: &mut App, client: &Client) {
    if let Err(e) = reload_chats(app, client).await {
        app.status = format!(
            "chat list reload failed: {}",
            sanitize_line(&format!("{e:#}"))
        );
    }
}

/// Non-startup refresh: a chat deleted between list and message load must not
/// exit the TUI (which would drop in-memory drafts). Reload the chat list,
/// keep drafts via `sync_composer_chat`/`drafts`, and show the error.
async fn reload_msgs_soft(app: &mut App, client: &Client) -> bool {
    match reload_msgs(app, client).await {
        Ok(()) => true,
        Err(e) => {
            let msg = sanitize_line(&format!("{e:#}"));
            let _ = reload_chats(app, client).await;
            app.status = format!("chat reload failed: {msg}");
            false
        }
    }
}

async fn load_older_soft(app: &mut App, client: &Client) -> bool {
    match load_older(app, client).await {
        Ok(()) => true,
        Err(e) => {
            let msg = sanitize_line(&format!("{e:#}"));
            let _ = reload_chats(app, client).await;
            app.status = format!("load older failed: {msg}");
            false
        }
    }
}

/// What the queued core events ask the TUI to refresh.
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
struct Refresh {
    chats: bool,
    msgs: bool,
}

impl Refresh {
    fn merge(&mut self, other: Refresh) {
        self.chats |= other.chats;
        self.msgs |= other.msgs;
    }

    fn any(self) -> bool {
        self.chats || self.msgs
    }
}

/// Which panes a core event can change. Log lines, connectivity and progress
/// events change nothing on screen and cause no reload.
fn refresh_for(ev: &CoreEvent, account: Option<u32>, open_chat: Option<u32>) -> Refresh {
    // Overflow is reported with account id 0 and means events were lost.
    if matches!(ev.typ, EventType::EventChannelOverflow { .. }) {
        return Refresh {
            chats: true,
            msgs: true,
        };
    }
    if account.is_some_and(|id| ev.id != id) {
        return Refresh::default();
    }
    let both = Refresh {
        chats: true,
        msgs: true,
    };
    let in_open_chat =
        |chat: ChatId| open_chat.is_some() && chat.to_u32() == open_chat.unwrap_or(0);
    match ev.typ {
        EventType::IncomingMsg { chat_id, .. }
        | EventType::MsgsChanged { chat_id, .. }
        | EventType::ReactionsChanged { chat_id, .. }
        | EventType::MsgDelivered { chat_id, .. }
        | EventType::MsgFailed { chat_id, .. }
        | EventType::MsgRead { chat_id, .. }
        | EventType::MsgDeleted { chat_id, .. } => Refresh {
            chats: true,
            // chat_id 0 in MsgsChanged means "several chats".
            msgs: chat_id.to_u32() == 0 || in_open_chat(chat_id),
        },
        EventType::MsgsNoticed(chat_id) | EventType::ChatModified(chat_id) => Refresh {
            chats: true,
            msgs: in_open_chat(chat_id),
        },
        EventType::ChatDeleted { chat_id } => Refresh {
            chats: true,
            msgs: in_open_chat(chat_id),
        },
        EventType::IncomingMsgBunch
        | EventType::ChatlistChanged
        | EventType::ContactsChanged(_) => both,
        EventType::ChatlistItemChanged { chat_id } => Refresh {
            chats: true,
            msgs: chat_id.is_none_or(in_open_chat),
        },
        _ => Refresh::default(),
    }
}

/// Take the events already queued, within a time budget. Never waits for new
/// ones, so a flood of events cannot hold the loop.
fn drain_events(
    emitter: &EventEmitter,
    account: Option<u32>,
    open_chat: Option<u32>,
    pending_send: &mut Option<u32>,
    status: &mut String,
) -> Refresh {
    let end = Instant::now() + EVENT_DRAIN_BUDGET;
    let mut refresh = Refresh::default();
    while Instant::now() < end {
        let Ok(ev) = emitter.try_recv() else { break };
        refresh.merge(refresh_for(&ev, account, open_chat));
        note_send_result(&ev, account, pending_send, status);
    }
    refresh
}

async fn event_loop(
    term: &mut Term,
    app: &mut App,
    client: &mut Client,
    mouse_on: bool,
    check_updates: bool,
    #[cfg(feature = "graphics")] gfx: Option<&crate::graphics::Graphics>,
) -> Result<()> {
    reload_chats(app, client).await?;
    reload_msgs(app, client).await?;
    let mut input = EventStream::new();
    let emitter = client.accounts.get_event_emitter();
    let mut pending = Refresh::default();
    let mut last_reload = Instant::now();
    // Update check runs in the background; startup never waits for it.
    let (update_tx, mut update_rx) = tokio::sync::mpsc::unbounded_channel::<UpdateMsg>();
    if check_updates {
        if let Some(path) = app.update_cache.clone() {
            let tx = update_tx.clone();
            tokio::spawn(async move {
                if let Some(found) = crate::update::tui_check(path).await {
                    let _ = tx.send(UpdateMsg::Found(found));
                }
            });
        }
    }
    let mut frame_area = Rect::default();
    loop {
        // Whatever moved the selection, the composer shows that chat's draft.
        sync_composer_chat(app);
        term.draw(|f| {
            frame_area = f.area();
            draw(f, app);
        })?;
        if app.quit {
            return Ok(());
        }
        let account = client.context(app.account).ok().map(|c| c.get_id());
        // Reload at most every RELOAD_INTERVAL; until then keep collecting.
        let reload_at = last_reload + RELOAD_INTERVAL;
        tokio::select! {
            // Keyboard and paste first, so a flood of core events cannot
            // starve input.
            biased;
            ev = input.next() => {
                match ev {
                    Some(Ok(Event::Key(key))) if key.kind != KeyEventKind::Release => {
                        handle_key(
                            app,
                            client,
                            key,
                            &update_tx,
                            #[cfg(feature = "graphics")]
                            gfx,
                        )
                        .await?;
                        match app.requested_overlay.take() {
                            Some(TuiOverlayRequest::ReceiveProfile) => {
                                run_receive_overlay(app, term, client).await?;
                            }
                            Some(TuiOverlayRequest::InviteQr(id)) => {
                                match invite_qr_overlay(term, client, app.account, id).await {
                                    Ok(quit) => app.quit |= quit,
                                    Err(e) => {
                                        app.status =
                                            format!("invite failed: {}", sanitize_line(&format!("{e:#}")));
                                    }
                                }
                            }
                            Some(TuiOverlayRequest::About) => {
                                app.quit |= about_overlay(term).await?;
                            }
                            None => {}
                        }
                    }
                    Some(Ok(Event::Paste(text))) => {
                        if app.show_help {
                            app.show_help = false;
                        } else {
                            handle_paste(app, &text);
                        }
                    }
                    Some(Ok(Event::Mouse(m))) if mouse_on => {
                        handle_mouse(app, client, frame_area, m).await?;
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e.into()),
                    None => return Ok(()),
                }
            }
            msg = update_rx.recv() => {
                match msg {
                    Some(UpdateMsg::Found(found)) => app.update = Some(found),
                    Some(UpdateMsg::Progress(text)) => {
                        if let Some(m) = &mut app.update_modal {
                            m.message = text;
                        }
                    }
                    Some(UpdateMsg::Installed(exe)) => {
                        app.restart_exe = Some(exe);
                        if let Some(m) = &mut app.update_modal {
                            m.state = InstallState::Installed;
                            let v = app.update.as_ref().map(|u| u.version.clone()).unwrap_or_default();
                            if cfg!(windows) {
                                m.message = format!("Installed {v}. Quit and start velta again to use it.");
                            } else {
                                m.message = format!("Installed {v}. Restarting…");
                                app.restart = true;
                                app.quit = true;
                            }
                        }
                    }
                    Some(UpdateMsg::Failed(e)) => {
                        if let Some(m) = &mut app.update_modal {
                            m.state = InstallState::Failed;
                            m.message = format!(
                                "Update failed: {}",
                                crate::security::sanitize_terminal_text(&e, true)
                            );
                        }
                    }
                    None => {}
                }
            }
            ev = emitter.recv() => {
                if let Some(ev) = ev {
                    let open = selected_chat(app).map(|c| c.id);
                    pending.merge(refresh_for(&ev, account, open));
                    let mut id = app.pending_send;
                    note_send_result(&ev, account, &mut id, &mut app.status);
                    app.pending_send = id;
                }
            }
            _ = tokio::time::sleep_until(reload_at.into()), if pending.any() => {}
        }
        let open = selected_chat(app).map(|c| c.id);
        let mut id = app.pending_send;
        pending.merge(drain_events(
            &emitter,
            account,
            open,
            &mut id,
            &mut app.status,
        ));
        app.pending_send = id;
        if pending.any() && Instant::now() >= last_reload + RELOAD_INTERVAL {
            if pending.chats {
                reload_chats_soft(app, client).await;
            }
            if pending.msgs || pending.chats {
                // The chat list reload can move the selection to another chat.
                reload_msgs_soft(app, client).await;
            }
            pending = Refresh::default();
            last_reload = Instant::now();
        }
    }
}

fn note_send_result(
    ev: &CoreEvent,
    account: Option<u32>,
    pending_send: &mut Option<u32>,
    status: &mut String,
) {
    let Some(id) = *pending_send else { return };
    if account.is_some_and(|a| ev.id != a) {
        return;
    }
    match ev.typ {
        EventType::MsgDelivered { msg_id, .. } if msg_id.to_u32() == id => {
            *status = format!("sent message {id}");
            *pending_send = None;
        }
        EventType::MsgFailed { msg_id, .. } if msg_id.to_u32() == id => {
            *status = format!("message {id} was not sent");
            *pending_send = None;
        }
        _ => {}
    }
}

/// Pasted text only ever goes into the open composer. It never sends, and it
/// never runs as commands.
fn handle_paste(app: &mut App, text: &str) {
    if app.focus != Focus::Compose
        || app.preview.is_some()
        || app.show_help
        || app.update_modal.is_some()
    {
        app.status = "press i to compose, then paste".into();
        return;
    }
    // Terminals send the line breaks of a paste as CR.
    let text = text.replace("\r\n", "\n").replace('\r', "\n");
    app.composer.extend(
        text.chars()
            .filter(|c| matches!(c, '\n' | '\t') || !c.is_control()),
    );
    app.mention_dismissed = false;
    app.mention_sel = 0;
    app.slash_dismissed = false;
    app.slash_sel = 0;
}

/// Does this key type its character? Ctrl+X and Alt+X do not, but AltGr
/// characters are reported as Ctrl+Alt on Windows.
fn types_text(key: &KeyEvent) -> bool {
    key.modifiers.contains(KeyModifiers::CONTROL) == key.modifiers.contains(KeyModifiers::ALT)
}

/// Keys outside the composer that only move focus or change the view.
/// Returns true when the key was handled.
/// Open the slash composer pre-filled with a command prefix (never clobbering
/// an existing non-empty draft).
/// Prefill `/new ` in the composer. Works with zero chats (`selected_chat` None),
/// while a selected read-only chat keeps `request_compose`'s refusal.
fn open_slash_prefill(app: &mut App, prefix: &str) {
    if !app.composer.trim().is_empty() {
        app.status = "clear or send the current draft first, or use a / command directly".into();
        return;
    }
    if selected_chat(app).is_some() {
        request_compose(app);
        if app.focus != Focus::Compose {
            return;
        }
    } else {
        app.focus = Focus::Compose;
    }
    app.composer = prefix.to_string();
    app.composer_chat = selected_chat(app).map(|c| c.id);
    app.slash_sel = 0;
    app.slash_dismissed = false;
    app.mention_dismissed = true;
}

fn view_key(app: &mut App, code: KeyCode) -> bool {
    let single = app.single_pane();
    match code {
        KeyCode::Char('q') => app.quit = true,
        KeyCode::Char('?') => app.show_help = true,
        KeyCode::Char('U') => {
            if app.update.is_some() {
                app.update_modal = Some(UpdateModal {
                    scroll: 0,
                    state: InstallState::Idle,
                    message: String::new(),
                });
            } else {
                app.status = format!(
                    "velta {}: no update available",
                    crate::update::CURRENT_VERSION
                );
            }
        }
        KeyCode::Char('L') => {
            app.layout = app.layout.next();
            let shown = match resolve_layout(app.layout, app.width) {
                PaneLayout::Split => "split",
                PaneLayout::Single => "single pane",
            };
            app.status = if app.layout == LayoutMode::Auto {
                format!("layout: auto ({shown})")
            } else {
                format!("layout: {shown}")
            };
        }
        KeyCode::Tab => {
            app.focus = match app.focus {
                Focus::Chats => Focus::Timeline,
                _ => Focus::Chats,
            }
        }
        // Single pane: Esc or b in the message history goes back to the chats.
        KeyCode::Esc if single && app.focus == Focus::Timeline => app.focus = Focus::Chats,
        KeyCode::Char('b') if single && app.focus == Focus::Timeline => app.focus = Focus::Chats,
        KeyCode::Char('h') | KeyCode::Left => app.focus = Focus::Chats,
        // Single pane: opening the chat from the list shows its history.
        KeyCode::Char('l') | KeyCode::Right => {
            if !single || selected_chat(app).is_some() {
                app.focus = Focus::Timeline;
            }
        }
        KeyCode::Enter if single && app.focus == Focus::Chats => {
            if selected_chat(app).is_some() {
                app.focus = Focus::Timeline;
            }
        }
        KeyCode::Char('P') => {
            app.requested_overlay = Some(TuiOverlayRequest::ReceiveProfile);
        }
        KeyCode::Char('I') => {
            app.requested_overlay = Some(TuiOverlayRequest::InviteQr(
                selected_chat(app).map(|c| c.id),
            ));
        }
        KeyCode::Char('n') => open_slash_prefill(app, "/new "),
        KeyCode::Char('i') | KeyCode::Enter => request_compose(app),
        _ => return false,
    }
    true
}

fn can_compose_selected(app: &App) -> bool {
    selected_chat(app).is_some_and(|c| c.can_send)
}

/// Open the composer only where core allows sending (`Chat::can_send`:
/// device chats, incoming channels, contact requests and missing keys are
/// read-only). Read-only chats still open their timeline for reading.
fn request_compose(app: &mut App) {
    match selected_chat(app) {
        Some(c) if c.can_send => app.focus = Focus::Compose,
        Some(_) => {
            app.status = "read-only chat — cannot send here".into();
            app.focus = Focus::Timeline;
        }
        None => {
            app.status = "no chat selected — press n or use /new <email> to start one".into();
        }
    }
}

/// Move the selected message row in the timeline (like the chat list).
fn move_msg_selection(app: &mut App, delta: isize) {
    let n = app.msgs.len();
    if n == 0 {
        app.msg_selected = None;
        return;
    }
    let cur = app.msg_selected.map(|i| i as isize).unwrap_or(n as isize);
    app.msg_selected = Some((cur + delta).clamp(0, n as isize - 1) as usize);
}

/// Attach the selected (or newest) message as a reply banner and open composer.
fn attach_reply_selected(app: &mut App) {
    if !can_compose_selected(app) {
        request_compose(app);
        return;
    }
    let idx = app
        .msg_selected
        .unwrap_or_else(|| app.msgs.len().saturating_sub(1));
    if let Some(m) = app.msgs.get(idx) {
        let preview: String = m
            .text
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(48)
            .collect();
        app.reply_to = Some(ReplyTarget {
            msg_id: m.id,
            from: m.from.clone(),
            preview,
        });
        app.mention_dismissed = true;
        request_compose(app);
    }
}

fn mention_candidates_for(app: &App) -> Vec<crate::mentions::Member> {
    if app.mention_dismissed || app.focus != Focus::Compose {
        return Vec::new();
    }
    let Some((_, q)) = crate::mentions::mention_query(&app.composer) else {
        return Vec::new();
    };
    crate::mentions::mention_candidates(&app.members, &q)
}

fn complete_mention(app: &mut App, candidates: &[crate::mentions::Member]) {
    if candidates.is_empty() {
        return;
    }
    let Some((start, _)) = crate::mentions::mention_query(&app.composer) else {
        return;
    };
    let idx = app.mention_sel.min(candidates.len() - 1);
    let token = crate::mentions::mention_token(&candidates[idx]);
    app.composer.replace_range(start.., &token);
    app.mention_sel = 0;
}

async fn run_receive_overlay(app: &mut App, term: &mut Term, client: &mut Client) -> Result<()> {
    match receive_overlay(term, client, &mut app.status).await? {
        ReceiveExit::Done(id) => {
            // Another profile now: nothing of the old one is on screen.
            app.account = Some(id);
            app.chats.clear();
            app.msgs.clear();
            app.chat_state = ListState::default();
            // Chat ids of the old profile mean nothing now.
            app.composer.clear();
            app.composer_chat = None;
            app.drafts.clear();
            app.reply_to = None;
            app.msg_selected = None;
            app.members.clear();
            app.members_chat = None;
            client.accounts.start_io().await;
            reload_chats_soft(app, client).await;
            reload_msgs_soft(app, client).await;
        }
        ReceiveExit::Back => {}
        ReceiveExit::Quit => app.quit = true,
    }
    Ok(())
}

fn clear_composer_draft(app: &mut App) {
    if let Some(prev) = app.composer_chat.take() {
        app.drafts.remove(&prev);
    }
    app.composer.clear();
    app.reply_to = None;
    app.mention_dismissed = false;
    app.slash_dismissed = true;
}

fn select_loaded_chat_by_id(app: &mut App, id: u32) {
    if let Some(pos) = app.chats.iter().position(|c| c.id == id) {
        sync_composer_chat(app);
        app.chat_state.select(Some(pos));
        sync_composer_chat(app);
        app.chat_gone = false;
    }
}

fn slash_candidates_for(app: &App) -> Vec<crate::slash::SlashCmd> {
    if app.slash_dismissed || app.focus != Focus::Compose {
        return Vec::new();
    }
    let Some(q) = crate::slash::slash_query(&app.composer) else {
        return Vec::new();
    };
    crate::slash::filter_commands(&q)
}

fn complete_slash(app: &mut App, items: &[crate::slash::SlashCmd]) {
    if items.is_empty() {
        return;
    }
    let idx = app.slash_sel.min(items.len() - 1);
    app.composer = crate::slash::completion_text(&items[idx]);
    app.slash_sel = 0;
}

/// Open the chat a `/new`, `/group` or `/join` command returned. Returns
/// false, with a status line, when it is not the selected chat afterwards: the
/// next message would then go to the previous chat.
async fn open_command_chat(
    app: &mut App,
    client: &Client,
    ctx: &deltachat::context::Context,
    id: u32,
) -> bool {
    clear_composer_draft(app);
    // There is no archive view here, so an archived chat has to come back.
    let _ = core_client::unarchive_chat(ctx, id).await;
    let _ = reload_chats(app, client).await;
    select_loaded_chat_by_id(app, id);
    let _ = reload_msgs(app, client).await;
    app.focus = Focus::Timeline;
    let opened = selected_chat(app).is_some_and(|c| c.id == id);
    if !opened {
        app.focus = Focus::Chats;
        app.status = "that chat is not in the list, so it was not opened".into();
    }
    opened
}

/// Run a local `/` command. Only `/say` and `/add` need a selected chat;
/// `/new`, `/group` and `/join` are how a fresh profile gets its first chat.
/// The composer draft is cleared on success and kept on failure so a typo or
/// bad invite link never eats the typed text.
async fn run_local_command(app: &mut App, client: &Client, cmd: crate::slash::LocalCmd) {
    use crate::slash::LocalCmd;
    match cmd {
        LocalCmd::Help => {
            app.show_help = true;
            app.focus = Focus::Timeline;
            clear_composer_draft(app);
        }
        LocalCmd::About => {
            app.requested_overlay = Some(TuiOverlayRequest::About);
            app.focus = Focus::Timeline;
            clear_composer_draft(app);
        }
        LocalCmd::Receive => {
            app.requested_overlay = Some(TuiOverlayRequest::ReceiveProfile);
            app.focus = Focus::Timeline;
            clear_composer_draft(app);
        }
        LocalCmd::Invite => {
            app.requested_overlay = Some(TuiOverlayRequest::InviteQr(
                selected_chat(app).map(|c| c.id),
            ));
            app.focus = Focus::Timeline;
            clear_composer_draft(app);
        }
        LocalCmd::Say { text } => {
            let Some(chat_id) = selected_chat(app).map(|c| c.id) else {
                app.status = "select a chat first for /say".into();
                return;
            };
            if !can_compose_selected(app) {
                app.status = "read-only chat — message not sent".into();
                return;
            }
            let Ok(ctx) = client.context(app.account) else {
                app.status = "no account context available".into();
                return;
            };
            app.pending_send = None;
            // /say honours an attached reply banner exactly like Enter does:
            // sending with reply_to = None silently dropped the quote the
            // user armed with `r`, and clear_composer_draft then ate the
            // banner without notice (#965).
            let reply_id = app.reply_to.as_ref().map(|r| r.msg_id);
            match core_client::send_reply(&ctx, chat_id, text, reply_id).await {
                Ok(id) => {
                    clear_composer_draft(app);
                    match core_client::send_outcome(&ctx, id).await {
                        Ok(SendOutcome::Delivered) => app.status = format!("sent message {id}"),
                        Ok(SendOutcome::Failed(e)) => {
                            app.status = format!(
                                "message {id} was not sent: {}",
                                crate::security::sanitize_line(&e)
                            );
                        }
                        _ => {
                            app.status = format!("message {id} queued, not sent yet");
                            app.pending_send = Some(id);
                        }
                    }
                    let _ = reload_msgs(app, client).await;
                    app.msg_selected = None;
                    app.scroll_up = 0;
                    app.focus = Focus::Timeline;
                }
                Err(e) => app.status = format!("send failed: {}", sanitize_line(&format!("{e:#}"))),
            }
        }
        LocalCmd::Attach { path, caption } => {
            let Some(chat_id) = selected_chat(app).map(|c| c.id) else {
                app.status = "select a chat first for /attach".into();
                return;
            };
            if !can_compose_selected(app) {
                app.status = "read-only chat — message not sent".into();
                return;
            }
            let Ok(ctx) = client.context(app.account) else {
                app.status = "no account context available".into();
                return;
            };
            app.pending_send = None;
            // Like /say, an armed reply banner rides along with the attachment.
            let reply_id = app.reply_to.as_ref().map(|r| r.msg_id);
            let caption = (!caption.is_empty()).then_some(caption);
            match core_client::send_file(&ctx, chat_id, Path::new(&path), caption, reply_id).await {
                Ok(id) => {
                    clear_composer_draft(app);
                    match core_client::send_outcome(&ctx, id).await {
                        Ok(SendOutcome::Delivered) => app.status = format!("sent message {id}"),
                        Ok(SendOutcome::Failed(e)) => {
                            app.status = format!(
                                "message {id} was not sent: {}",
                                crate::security::sanitize_line(&e)
                            );
                        }
                        _ => {
                            app.status = format!("message {id} queued, not sent yet");
                            app.pending_send = Some(id);
                        }
                    }
                    let _ = reload_msgs(app, client).await;
                    app.msg_selected = None;
                    app.scroll_up = 0;
                    app.focus = Focus::Timeline;
                }
                Err(e) => app.status = format!("send failed: {}", sanitize_line(&format!("{e:#}"))),
            }
        }
        LocalCmd::NewChat { addr, name } => {
            let Ok(ctx) = client.context(app.account) else {
                app.status = "no account context available".into();
                return;
            };
            let upper = addr.to_ascii_uppercase();
            let is_invite = addr.starts_with("http://")
                || addr.starts_with("https://")
                || upper.starts_with("OPENPGP4FPR:");
            let opened = if is_invite {
                core_client::join_invite_link(&ctx, &addr).await
            } else {
                core_client::start_chat_by_addr(&ctx, &addr, &name).await
            };
            match opened {
                Ok(id) => {
                    if !open_command_chat(app, client, &ctx, id).await {
                        return;
                    }
                    let writable = app
                        .chats
                        .iter()
                        .find(|c| c.id == id)
                        .map(|c| c.can_send)
                        .unwrap_or(false);
                    app.status = if writable {
                        format!("chat open: {}", sanitize_line(&addr))
                    } else {
                        format!(
                            "chat opened; {} has no key yet — share invite QR (I) or use their invite link",
                            sanitize_line(&addr)
                        )
                    };
                }
                Err(e) => {
                    app.status =
                        format!("could not start chat: {}", sanitize_line(&format!("{e:#}")))
                }
            }
        }
        LocalCmd::NewGroup { name } => {
            let Ok(ctx) = client.context(app.account) else {
                app.status = "no account context available".into();
                return;
            };
            match core_client::new_group(&ctx, &name).await {
                Ok(id) => {
                    if !open_command_chat(app, client, &ctx, id).await {
                        return;
                    }
                    app.status = "created group — add with /add <email> or I for invite QR".into();
                }
                Err(e) => {
                    app.status = format!(
                        "could not create group: {}",
                        sanitize_line(&format!("{e:#}"))
                    )
                }
            }
        }
        LocalCmd::AddMember { addr } => {
            let Some(chat_id) = selected_chat(app).map(|c| c.id) else {
                app.status = "select a chat first for /add".into();
                return;
            };
            let Ok(ctx) = client.context(app.account) else {
                app.status = "no account context available".into();
                return;
            };
            match core_client::add_member_to_chat(&ctx, chat_id, &addr).await {
                Ok(()) => {
                    clear_composer_draft(app);
                    app.members_chat = None;
                    let _ = reload_msgs(app, client).await;
                    app.status = format!("added {}", sanitize_line(&addr));
                    app.focus = Focus::Timeline;
                }
                Err(e) => {
                    app.status = format!("add member failed: {}", sanitize_line(&format!("{e:#}")))
                }
            }
        }
        LocalCmd::Join { code } => {
            let Ok(ctx) = client.context(app.account) else {
                app.status = "no account context available".into();
                return;
            };
            match core_client::join_invite_link(&ctx, &code).await {
                Ok(id) => {
                    ctx.start_io().await;
                    if !open_command_chat(app, client, &ctx, id).await {
                        return;
                    }
                    app.status = "joined via invite (key exchange finishes in background)".into();
                }
                Err(e) => {
                    app.status = format!(
                        "could not join invite: {}",
                        sanitize_line(&format!("{e:#}"))
                    )
                }
            }
        }
    }
}

async fn handle_key(
    app: &mut App,
    client: &Client,
    key: KeyEvent,
    update_tx: &tokio::sync::mpsc::UnboundedSender<UpdateMsg>,
    #[cfg(feature = "graphics")] gfx: Option<&crate::graphics::Graphics>,
) -> Result<()> {
    if key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c') {
        app.quit = true;
        return Ok(());
    }
    if app.preview.is_some() {
        match key.code {
            KeyCode::Char('q') => app.quit = true,
            KeyCode::Char('?') => {
                app.preview = None;
                app.show_help = true;
            }
            _ => app.preview = None,
        }
        return Ok(());
    }
    if app.show_help {
        // Any key closes the help overlay.
        app.show_help = false;
        return Ok(());
    }
    if app.update_modal.is_some() {
        handle_update_key(app, key.code, update_tx);
        return Ok(());
    }
    if app.chat_gone {
        if key.code == KeyCode::Esc {
            app.chat_gone = false;
            app.status.clear();
        } else {
            app.status = CHAT_GONE_COMPOSING.into();
        }
        return Ok(());
    }
    if app.focus == Focus::Compose {
        // Mention suggestion list takes keys before Enter-to-send (docs/mentions.md).
        let candidates = mention_candidates_for(app);
        if !candidates.is_empty() {
            match key.code {
                KeyCode::Down => {
                    app.mention_sel = (app.mention_sel + 1) % candidates.len();
                    return Ok(());
                }
                KeyCode::Up => {
                    app.mention_sel = (app.mention_sel + candidates.len() - 1) % candidates.len();
                    return Ok(());
                }
                KeyCode::Tab | KeyCode::Enter => {
                    complete_mention(app, &candidates);
                    return Ok(());
                }
                KeyCode::Esc => {
                    app.mention_dismissed = true;
                    return Ok(());
                }
                _ => {}
            }
        }
        // `/` command menu takes keys after the mention picker and before send.
        let slash_items = slash_candidates_for(app);
        if !slash_items.is_empty() {
            match key.code {
                KeyCode::Down => {
                    app.slash_sel = (app.slash_sel + 1) % slash_items.len();
                    return Ok(());
                }
                KeyCode::Up => {
                    app.slash_sel = (app.slash_sel + slash_items.len() - 1) % slash_items.len();
                    return Ok(());
                }
                KeyCode::Tab | KeyCode::Enter => {
                    complete_slash(app, &slash_items);
                    return Ok(());
                }
                KeyCode::Esc => {
                    app.slash_dismissed = true;
                    return Ok(());
                }
                _ => {}
            }
        }
        match key.code {
            KeyCode::Esc => {
                // Esc cancels an attached reply first; a second Esc leaves the composer.
                if app.reply_to.take().is_none() {
                    app.focus = Focus::Timeline;
                }
            }
            KeyCode::Enter => {
                // A multi-line paste is message text even when its first line
                // parses as a command: `/add a@b\n<long note>` must not
                // perform the membership add from the paste's first token nor
                // discard the rest of the paste (#964). Typed input never
                // contains newlines — Enter sends instead of inserting one.
                if !app.composer.contains('\n') {
                    if let Some(parsed) = crate::slash::parse_local_command(&app.composer) {
                        match parsed {
                            Ok(cmd) => run_local_command(app, client, cmd).await,
                            Err(msg) => app.status = msg,
                        }
                        return Ok(());
                    }
                }
                if !can_compose_selected(app) {
                    app.status = "read-only chat — message not sent".into();
                    app.focus = Focus::Timeline;
                    app.reply_to = None;
                    return Ok(());
                }
                sync_composer_chat(app);
                let text = std::mem::take(&mut app.composer);
                let reply_target = app.reply_to.take();
                if !text.trim().is_empty() {
                    let reply_id = reply_target.as_ref().map(|r| r.msg_id);
                    app.mention_dismissed = false;
                    match (
                        selected_chat(app).map(|c| c.id),
                        client.context(app.account),
                    ) {
                        (Some(chat), Ok(ctx)) => {
                            app.pending_send = None;
                            match core_client::send_reply(&ctx, chat, text.clone(), reply_id).await
                            {
                                // Queued is not sent: say so until the relay accepts it.
                                Ok(id) => {
                                    match core_client::send_outcome(&ctx, id).await {
                                        Ok(SendOutcome::Delivered) => {
                                            app.status = format!("sent message {id}");
                                        }
                                        Ok(SendOutcome::Failed(e)) => {
                                            app.status = format!(
                                                "message {id} was not sent: {}",
                                                sanitize_line(&e)
                                            );
                                        }
                                        _ => {
                                            app.status =
                                                format!("message {id} queued, not sent yet");
                                            app.pending_send = Some(id);
                                        }
                                    }
                                    reload_msgs_soft(app, client).await;
                                    app.msg_selected = None;
                                    app.scroll_up = 0;
                                    app.focus = Focus::Timeline;
                                }
                                Err(e) => {
                                    app.status = format!(
                                        "send failed: {}",
                                        sanitize_line(&format!("{e:#}"))
                                    );
                                    app.composer = text;
                                    app.reply_to = reply_target;
                                }
                            }
                        }
                        _ => {
                            app.status = "no account context available — message not sent".into();
                            app.composer = text;
                            app.reply_to = reply_target;
                        }
                    }
                } else {
                    app.focus = Focus::Timeline;
                }
            }
            KeyCode::Backspace => {
                app.composer.pop();
                app.mention_sel = 0;
                app.mention_dismissed = false;
                app.slash_sel = 0;
                app.slash_dismissed = false;
            }
            KeyCode::Char(c) if !c.is_control() && types_text(&key) => {
                app.composer.push(c);
                app.mention_sel = 0;
                app.mention_dismissed = false;
                app.slash_sel = 0;
                app.slash_dismissed = false;
            }
            _ => {}
        }
        return Ok(());
    }

    // `r`, `R`, and `Ctrl+R` attach the selected message as a reply.
    if app.focus == Focus::Timeline
        && matches!(key.code, KeyCode::Char('r') | KeyCode::Char('R'))
        && !key.modifiers.contains(KeyModifiers::ALT)
    {
        attach_reply_selected(app);
        return Ok(());
    }

    if view_key(app, key.code) {
        return Ok(());
    }
    // History paging for keyboards without PgUp: Ctrl+up older, Ctrl+down newer.
    if app.focus != Focus::Chats && key.modifiers.contains(KeyModifiers::CONTROL) {
        if key.code == KeyCode::Up {
            if load_older_soft(app, client).await {
                app.scroll_up += 10;
            }
            return Ok(());
        }
        if key.code == KeyCode::Down {
            app.scroll_up = app.scroll_up.saturating_sub(10);
            return Ok(());
        }
    }
    match key.code {
        KeyCode::Down | KeyCode::Char('j') => match app.focus {
            Focus::Chats => {
                let n = app.chats.len();
                if n > 0 {
                    let i = app
                        .chat_state
                        .selected()
                        .map(|i| (i + 1).min(n - 1))
                        .unwrap_or(0);
                    app.chat_state.select(Some(i));
                    app.msgs.clear();
                    app.scroll_up = 0;
                    reload_msgs_soft(app, client).await;
                }
            }
            _ => move_msg_selection(app, 1),
        },
        KeyCode::Up | KeyCode::Char('k') => match app.focus {
            Focus::Chats => {
                if !app.chats.is_empty() {
                    let i = app.chat_state.selected().unwrap_or(0).saturating_sub(1);
                    app.chat_state.select(Some(i));
                    app.msgs.clear();
                    app.scroll_up = 0;
                    reload_msgs_soft(app, client).await;
                }
            }
            _ => move_msg_selection(app, -1),
        },
        KeyCode::PageUp => {
            if app.focus != Focus::Chats && load_older_soft(app, client).await {
                app.scroll_up += 10;
            }
        }
        KeyCode::Char('g') | KeyCode::Home => {
            if app.focus == Focus::Chats {
                if !app.chats.is_empty() {
                    app.chat_state.select(Some(0));
                    app.msgs.clear();
                    reload_msgs_soft(app, client).await;
                }
            } else if load_older_soft(app, client).await {
                app.msg_selected = Some(0);
            }
        }
        KeyCode::Char('G') | KeyCode::End => {
            if app.focus == Focus::Chats {
                if !app.chats.is_empty() {
                    app.chat_state.select(Some(app.chats.len() - 1));
                    app.msgs.clear();
                    reload_msgs_soft(app, client).await;
                }
            } else {
                app.msg_selected = app.msgs.len().checked_sub(1);
                app.scroll_up = 0;
            }
        }
        KeyCode::Char('p') => {
            preview(
                app,
                client,
                #[cfg(feature = "graphics")]
                gfx,
            )
            .await;
        }
        _ => {}
    }
    Ok(())
}

/// Preview the newest image in the open chat. Always explicit (`p`):
/// nothing is decoded or shown automatically, so contact-request and
/// unverified chats never auto-preview.
/// Pick the message to preview on `p`: the selected message if it is an image,
/// otherwise the newest image in the loaded timeline.
fn select_preview_message(app: &App) -> Option<&MsgRow> {
    app.msg_selected
        .and_then(|idx| app.msgs.get(idx))
        .filter(|m| m.is_image)
        .or_else(|| app.msgs.iter().rev().find(|m| m.is_image))
}

async fn preview(
    app: &mut App,
    client: &Client,
    #[cfg(feature = "graphics")] gfx: Option<&crate::graphics::Graphics>,
) {
    let Some(msg) = select_preview_message(app) else {
        app.status = "no image in view".into();
        return;
    };
    let placeholder = msg.attachment.clone().unwrap_or_else(|| "[image]".into());
    let ctx = client.context(app.account);
    let request = match (selected_chat(app).map(|c| c.id), &ctx) {
        (Some(chat), Ok(ctx)) => core_client::is_contact_request(ctx, chat).await,
        _ => true,
    };
    #[cfg(feature = "graphics")]
    if let (true, Some(g), Some(path), Ok(ctx)) =
        (app.graphics_on, gfx, msg.image_path.as_deref(), &ctx)
    {
        let image = deltachat::blob::open_blob(ctx, path).and_then(crate::graphics::decode_bounded);
        app.preview = Some(match image {
            Ok(img) => Preview::Image(Box::new(g.prepare(img))),
            Err(e) => Preview::Text(format!(
                "{placeholder}\n{}",
                crate::security::sanitize_line(&format!("{e:#}"))
            )),
        });
        return;
    }
    let _ = (app.graphics_on, request);
    app.preview = Some(Preview::Text(placeholder));
}

/// Rows the composer text takes once wrapped to `width` columns.
fn composer_rows(text: &str, width: u16) -> usize {
    let base = Paragraph::new(text.to_string())
        .wrap(Wrap { trim: false })
        .line_count(width)
        .max(1);
    if text.ends_with('\n') {
        base + 1
    } else {
        base
    }
}

/// Visual `(col, row)` of the cursor at the end of `text` when wrapped to `width` columns.
fn composer_cursor_pos(text: &str, width: u16) -> (u16, usize) {
    let w = width.max(1);
    if text.is_empty() {
        return (0, 0);
    }
    let mut prefix_rows = 0usize;
    let mut parts = text.split('\n').peekable();
    let mut last = "";
    while let Some(part) = parts.next() {
        if parts.peek().is_some() {
            prefix_rows += if part.is_empty() {
                1
            } else {
                Paragraph::new(part)
                    .wrap(Wrap { trim: false })
                    .line_count(w)
                    .max(1)
            };
        } else {
            last = part;
        }
    }
    if last.is_empty() {
        return (0, prefix_rows);
    }
    let actual_rows = Paragraph::new(last)
        .wrap(Wrap { trim: false })
        .line_count(w)
        .max(1);
    let sentinel = if !last.contains('\u{e000}') {
        '\u{e000}'
    } else {
        '\u{e001}'
    };
    let sentinel_str = sentinel.to_string();
    let buf_h = (actual_rows + 1).min(u16::MAX as usize) as u16;
    let mut buf = ratatui::buffer::Buffer::empty(Rect::new(0, 0, w, buf_h));
    Paragraph::new(format!("{last}{sentinel}"))
        .wrap(Wrap { trim: false })
        .render(Rect::new(0, 0, w, buf_h), &mut buf);
    for row in 0..buf_h {
        for col in 0..w {
            if buf[(col, row)].symbol() == sentinel_str {
                if row as usize >= actual_rows {
                    return (w.saturating_sub(1), prefix_rows + actual_rows - 1);
                }
                return (col, prefix_rows + row as usize);
            }
        }
    }
    (w.saturating_sub(1), prefix_rows + actual_rows - 1)
}

/// Wrap `text` into lines whose display width is at most `max_w` columns,
/// preferring word boundaries and breaking over-wide tokens cleanly.
fn wrap_text(text: &str, max_w: usize) -> Vec<String> {
    let max_w = max_w.max(1);
    if text.is_empty() {
        return vec![String::new()];
    }
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_w = 0usize;

    let push_long_token =
        |tok: &str, out: &mut Vec<String>, cur: &mut String, cur_w: &mut usize| {
            for (i, ch) in tok.char_indices() {
                // Measure a borrowed &str slice of this char — no String alloc.
                let cw = Span::raw(&tok[i..i + ch.len_utf8()]).width();
                if *cur_w > 0 && *cur_w + cw > max_w {
                    out.push(std::mem::take(cur));
                    *cur_w = 0;
                }
                cur.push(ch);
                *cur_w += cw;
            }
        };

    for (wi, word) in text.split(' ').enumerate() {
        let word_w = Span::raw(word).width();
        if wi == 0 {
            if word_w <= max_w {
                cur.push_str(word);
                cur_w = word_w;
            } else {
                push_long_token(word, &mut out, &mut cur, &mut cur_w);
            }
        } else if cur_w + 1 + word_w <= max_w {
            cur.push(' ');
            cur.push_str(word);
            cur_w += 1 + word_w;
        } else {
            out.push(std::mem::take(&mut cur));
            cur_w = 0;
            if word_w <= max_w {
                cur.push_str(word);
                cur_w = word_w;
            } else {
                push_long_token(word, &mut out, &mut cur, &mut cur_w);
            }
        }
    }
    out.push(cur);
    out
}

fn wrap_prefixed(text: &str, prefix: &str, width: u16, style: Option<Style>) -> Vec<Line<'static>> {
    let prefix_w = Span::raw(prefix).width();
    let content_w = (width as usize).saturating_sub(prefix_w).max(1);
    wrap_text(text, content_w)
        .into_iter()
        .map(|chunk| {
            let s = format!("{prefix}{chunk}");
            match style {
                Some(st) => Line::from(Span::styled(s, st)),
                None => Line::from(s),
            }
        })
        .collect()
}

/// Truncate `text` to at most `max_width` terminal columns, appending `…` when truncated.
fn truncate_ellipsis(text: &str, max_width: u16) -> String {
    let max_w = max_width as usize;
    if max_w == 0 {
        return String::new();
    }
    if Span::raw(text).width() <= max_w {
        return text.to_string();
    }
    if max_w == 1 {
        return "\u{2026}".to_string();
    }
    let limit = max_w - 1;
    let mut out = String::new();
    let mut used = 0usize;
    for (i, ch) in text.char_indices() {
        let cw = Span::raw(&text[i..i + ch.len_utf8()]).width();
        if used + cw > limit {
            break;
        }
        out.push(ch);
        used += cw;
    }
    out.push('\u{2026}');
    out
}

fn msg_lines(m: &MsgRow, width: u16) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    let secs = m.timestamp.rem_euclid(86_400);
    lines.push(Line::from(vec![
        Span::styled(m.from.clone(), theme_base().add_modifier(Modifier::BOLD)),
        Span::raw(format!(
            "  {:02}:{:02}  {}",
            secs / 3600,
            (secs % 3600) / 60,
            m.mention
                .clone()
                .unwrap_or_else(|| format!("#{} ", m.id))
                .trim_end()
        )),
    ]));
    if let Some(q) = &m.quote {
        let first = q.lines().next().unwrap_or("");
        let snippet: String = first.chars().take(80).collect();
        lines.extend(wrap_prefixed(
            &snippet,
            "  \u{2502} ",
            width,
            Some(theme_dim()),
        ));
    }
    if let Some(a) = &m.attachment {
        let mut att = wrap_prefixed(a, "  ", width, None);
        let mut placed = false;
        if m.is_image {
            const CUE: &str = " (p to preview)";
            let cue_w = Span::raw(CUE).width();
            if let Some(last) = att.last_mut() {
                let used: usize = last.spans.iter().map(|s| s.width()).sum();
                if used + cue_w <= width as usize {
                    last.spans.push(Span::styled(CUE, theme_dim()));
                    placed = true;
                }
            }
            if !placed {
                att.push(Line::from(Span::styled(
                    "  (p to preview)".to_string(),
                    theme_dim(),
                )));
            }
        }
        lines.extend(att);
    }
    for l in m.text.lines() {
        lines.extend(wrap_prefixed(l, "  ", width, None));
    }
    lines.push(Line::default());
    lines
}

struct WrapCacheEntry {
    meta_hash: u64,
    text: String,
    rows: usize,
}

const WRAP_CACHE_MAX_ENTRIES: usize = 4096;

/// Wrapped row counts per message at `width` (already `.max(1)`), memoized by
/// `(id, width)` with a hash of short metadata fields and exact `text` memcmp
/// (never SipHash-hashing full `m.text` on every draw). When full, prunes ids
/// no longer in `msgs` and evicts single entries — never whole-map `clear()`,
/// so paging past 4096 messages never re-wraps everything on every frame.
/// Wrapping never joins adjacent logical lines, so per-message counts sum to
/// the full paragraph's `line_count`.
fn msg_row_counts(
    cache: &mut HashMap<(u32, u16), WrapCacheEntry>,
    msgs: &[MsgRow],
    width: u16,
) -> Vec<usize> {
    use std::hash::{Hash, Hasher};
    let w = width.max(1);
    if cache.len() > WRAP_CACHE_MAX_ENTRIES {
        let live: std::collections::HashSet<u32> = msgs.iter().map(|m| m.id).collect();
        cache.retain(|(id, _), _| live.contains(id));
    }
    msgs.iter()
        .map(|m| {
            let key = (m.id, w);
            let mut meta_hasher = std::collections::hash_map::DefaultHasher::new();
            (
                &m.timestamp,
                &m.from,
                &m.mention,
                &m.quote,
                &m.attachment,
                &m.is_image,
            )
                .hash(&mut meta_hasher);
            let meta_hash = meta_hasher.finish();
            if let Some(e) = cache
                .get(&key)
                .filter(|e| e.meta_hash == meta_hash && e.text.as_str() == m.text.as_str())
            {
                return e.rows;
            }
            let n = Paragraph::new(msg_lines(m, w))
                .wrap(Wrap { trim: false })
                .line_count(w);
            if cache.len() >= WRAP_CACHE_MAX_ENTRIES {
                // Per-entry eviction of one key; never wipe all 4096 cached rows.
                if let Some(victim) = cache.keys().next().copied() {
                    cache.remove(&victim);
                }
            }
            cache.insert(
                key,
                WrapCacheEntry {
                    meta_hash,
                    text: m.text.clone(),
                    rows: n,
                },
            );
            n
        })
        .collect()
}

const MENTION_VISIBLE: usize = 5;

fn mention_window(sel: usize, count: usize) -> usize {
    let visible = count.min(MENTION_VISIBLE);
    if count <= MENTION_VISIBLE || sel < visible {
        0
    } else {
        (sel + 1 - visible).min(count - visible)
    }
}

const MENTION_POPUP_WIDTH: u16 = 44;
const SLASH_POPUP_WIDTH: u16 = 58;

fn popup_above_composer(area: Rect, areas: &TuiAreas, count: usize, width: u16) -> Rect {
    let visible = count.min(MENTION_VISIBLE);
    let w = area.width.min(width);
    let x = area.x + (area.width.saturating_sub(w)) / 2;
    let wanted_h = (visible as u16) + 2;
    let room_above = areas.composer.y.saturating_sub(areas.chat_outer.y + 1);
    let h = if room_above >= wanted_h {
        wanted_h
    } else {
        wanted_h.min(area.height)
    };
    let y = if room_above >= wanted_h {
        areas.composer.y.saturating_sub(h)
    } else {
        area.y + (area.height.saturating_sub(h)) / 2
    };
    Rect {
        x,
        y,
        width: w,
        height: h,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum PopupClick {
    Complete(usize),
    Consume,
    Dismiss,
    Pass,
}

fn popup_click(
    area: Rect,
    areas: &TuiAreas,
    width: u16,
    count: usize,
    cur_sel: usize,
    ev: &MouseEvent,
) -> PopupClick {
    if count == 0 || !matches!(ev.kind, MouseEventKind::Down(MouseButton::Left)) {
        return PopupClick::Pass;
    }
    let rect = popup_above_composer(area, areas, count, width);
    if !rect_has(rect, ev.column, ev.row) {
        return PopupClick::Dismiss;
    }
    let sel = cur_sel.min(count - 1);
    let start = mention_window(sel, count);
    let visible = (count - start).min(MENTION_VISIBLE) as u16;
    let inner_y = rect.y + 1;
    if ev.row >= inner_y && ev.row < inner_y + visible {
        let idx = start + (ev.row - inner_y) as usize;
        if idx < count {
            return PopupClick::Complete(idx);
        }
    }
    PopupClick::Consume
}

fn draw_mention_popup(
    f: &mut ratatui::Frame,
    candidates: &[crate::mentions::Member],
    sel: usize,
    rect: Rect,
) {
    Clear.render(rect, f.buffer_mut());
    let sel = sel.min(candidates.len().saturating_sub(1));
    let start = mention_window(sel, candidates.len());
    let end = (start + MENTION_VISIBLE).min(candidates.len());
    let lines: Vec<Line> = candidates[start..end]
        .iter()
        .map(|m| {
            Line::from(vec![
                Span::raw(format!(" {}", m.name)),
                Span::styled(format!("  {}", m.code), Style::default().fg(TEXT_DIM)),
            ])
        })
        .collect();
    let inner = Rect {
        x: rect.x + 1,
        y: rect.y + 1,
        width: rect.width.saturating_sub(2),
        height: rect.height.saturating_sub(2),
    };
    f.render_widget(
        Paragraph::new(lines).style(theme_base()).block(
            Block::default()
                .borders(Borders::ALL)
                .title(" Mention (↑↓ Tab/Enter, Esc) ")
                .style(theme_base())
                .border_style(theme_focus_border()),
        ),
        rect,
    );
    if sel >= start && sel < end && inner.height > 0 {
        f.buffer_mut().set_style(
            Rect::new(inner.x, inner.y + (sel - start) as u16, inner.width, 1),
            theme_selected(),
        );
    }
}

// ---------------------------------------------------------------------------
// Receive a profile from another device: QR, or LAN tap with a 6-digit code
// ---------------------------------------------------------------------------

/// How the receive overlay was left.
enum ReceiveExit {
    /// A profile arrived and is now the open account.
    Done(u32),
    /// Back to wherever the overlay was opened. `status` says why, if it
    /// did not simply get cancelled.
    Back,
    /// Ctrl+C: leave the TUI.
    Quit,
}

/// What a key press means in the receive overlay.
#[derive(Debug, PartialEq, Eq)]
enum ReceiveKey {
    /// Approve the 6-digit code that is waiting for an answer.
    Confirm,
    /// Reject it.
    Reject,
    /// Stop waiting and go back.
    Back,
    /// Leave the TUI.
    Quit,
}

/// `tap_pending`: a 6-digit code is waiting for the user's answer. Every
/// other key is ignored then, so a stray key neither approves nor leaves.
fn receive_key(
    ev: Option<Result<Event, io::Error>>,
    tap_pending: bool,
) -> Result<Option<ReceiveKey>> {
    let key = match ev {
        Some(Ok(Event::Key(key))) if key.kind != KeyEventKind::Release => key,
        Some(Ok(_)) => return Ok(None),
        Some(Err(e)) => return Err(e.into()),
        None => return Ok(Some(ReceiveKey::Quit)),
    };
    let ctrl_c = key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c');
    Ok(Some(if ctrl_c {
        ReceiveKey::Quit
    } else if tap_pending {
        match key.code {
            KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => ReceiveKey::Confirm,
            KeyCode::Char('n') | KeyCode::Char('N') | KeyCode::Esc => ReceiveKey::Reject,
            _ => return Ok(None),
        }
    } else {
        match key.code {
            KeyCode::Esc | KeyCode::Char('q') => ReceiveKey::Back,
            _ => return Ok(None),
        }
    }))
}

/// Shows the QR and waits for a phone: a QR scan, or a LAN tap whose 6-digit
/// code the user confirms here. Unless a profile arrives, the waiting
/// account is removed again before this returns.
async fn receive_overlay(
    term: &mut Term,
    client: &mut Client,
    status: &mut String,
) -> Result<ReceiveExit> {
    let mut sess = match ReceiveSession::start(client, None, false).await {
        Ok(sess) => sess,
        Err(e) => {
            *status = format!("receive error: {}", sanitize_line(&format!("{e:#}")));
            return Ok(ReceiveExit::Back);
        }
    };
    let mut ui = ReceiveUi {
        qr_blocks: sess.qr_blocks.clone(),
        device_name: sess.device_name.clone(),
        lan_active: sess.lan_active,
        pending_tap: None,
        confirmed_tap: None,
        progress_permille: None,
        note: String::new(),
    };
    let mut input = EventStream::new();
    let mut active_tap: Option<IncomingTap> = None;

    let outcome = loop {
        if let Err(e) = term.draw(|f| draw_receive_overlay(f, &ui)) {
            sess.cancel(client).await;
            return Err(e.into());
        }
        // The select's other branches still borrow what an action changes,
        // so its arms only record what happened.
        let mut key = None;
        let mut key_error = None;
        let mut new_tap = None;
        let mut tap_gone = false;
        let mut tap_closed = false;
        let mut finished: Option<anyhow::Result<()>> = None;
        let mut lan_change: Option<bool> = None;
        let mut lan_closed = false;
        {
            let (acceptor, taps, events) = (&mut sess.acceptor, &mut sess.tap_rx, &sess.events);
            let lan_stopped = &mut sess.lan_stopped;
            tokio::select! {
                biased;
                ev = input.next() => match receive_key(ev, active_tap.is_some()) {
                    Ok(pressed) => key = pressed,
                    Err(e) => key_error = Some(e),
                },
                res = async {
                    match acceptor.as_mut() {
                        Some(acceptor) => acceptor.await,
                        None => std::future::pending().await,
                    }
                } => finished = Some(res),
                tap = async {
                    match (active_tap.is_none(), taps.as_mut()) {
                        (true, Some(taps)) => taps.recv().await,
                        _ => std::future::pending().await,
                    }
                } => match tap {
                    Some(t) => new_tap = Some(t),
                    None => tap_closed = true,
                },
                _ = async {
                    match active_tap.as_ref() {
                        Some(tap) => tap.remote_cancelled.cancelled().await,
                        None => std::future::pending().await,
                    }
                } => tap_gone = true,
                ev = events.recv() => {
                    if let Some(ev) = ev {
                        if let EventType::ImexProgress(p) = ev.typ {
                            if p > 0 && p < 1000 {
                                ui.progress_permille = Some(p);
                            }
                        }
                    }
                }
                change = async {
                    match lan_stopped.as_mut() {
                        Some(rx) => {
                            if rx.changed().await.is_err() {
                                None
                            } else {
                                Some(*rx.borrow())
                            }
                        }
                        None => std::future::pending::<Option<bool>>().await,
                    }
                } => match change {
                    Some(v) => lan_change = Some(v),
                    None => lan_closed = true,
                },
            }
        }
        if tap_closed {
            sess.tap_rx = None;
        }
        if lan_closed {
            sess.lan_stopped = None;
        }
        if let Some(paused) = lan_change {
            // Stay subscribed across pause -> auto-resume transitions.
            ui.lan_active = !paused && sess.lan_beacons_live;
            ui.note = if paused {
                velta_transfer::LAN_STOPPED_TOO_MANY_ABANDONED.into()
            } else {
                velta_transfer::LAN_RESUMED_AFTER_PAUSE.into()
            };
        }
        if tap_gone {
            if let Some(tap) = active_tap.take() {
                // Dropping a tap answers "no".
                drop(tap);
                ui.pending_tap = None;
                ui.confirmed_tap = None;
                ui.note = "Sender cancelled. Still waiting...".into();
            }
        }
        if let Some(tap) = new_tap.take() {
            ui.confirmed_tap = None;
            ui.pending_tap = Some((sanitize_line(&tap.sender_name), sanitize_line(&tap.sas)));
            ui.note.clear();
            active_tap = Some(tap);
        }
        // The terminal is gone: nothing can be confirmed any more.
        if let Some(e) = key_error.take() {
            sess.cancel(client).await;
            return Err(e);
        }
        match key.take() {
            Some(ReceiveKey::Confirm) => {
                if let Some(tap) = active_tap.take() {
                    tap.respond(true);
                    ui.confirmed_tap = ui.pending_tap.take();
                    ui.note.clear();
                }
            }
            Some(ReceiveKey::Reject) => {
                if let Some(tap) = active_tap.take() {
                    tap.respond(false);
                    ui.confirmed_tap = None;
                    ui.pending_tap = None;
                    ui.note = "Rejected. Still waiting...".into();
                }
            }
            Some(ReceiveKey::Back) => {
                status.clear();
                sess.cancel(client).await;
                return Ok(ReceiveExit::Back);
            }
            Some(ReceiveKey::Quit) => {
                sess.cancel(client).await;
                return Ok(ReceiveExit::Quit);
            }
            None => {}
        }
        if let Some(res) = finished.take() {
            break res;
        }
    };

    if let Some(tap) = active_tap.take() {
        tap.respond(false);
    }
    match outcome {
        Ok(()) => match sess.finish_success(client).await {
            Ok(imported) => {
                status.clear();
                Ok(ReceiveExit::Done(imported.id))
            }
            Err(e) => {
                *status = format!("transfer error: {}", sanitize_line(&format!("{e:#}")));
                Ok(ReceiveExit::Back)
            }
        },
        Err(e) => {
            sess.cancel(client).await;
            *status = format!("transfer failed: {}", sanitize_line(&format!("{e:#}")));
            Ok(ReceiveExit::Back)
        }
    }
}

fn draw_receive_overlay(f: &mut ratatui::Frame, ui: &ReceiveUi) {
    let area = f.area();
    if too_small(area) {
        draw_too_small(f);
        return;
    }
    f.render_widget(Block::default().style(theme_base()), area);
    // The full title needs about 46 columns; narrower terminals get a short one.
    let title = if area.width < 48 {
        " Receive profile (Esc) "
    } else {
        " Transfer profile from another device (Esc) "
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .padding(Padding::horizontal(1))
        .title(title)
        .style(theme_base())
        .border_style(theme_focus_border());
    let inner = block.inner(area);
    f.render_widget(block, area);

    if ui.pending_tap.is_none() && ui.confirmed_tap.is_none() && ui.progress_permille.is_none() {
        draw_receive_qr(f, ui, inner);
        return;
    }

    let mut lines: Vec<Line> = Vec::new();
    if let Some((sender, pin)) = &ui.pending_tap {
        lines.push(Line::from(Span::styled(
            "────────────────────────────────────────",
            theme_focus_border(),
        )));
        lines.push(Line::from(vec![
            Span::styled("6-digit code:  ", theme_base().add_modifier(Modifier::BOLD)),
            Span::styled(format!(" {pin} "), theme_selected()),
        ]));
        lines.push(Line::from(format!(
            "From {sender} — compare this code on BOTH screens."
        )));
        lines.push(Line::from(
            "Press [Y] / [Enter] HERE to approve, then confirm on the sender. ([N]/[Esc] rejects)",
        ));
        lines.push(Line::from(Span::styled(
            "Keep this terminal open until it finishes.",
            theme_base().add_modifier(Modifier::BOLD),
        )));
        lines.push(Line::from(Span::styled(
            "────────────────────────────────────────",
            theme_focus_border(),
        )));
    } else if let Some(p) = ui.progress_permille {
        let pct = p / 10;
        lines.push(Line::from(Span::styled(
            format!("Receiving profile — please wait: {pct}%"),
            theme_base().add_modifier(Modifier::BOLD),
        )));
        lines.push(Line::from(
            "Keep this terminal and the sending device open until the transfer finishes.",
        ));
    } else if let Some((sender, pin)) = &ui.confirmed_tap {
        lines.push(Line::from(vec![
            Span::styled("6-digit code:  ", theme_base().add_modifier(Modifier::BOLD)),
            Span::styled(format!(" {pin} "), theme_selected()),
        ]));
        lines.push(Line::from(Span::styled(
            format!("Confirmed here — waiting for {sender} to finish sending."),
            theme_base().add_modifier(Modifier::BOLD),
        )));
        lines.push(Line::from(
            "Keep this terminal open until the profile arrives.",
        ));
    }
    if !ui.note.is_empty() {
        lines.push(Line::from(""));
        lines.push(Line::from(Span::styled(ui.note.clone(), theme_dim())));
    }
    f.render_widget(
        Paragraph::new(lines)
            .style(theme_base())
            .wrap(Wrap { trim: false }),
        inner,
    );
}

fn qr_block_size(qr_blocks: &str) -> (u16, usize) {
    let w = qr_blocks
        .lines()
        .map(|l| l.chars().count())
        .max()
        .unwrap_or(0);
    (w.min(u16::MAX as usize) as u16, qr_blocks.lines().count())
}

/// Render a QR code alongside or above instructions. Prefers side-by-side
/// `[QR | Instructions]` when `inner.width >= qr_w + 32` so 80x24 terminals
/// fit cleanly without falling back to "too small".
fn draw_qr_with_text(
    f: &mut ratatui::Frame,
    qr_blocks: &str,
    text: Vec<Line<'static>>,
    inner: ratatui::layout::Rect,
) -> bool {
    let (qr_w, qr_h) = qr_block_size(qr_blocks);
    let qr_style = Style::default().fg(TEXT).bg(BG_CHAT);
    let qr_lines: Vec<Line> = qr_blocks
        .lines()
        .map(|l| Line::from(Span::styled(l.to_string(), qr_style)))
        .collect();

    if inner.width >= qr_w.saturating_add(32) {
        let parts = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([
                Constraint::Length(qr_w.saturating_add(2)),
                Constraint::Min(0),
            ])
            .split(inner);
        let text_h = Paragraph::new(text.clone())
            .wrap(Wrap { trim: false })
            .line_count(parts[1].width.max(1));
        if qr_h <= inner.height as usize && text_h <= inner.height as usize {
            // Never wrap QR rows: wrapping a row of blocks tears the modules apart.
            f.render_widget(Paragraph::new(qr_lines).style(qr_style), parts[0]);
            f.render_widget(
                Paragraph::new(text)
                    .style(theme_base())
                    .wrap(Wrap { trim: false }),
                parts[1],
            );
            return true;
        }
    }

    let text_h = Paragraph::new(text.clone())
        .wrap(Wrap { trim: false })
        .line_count(inner.width.max(1));
    if (qr_w as usize) <= inner.width as usize && qr_h + 1 + text_h <= inner.height as usize {
        let parts = Layout::default()
            .direction(Direction::Vertical)
            .constraints([Constraint::Length(qr_h as u16 + 1), Constraint::Min(0)])
            .split(inner);
        f.render_widget(Paragraph::new(qr_lines).style(qr_style), parts[0]);
        f.render_widget(
            Paragraph::new(text)
                .style(theme_base())
                .wrap(Wrap { trim: false }),
            parts[1],
        );
        return true;
    }

    false
}

fn draw_receive_qr(f: &mut ratatui::Frame, ui: &ReceiveUi, inner: ratatui::layout::Rect) {
    if inner.width == 0 || inner.height == 0 {
        return;
    }
    let (qr_w, qr_h) = qr_block_size(&ui.qr_blocks);
    let mut text = if ui.lan_active {
        vec![
            Line::from("On the sending device: scan this QR or tap this device on Wi-Fi:"),
            Line::from(format!(
                "Tap this name on the sending device: {}",
                ui.device_name
            )),
        ]
    } else {
        vec![Line::from("On the sending device: scan this QR:")]
    };
    if !ui.note.is_empty() {
        text.push(Line::from(Span::styled(ui.note.clone(), theme_dim())));
    }
    if draw_qr_with_text(f, &ui.qr_blocks, text, inner) {
        return;
    }

    let mut fallback = vec![
        Line::from(format!(
            "Terminal too small for the QR code ({qr_w}x{qr_h} cells needed for the QR alone)."
        )),
        Line::from("Enlarge the terminal; the QR redraws as soon as it fits."),
    ];
    if ui.lan_active {
        fallback.push(Line::default());
        fallback.push(Line::from(format!(
            "Or in the sending app open Nearby devices and tap \"{}\" (6-digit PIN) — no QR needed.",
            ui.device_name
        )));
    }
    f.render_widget(
        Paragraph::new(fallback)
            .style(theme_base())
            .wrap(Wrap { trim: false }),
        inner,
    );
}

#[derive(Clone, Copy, Debug)]
struct TuiAreas {
    list_outer: Rect,
    chat_outer: Rect,
    list_inner: Rect,
    chat_inner: Rect,
    composer: Rect,
    status: Rect,
    hints: Rect,
    /// The chat list is on screen (always in split, only on the list view in single pane).
    show_list: bool,
    /// The message history is on screen.
    show_chat: bool,
    /// The composer row is on screen (never on the single-pane chat list).
    show_composer: bool,
}

/// Single source of truth for pane geometry, shared by `draw` and mouse
/// hit-testing so clicks never drift from what is on screen, and never land
/// on a pane that the single-pane layout hides.
fn tui_areas(area: Rect, shown_lines: usize, layout: PaneLayout, focus: Focus) -> TuiAreas {
    let single = layout == PaneLayout::Single;
    let show_list = !single || focus == Focus::Chats;
    let show_chat = !single || focus != Focus::Chats;
    // The chat list in single-pane mode has no composer row.
    let show_composer = show_chat;
    let composer_h = if show_composer {
        shown_lines as u16 + 2
    } else {
        0
    };
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(3),
            Constraint::Length(composer_h),
            Constraint::Length(1),
            Constraint::Length(1),
        ])
        .split(area);
    let (list_outer, chat_outer) = if single {
        (rows[0], rows[0])
    } else {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Percentage(30), Constraint::Percentage(70)])
            .split(rows[0]);
        (cols[0], cols[1])
    };
    let frame = Block::default().borders(Borders::ALL);
    TuiAreas {
        list_outer,
        chat_outer,
        list_inner: frame.inner(list_outer),
        chat_inner: frame.inner(chat_outer),
        composer: rows[1],
        status: rows[2],
        hints: rows[3],
        show_list,
        show_chat,
        show_composer,
    }
}

/// Geometry for the layout `app` is showing right now.
fn app_areas(app: &App, area: Rect) -> TuiAreas {
    let composer_width = tui_areas(area, 0, app.pane_layout(), app.focus)
        .composer
        .width
        .saturating_sub(4);
    let shown_lines = composer_rows(&app.composer, composer_width.max(1)).min(COMPOSER_LINES);
    tui_areas(area, shown_lines, app.pane_layout(), app.focus)
}

#[derive(Debug, PartialEq, Eq)]
enum MouseAction {
    SelectChat(usize),
    Timeline,
    Compose,
    Ignore,
}

fn rect_has(r: Rect, col: u16, row: u16) -> bool {
    col >= r.x
        && col < r.x.saturating_add(r.width)
        && row >= r.y
        && row < r.y.saturating_add(r.height)
}

fn mouse_click_action(app: &App, areas: &TuiAreas, col: u16, row: u16) -> MouseAction {
    if areas.show_list && rect_has(areas.list_outer, col, row) {
        if !rect_has(areas.list_inner, col, row) {
            return MouseAction::Ignore;
        }
        // Each chat ListItem is two lines: title row and preview row.
        let row_in = (row - areas.list_inner.y) as usize / 2;
        let idx = app.chat_state.offset() + row_in;
        return if idx < app.chats.len() {
            MouseAction::SelectChat(idx)
        } else {
            MouseAction::Ignore
        };
    }
    if areas.show_chat && rect_has(areas.chat_outer, col, row) {
        MouseAction::Timeline
    } else if areas.show_composer && rect_has(areas.composer, col, row) {
        MouseAction::Compose
    } else {
        MouseAction::Ignore
    }
}

async fn select_chat_at(app: &mut App, client: &Client, idx: usize) -> Result<()> {
    if app.chats.is_empty() || idx >= app.chats.len() {
        return Ok(());
    }
    sync_composer_chat(app);
    app.chat_state.select(Some(idx));
    sync_composer_chat(app);
    app.msgs.clear();
    app.scroll_up = 0;
    reload_msgs_soft(app, client).await;
    Ok(())
}

async fn handle_mouse(app: &mut App, client: &Client, area: Rect, ev: MouseEvent) -> Result<()> {
    if too_small(area) {
        return Ok(());
    }
    if app.preview.is_some() {
        if matches!(ev.kind, MouseEventKind::Down(MouseButton::Left)) {
            app.preview = None;
        }
        return Ok(());
    }
    if app.show_help {
        // Like a key, a click closes the help overlay and does nothing else.
        if matches!(ev.kind, MouseEventKind::Down(MouseButton::Left)) {
            app.show_help = false;
        }
        return Ok(());
    }
    if app.update_modal.is_some() {
        // The update dialog handles keys only; clicks behind it do nothing.
        return Ok(());
    }
    let areas = app_areas(app, area);
    let candidates = mention_candidates_for(app);
    if !candidates.is_empty() {
        match popup_click(
            area,
            &areas,
            MENTION_POPUP_WIDTH,
            candidates.len(),
            app.mention_sel,
            &ev,
        ) {
            PopupClick::Complete(idx) => {
                app.mention_sel = idx;
                complete_mention(app, &candidates);
                return Ok(());
            }
            PopupClick::Consume => return Ok(()),
            PopupClick::Dismiss => app.mention_dismissed = true,
            PopupClick::Pass => {}
        }
    }
    let slash_items = slash_candidates_for(app);
    if !slash_items.is_empty() {
        match popup_click(
            area,
            &areas,
            SLASH_POPUP_WIDTH,
            slash_items.len(),
            app.slash_sel,
            &ev,
        ) {
            PopupClick::Complete(idx) => {
                app.slash_sel = idx;
                complete_slash(app, &slash_items);
                return Ok(());
            }
            PopupClick::Consume => return Ok(()),
            PopupClick::Dismiss => app.slash_dismissed = true,
            PopupClick::Pass => {}
        }
    }
    match ev.kind {
        MouseEventKind::Down(MouseButton::Left) => {
            if std::mem::take(&mut app.chat_gone) {
                app.status.clear();
            }
            match mouse_click_action(app, &areas, ev.column, ev.row) {
                MouseAction::SelectChat(idx) => {
                    if app.chat_state.selected() == Some(idx) {
                        // Second click opens the chat (shows it in single pane).
                        app.focus = Focus::Timeline;
                    } else {
                        select_chat_at(app, client, idx).await?;
                        app.focus = Focus::Chats;
                    }
                }
                MouseAction::Timeline => app.focus = Focus::Timeline,
                MouseAction::Compose => request_compose(app),
                MouseAction::Ignore => {}
            }
        }
        MouseEventKind::ScrollUp | MouseEventKind::ScrollDown => {
            let up = matches!(ev.kind, MouseEventKind::ScrollUp);
            if areas.show_list && rect_has(areas.list_outer, ev.column, ev.row) {
                // While writing, a wheel over the chat list must not move the
                // selection away from the chat being written to.
                if app.focus == Focus::Compose {
                    return Ok(());
                }
                let cur = app.chat_state.selected().unwrap_or(0);
                let next = if up {
                    cur.saturating_sub(1)
                } else {
                    cur.saturating_add(1).min(app.chats.len().saturating_sub(1))
                };
                if next != cur {
                    select_chat_at(app, client, next).await?;
                }
            } else if up {
                app.msg_selected = None;
                app.scroll_up = app.scroll_up.saturating_add(3);
            } else {
                app.msg_selected = None;
                app.scroll_up = app.scroll_up.saturating_sub(3);
            }
        }
        _ => {}
    }
    Ok(())
}

/// Cut `text` to at most `width` terminal columns (ASCII-width estimate is
/// fine for the hint line; wide glyphs only make it shorter).
fn fit(text: &str, width: u16) -> String {
    text.chars().take(width as usize).collect()
}

fn draw_slash_popup(
    f: &mut ratatui::Frame,
    items: &[crate::slash::SlashCmd],
    sel: usize,
    rect: Rect,
) {
    Clear.render(rect, f.buffer_mut());
    let sel = sel.min(items.len().saturating_sub(1));
    let start = mention_window(sel, items.len());
    let end = (start + MENTION_VISIBLE).min(items.len());
    let lines: Vec<Line> = items[start..end]
        .iter()
        .map(|c| {
            let usage = if c.args_hint.is_empty() {
                format!("/{}", c.name)
            } else {
                format!("/{} {}", c.name, c.args_hint)
            };
            Line::from(vec![
                Span::raw(format!(" {usage}")),
                Span::styled(format!(" — {}", c.summary), Style::default().fg(TEXT_DIM)),
            ])
        })
        .collect();
    let inner = Rect {
        x: rect.x + 1,
        y: rect.y + 1,
        width: rect.width.saturating_sub(2),
        height: rect.height.saturating_sub(2),
    };
    f.render_widget(
        Paragraph::new(lines).style(theme_base()).block(
            Block::default()
                .borders(Borders::ALL)
                .title(" Commands (↑↓ Tab/Enter insert) ")
                .style(theme_base())
                .border_style(theme_focus_border()),
        ),
        rect,
    );
    if sel >= start && sel < end && inner.height > 0 {
        f.buffer_mut().set_style(
            Rect::new(inner.x, inner.y + (sel - start) as u16, inner.width, 1),
            theme_selected(),
        );
    }
}

/// Shared modal loop for non-interactive info/QR overlays. Returns true when
/// the whole TUI should quit (Ctrl+C); Esc/Enter/q/click closes just the modal.
async fn wait_modal_close(term: &mut Term, draw_fn: impl Fn(&mut ratatui::Frame)) -> Result<bool> {
    let mut input = EventStream::new();
    loop {
        term.draw(|f| draw_fn(f))?;
        match input.next().await {
            Some(Ok(Event::Key(k))) if k.kind != KeyEventKind::Release => {
                if k.modifiers.contains(KeyModifiers::CONTROL) && k.code == KeyCode::Char('c') {
                    return Ok(true);
                }
                if matches!(k.code, KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q')) {
                    return Ok(false);
                }
            }
            Some(Ok(Event::Mouse(m)))
                if matches!(m.kind, MouseEventKind::Down(MouseButton::Left)) =>
            {
                return Ok(false);
            }
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return Ok(false),
        }
    }
}

async fn invite_qr_overlay(
    term: &mut Term,
    client: &Client,
    account: Option<u32>,
    chat_id: Option<u32>,
) -> Result<bool> {
    let ctx = client.context(account)?;
    let qr_text = core_client::invite_qr(&ctx, chat_id).await?;
    let qr_blocks = crate::qr::render_half_blocks(&qr_text)?;
    wait_modal_close(term, |f| draw_invite_qr(f, &qr_blocks, &qr_text)).await
}

fn draw_invite_qr(f: &mut ratatui::Frame, qr_blocks: &str, qr_text: &str) {
    let area = f.area();
    f.render_widget(Block::default().style(theme_base()), area);
    let block = Block::default()
        .borders(Borders::ALL)
        .padding(Padding::horizontal(1))
        .title(" Invite QR (Esc/Enter closes) ")
        .style(theme_base())
        .border_style(theme_focus_border());
    let inner = block.inner(area);
    f.render_widget(block, area);
    if inner.width == 0 || inner.height == 0 {
        return;
    }
    let (qr_w, qr_h) = qr_block_size(qr_blocks);
    let safe_text = crate::security::sanitize_line(qr_text);
    let mut text = vec![Line::from(
        "Scan in Velta on the other device, or share this invite:",
    )];
    text.push(Line::from(safe_text.clone()));
    text.push(Line::from("Esc / Enter / q closes"));
    if draw_qr_with_text(f, qr_blocks, text, inner) {
        return;
    }

    let fallback = vec![
        Line::from(format!(
            "Terminal too small for the invite QR ({qr_w}x{qr_h}) — enlarge terminal."
        )),
        Line::from("Invite text:"),
        Line::from(safe_text),
    ];
    f.render_widget(
        Paragraph::new(fallback)
            .style(theme_base())
            .wrap(Wrap { trim: false }),
        inner,
    );
}

fn about_lines() -> Vec<Line<'static>> {
    vec![
        Line::from(Span::styled(
            format!("Velta CLI v{}", crate::update::CURRENT_VERSION),
            theme_focus_border(),
        )),
        Line::from("Minimal terminal messenger on the Velta core."),
        Line::default(),
        Line::from("• Create accounts on a chatmail relay or autopick"),
        Line::from("• Receive your profile from a phone (QR or LAN PIN)"),
        Line::from("• Replies, quotes, and @mention suggestions"),
        Line::from("• Groups, member add, invite QR, and join by invite"),
        Line::from("• Slash command menu (type / in the composer)"),
        Line::default(),
        Line::from("Type / for commands, ? for all hotkeys."),
        Line::from("Esc / Enter / q closes"),
    ]
}

fn draw_about(f: &mut ratatui::Frame) {
    let area = f.area();
    let lines = about_lines();
    let inner_w = area.width.min(64).saturating_sub(4).max(1);
    let needed = Paragraph::new(lines.clone())
        .wrap(Wrap { trim: false })
        .line_count(inner_w);
    let rect = popup_rect(area, 64, (needed as u16).saturating_add(2));
    Clear.render(rect, f.buffer_mut());
    f.render_widget(
        Paragraph::new(lines)
            .style(theme_base())
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .padding(Padding::horizontal(1))
                    .title(" Velta · Welcome ")
                    .style(theme_base())
                    .border_style(theme_focus_border()),
            ),
        rect,
    );
}

async fn about_overlay(term: &mut Term) -> Result<bool> {
    wait_modal_close(term, draw_about).await
}

/// Bottom hotkey bar: ALWAYS shows keys for the current focus — `app.status`
/// lives on its own line above and never replaces these hints.
fn hotkey_line(app: &App, width: u16) -> String {
    if app.preview.is_some() {
        return if width < 40 {
            "Esc / p close preview".into()
        } else {
            "Esc / p close preview  ? help  q quit".into()
        };
    }
    let read_only = selected_chat(app).is_some_and(|c| !c.can_send);
    if width < 40 {
        return match app.focus {
            Focus::Compose => "Enter send  Esc back".into(),
            Focus::Chats => "Enter open  ? help  q quit".into(),
            Focus::Timeline if app.single_pane() && read_only => "Esc chats  ? help".into(),
            Focus::Timeline if app.single_pane() => "Esc chats  i write  ? help".into(),
            Focus::Timeline if read_only => "? help  q quit".into(),
            Focus::Timeline => "i write  ? help  q quit".into(),
        };
    }
    if width < SPLIT_MIN_WIDTH {
        return match app.focus {
            Focus::Compose => "Enter send  Esc back  Ctrl+C quit".into(),
            Focus::Chats => "\u{2191}\u{2193} select  Enter open  P receive  ? help  q quit".into(),
            Focus::Timeline if app.single_pane() && read_only => "Esc chats  ? help".into(),
            Focus::Timeline if app.single_pane() => "Esc chats  i write  R reply  ? help".into(),
            Focus::Timeline if read_only => "? help  q quit".into(),
            Focus::Timeline => "i write  R reply  ? help".into(),
        };
    }
    match app.focus {
        Focus::Compose => "Enter send  Esc back  @ mention  / commands  Ctrl+C quit".into(),
        Focus::Chats if read_only => {
            "j/k move  / cmds  L layout  P receive  ? help  q quit".into()
        }
        Focus::Chats => "j/k move  / cmds  i write  L layout  P receive  ? help  q quit".into(),
        Focus::Timeline if app.single_pane() && read_only => {
            "Esc chats  \u{2191}\u{2193} select  Ctrl+\u{2191} older  ? help  q quit".into()
        }
        Focus::Timeline if app.single_pane() => {
            "Esc chats  \u{2191}\u{2193} select  i write  R reply  Ctrl+\u{2191} older  ? help  q quit"
                .into()
        }
        Focus::Timeline if read_only => {
            "\u{2191}\u{2193} select  Ctrl+\u{2191} older  Tab pane  ? help  q quit".into()
        }
        Focus::Timeline => {
            "\u{2191}\u{2193} select  i write  R reply  Ctrl+\u{2191} older  Tab pane  ? help  q quit".into()
        }
    }
}

/// A rectangle centred in `area`, at most `max_w` x `max_h`, always inside
/// `area` and never zero-sized in a way that breaks rendering.
fn popup_rect(area: Rect, max_w: u16, max_h: u16) -> Rect {
    let w = area
        .width
        .saturating_sub(2)
        .min(max_w)
        .max(1)
        .min(area.width);
    let h = area
        .height
        .saturating_sub(2)
        .min(max_h)
        .max(1)
        .min(area.height);
    Rect {
        x: area.x + (area.width - w) / 2,
        y: area.y + (area.height - h) / 2,
        width: w,
        height: h,
    }
}

// One (hotkey, description) pair per row; slash summaries mirror slash.rs SLASH_COMMANDS.
const HELP_ROWS: &[(&str, &str)] = &[
    ("\u{2191}\u{2193}, j/k", "select chat or message row"),
    ("Tab, h/l", "switch pane"),
    ("/", "command menu"),
    ("n, /new", "start a chat by address"),
    ("/group", "create a group chat"),
    ("Enter", "open chat"),
    ("i", "compose (Enter sends)"),
    ("r/R", "reply (also Ctrl+R)"),
    ("Esc", "close menu/reply or leave"),
    ("Esc, b", "back to chats (single pane)"),
    ("g/G", "top/bot, Ctrl+\u{2191}\u{2193} older/newer"),
    ("p", "preview selected/newest image"),
    ("P", "receive a profile (/receive)"),
    ("I", "show invite QR for this chat"),
    ("/add", "add member to this group"),
    ("/join", "join via invite link or QR"),
    ("/attach", "send file (/say literal text)"),
    ("L", "layout: auto -> single -> split"),
    ("@...", "mention member (Tab/Enter)"),
    ("U", "update"),
];

fn help_key_width(inner_w: u16) -> u16 {
    let natural = HELP_ROWS
        .iter()
        .map(|(k, _)| Span::raw(*k).width())
        .max()
        .unwrap_or(1) as u16
        + 2;
    natural.min(inner_w.saturating_sub(8).max(4)).max(4)
}

fn draw_help(f: &mut ratatui::Frame) {
    let area = f.area();
    if area.width == 0 || area.height == 0 {
        return;
    }
    let w = area.width.saturating_sub(2).clamp(1, 66).min(area.width);
    let inner_w = w.saturating_sub(4).max(1);
    let key_w = help_key_width(inner_w);
    let desc_w = inner_w.saturating_sub(key_w).max(1);
    let body_style = theme_base();
    let key_style = theme_focus_border();

    let body_h: usize = HELP_ROWS
        .iter()
        .map(|(_, d)| {
            Paragraph::new(*d)
                .wrap(Wrap { trim: false })
                .line_count(desc_w)
                .max(1)
        })
        .sum();
    let footer_rows = 2usize;
    let needed_inner = body_h.saturating_add(footer_rows);
    let h = needed_inner
        .saturating_add(2)
        .min(area.height as usize)
        .max(1) as u16;
    let rect = Rect {
        x: area.x + (area.width - w) / 2,
        y: area.y + (area.height - h) / 2,
        width: w,
        height: h,
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .padding(Padding::horizontal(1))
        .title(" Help ")
        .style(theme_base())
        .border_style(theme_focus_border());
    let inner = block.inner(rect);
    Clear.render(rect, f.buffer_mut());
    f.render_widget(block, rect);
    if inner.width == 0 || inner.height == 0 {
        return;
    }

    let kw = key_w.min(inner.width.saturating_sub(1));
    let dw = inner.width.saturating_sub(kw).max(1);
    let footer_h = (footer_rows as u16).min(inner.height);
    let body_bottom = inner.bottom().saturating_sub(footer_h);
    let mut y = inner.y;
    for (k, d) in HELP_ROWS {
        if y >= body_bottom {
            break;
        }
        let row_h = Paragraph::new(*d)
            .wrap(Wrap { trim: false })
            .line_count(dw)
            .max(1) as u16;
        let draw_h = row_h.min(body_bottom - y);
        f.render_widget(
            Paragraph::new(Line::from(Span::styled(*k, key_style))).style(body_style),
            Rect {
                x: inner.x,
                y,
                width: kw,
                height: draw_h,
            },
        );
        f.render_widget(
            Paragraph::new(*d)
                .style(body_style)
                .wrap(Wrap { trim: false }),
            Rect {
                x: inner.x + kw,
                y,
                width: dw,
                height: draw_h,
            },
        );
        y += draw_h;
    }

    if footer_h > 0 {
        let footer_y = inner.bottom().saturating_sub(footer_h);
        let all_footer = ["--layout auto|split|single", "any key closes"];
        let start = footer_rows - footer_h as usize;
        let lines: Vec<Line> = all_footer[start..]
            .iter()
            .map(|s| Line::from(Span::styled(*s, theme_dim())))
            .collect();
        f.render_widget(
            Paragraph::new(lines).style(body_style),
            Rect {
                x: inner.x,
                y: footer_y,
                width: inner.width,
                height: footer_h,
            },
        );
    }
}

fn draw_too_small(f: &mut ratatui::Frame) {
    f.render_widget(
        Paragraph::new("Terminal too small")
            .style(theme_base())
            .wrap(Wrap { trim: false }),
        f.area(),
    );
}

fn too_small(area: Rect) -> bool {
    area.width < MIN_WIDTH || area.height < MIN_HEIGHT
}

fn draw_empty_state(f: &mut ratatui::Frame, area: Rect) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    const KEY_W: usize = 7;
    let rows = [
        ("n", "Start a new chat"),
        ("/group", "Create a group chat"),
        ("I", "Show your invite QR code"),
        ("P", "Receive profile from another device"),
        ("?", "Show all hotkeys"),
    ];
    let desc_w: usize = rows.iter().map(|(_, d)| d.len()).max().unwrap_or(1);
    let table_w = (KEY_W + 2 + desc_w) as u16;
    let needed = rows.len() as u16 + 3;
    let top = area.y + area.height.saturating_sub(needed.min(area.height)) / 2;

    let header = Paragraph::new(vec![
        Line::from(Span::styled(
            "No chats yet",
            theme_base().add_modifier(Modifier::BOLD),
        )),
        Line::from(Span::styled(
            "Start a conversation or bring your profile over:",
            theme_dim(),
        )),
    ])
    .style(theme_base())
    .alignment(Alignment::Center)
    .wrap(Wrap { trim: false });
    f.render_widget(
        header,
        Rect {
            x: area.x,
            y: top,
            width: area.width,
            height: 2u16.min(area.bottom().saturating_sub(top)),
        },
    );

    let body_y = top.saturating_add(3).min(area.bottom());
    let body_h = area.bottom().saturating_sub(body_y);
    if body_h == 0 {
        return;
    }
    let key_style = theme_focus_border();
    let body_lines: Vec<Line> = rows
        .iter()
        .map(|(k, d)| {
            Line::from(vec![
                Span::styled(format!("{:<width$}", k, width = KEY_W), key_style),
                Span::styled(format!("  {d}"), theme_base()),
            ])
        })
        .collect();
    f.render_widget(
        Paragraph::new(body_lines).style(theme_base()),
        Rect {
            x: area.x + area.width.saturating_sub(table_w.min(area.width)) / 2,
            y: body_y,
            width: table_w.min(area.width),
            height: body_h,
        },
    );
}

fn draw(f: &mut ratatui::Frame, app: &mut App) {
    let area = f.area();
    app.width = area.width;
    if too_small(area) {
        f.render_widget(Block::default().style(theme_base()), area);
        draw_too_small(f);
        return;
    }
    let single = app.pane_layout() == PaneLayout::Single;
    // A paste can hold several lines; show the last ones.
    let composer_width = tui_areas(area, 0, app.pane_layout(), app.focus)
        .composer
        .width
        .saturating_sub(4);
    let composer_lines = composer_rows(&app.composer, composer_width.max(1));
    let shown_lines = composer_lines.min(COMPOSER_LINES);
    let areas = tui_areas(area, shown_lines, app.pane_layout(), app.focus);
    f.render_widget(Block::default().style(theme_base()), area);

    if areas.show_list {
        let items: Vec<ListItem> = app
            .chats
            .iter()
            .map(|c| {
                let mark = if c.contact_request {
                    "? "
                } else if !c.can_send {
                    "[ro] "
                } else {
                    ""
                };
                let list_w = areas.list_inner.width;
                ListItem::new(vec![
                    Line::from(truncate_ellipsis(&format!("{mark}{}", c.name), list_w)),
                    // fg-only: keep the selected-row background behind the preview.
                    Line::from(Span::styled(
                        truncate_ellipsis(&format!("  {}", c.preview), list_w),
                        Style::default().fg(TEXT_DIM),
                    )),
                ])
            })
            .collect();
        let list = List::new(items)
            .style(theme_base())
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .title(if areas.list_outer.width >= 20 {
                        " Velta · Chats "
                    } else {
                        " Chats "
                    })
                    .style(theme_base())
                    .border_style(if app.focus == Focus::Chats {
                        theme_focus_border()
                    } else {
                        theme_dim()
                    }),
            )
            .highlight_style(theme_selected());
        f.render_stateful_widget(list, areas.list_outer, &mut app.chat_state);
        if single && app.chats.is_empty() {
            draw_empty_state(f, areas.list_inner);
        }
    }

    if areas.show_chat {
        let title = if app.preview.is_some() {
            match selected_chat(app) {
                Some(c) if areas.chat_outer.width >= 44 => {
                    format!(" {} \u{b7} Image preview (Esc / p close) ", c.name)
                }
                _ => " Image preview (Esc / p close) ".into(),
            }
        } else {
            match selected_chat(app) {
                Some(c) if !c.can_send && single => {
                    format!(" {} (read-only) \u{b7} Esc: chats ", c.name)
                }
                Some(c) if !c.can_send => format!(" {} (read-only) ", c.name),
                Some(c) if single => format!(" {} \u{b7} Esc: chats ", c.name),
                Some(c) => format!(" {} ", c.name),
                None if single => " Messages \u{b7} Esc: chats ".into(),
                None => " Messages ".into(),
            }
        };
        let block = Block::default()
            .borders(Borders::ALL)
            .title(title)
            .style(theme_base())
            .border_style(if app.focus == Focus::Timeline {
                theme_focus_border()
            } else {
                theme_dim()
            });
        let inner = areas.chat_inner;
        f.render_widget(block, areas.chat_outer);

        if let Some(p) = app.preview.as_mut() {
            match p {
                #[cfg(feature = "graphics")]
                Preview::Image(proto) => crate::graphics::render(f, inner, proto),
                Preview::Text(t) => f.render_widget(
                    Paragraph::new(t.clone())
                        .style(theme_base())
                        .wrap(Wrap { trim: false }),
                    inner,
                ),
            }
        } else if app.chats.is_empty() {
            draw_empty_state(f, inner);
        } else {
            let w = inner.width.max(1);
            // Wrapped row counts come from the per-message cache; rendering
            // still flattens each message's lines once without re-wrapping them.
            let counts = msg_row_counts(&mut app.wrap_rows_cache, &app.msgs, w);
            let mut starts = Vec::with_capacity(counts.len());
            let mut total = 0usize;
            for &c in &counts {
                starts.push(total);
                total += c;
            }
            let mut lines: Vec<Line> = Vec::new();
            for m in &app.msgs {
                lines.extend(msg_lines(m, w));
            }
            let height = inner.height as usize;
            let max_scroll = total.saturating_sub(height);
            let mut offset = max_scroll - app.scroll_up.min(max_scroll);
            let mut highlight: Option<(usize, usize)> = None;
            if let Some(sel) = app.msg_selected.filter(|s| *s < app.msgs.len()) {
                let trailing_rows = Paragraph::new(vec![Line::default()])
                    .wrap(Wrap { trim: false })
                    .line_count(w);
                let wrapped_start = starts[sel];
                let wrapped_end = (starts[sel] + counts[sel])
                    .saturating_sub(trailing_rows)
                    .max(wrapped_start + 1);
                if wrapped_start < offset {
                    offset = wrapped_start.min(max_scroll);
                } else if wrapped_end > offset + height {
                    offset = wrapped_end.saturating_sub(height).min(max_scroll);
                }
                app.scroll_up = max_scroll - offset;
                highlight = Some((wrapped_start, wrapped_end));
            }
            let para = Paragraph::new(lines)
                .style(theme_base())
                .wrap(Wrap { trim: false })
                .scroll((offset.min(u16::MAX as usize) as u16, 0));
            f.render_widget(para, inner);
            if let Some((ws, we)) = highlight {
                let top = (ws as isize - offset as isize).max(0) as usize;
                let bot = (we as isize - offset as isize).clamp(top as isize, inner.height as isize)
                    as usize;
                if bot > top {
                    f.buffer_mut().set_style(
                        Rect::new(
                            inner.x,
                            inner.y + top as u16,
                            inner.width,
                            (bot - top) as u16,
                        ),
                        theme_selected(),
                    );
                }
            }
        }
    }

    if areas.show_composer {
        let read_only = selected_chat(app).is_some_and(|c| !c.can_send);
        let composer_title = if let Some(r) = &app.reply_to {
            format!(" Reply to {}: {} (Esc cancels) ", r.from, r.preview)
        } else if read_only {
            " Read-only (cannot send) ".to_string()
        } else if app.focus == Focus::Compose {
            " Compose (Enter send, Esc cancel) ".to_string()
        } else {
            " Compose (i) ".to_string()
        };
        let composer = Paragraph::new(app.composer.clone())
            .style(theme_base())
            .wrap(Wrap { trim: false })
            .block(
                Block::default()
                    .borders(Borders::ALL)
                    .padding(Padding::horizontal(1))
                    .title(composer_title)
                    .style(theme_base())
                    .border_style(if app.focus == Focus::Compose {
                        theme_focus_border()
                    } else {
                        theme_dim()
                    }),
            );
        let hidden = (composer_lines - shown_lines).min(u16::MAX as usize) as u16;
        f.render_widget(composer.scroll((hidden, 0)), areas.composer);
        if app.focus == Focus::Compose {
            let composer_inner = Block::default()
                .borders(Borders::ALL)
                .padding(Padding::horizontal(1))
                .inner(areas.composer);
            if composer_inner.width > 0 && composer_inner.height > 0 {
                let (col, row) = composer_cursor_pos(&app.composer, composer_inner.width);
                let vis_row = row
                    .saturating_sub(hidden as usize)
                    .min(composer_inner.height.saturating_sub(1) as usize)
                    as u16;
                let vis_col = col.min(composer_inner.width.saturating_sub(1));
                f.set_cursor_position(ratatui::layout::Position::new(
                    composer_inner.x + vis_col,
                    composer_inner.y + vis_row,
                ));
            }
        }
    }

    f.render_widget(
        Paragraph::new(app.status.clone()).style(theme_base()),
        areas.status,
    );
    let hints = fit(&hotkey_line(app, area.width), area.width);
    match &app.update {
        Some(u) => {
            let badge = format!(" \u{2191} {} [U] ", u.version);
            let cols = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([
                    Constraint::Min(0),
                    Constraint::Length(badge.chars().count() as u16),
                ])
                .split(areas.hints);
            let hints = fit(&hints, cols[0].width);
            f.render_widget(Paragraph::new(hints).style(theme_dim()), cols[0]);
            f.render_widget(
                Paragraph::new(badge).style(theme_base().fg(ACCENT).add_modifier(Modifier::BOLD)),
                cols[1],
            );
        }
        None => f.render_widget(Paragraph::new(hints).style(theme_dim()), areas.hints),
    }

    let mention_items = mention_candidates_for(app);
    if !mention_items.is_empty() && app.preview.is_none() && areas.show_composer {
        let rect = popup_above_composer(area, &areas, mention_items.len(), MENTION_POPUP_WIDTH);
        draw_mention_popup(f, &mention_items, app.mention_sel, rect);
    }
    if mention_items.is_empty() && app.preview.is_none() && areas.show_composer {
        let slash_items = slash_candidates_for(app);
        if !slash_items.is_empty() {
            let rect = popup_above_composer(area, &areas, slash_items.len(), SLASH_POPUP_WIDTH);
            draw_slash_popup(f, &slash_items, app.slash_sel, rect);
        }
    }
    if app.show_help {
        draw_help(f);
    }
    if app.update_modal.is_some() {
        draw_update_modal(f, app);
    }
}

fn draw_update_modal(f: &mut ratatui::Frame, app: &mut App) {
    let Some(u) = app.update.clone() else { return };
    let Some(m) = &mut app.update_modal else {
        return;
    };
    let area = popup_rect(f.area(), 72, 20);
    f.render_widget(Clear, area);
    let mut lines = vec![
        Line::from(format!(
            "Current: {}    Latest: {} ({})",
            crate::update::CURRENT_VERSION,
            u.version,
            u.tag_name
        )),
        Line::from(u.html_url.clone()),
        Line::default(),
    ];
    if u.notes.trim().is_empty() {
        lines.push(Line::from("(no release notes)"));
    } else {
        lines.extend(u.notes.lines().map(|l| Line::from(l.to_string())));
    }
    let actions = match m.state {
        InstallState::Idle => "Enter/i install   d dismiss this version   j/k scroll   Esc/q close",
        InstallState::Working => "installing, please wait…",
        InstallState::Installed => "Esc/q close",
        InstallState::Failed => "Enter/i retry   Esc/q close",
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .padding(Padding::horizontal(1))
        .title(format!(" Update available: {} ", u.version))
        .title_bottom(Line::from(format!(" {actions} ")))
        .style(theme_base())
        .border_style(theme_focus_border());
    let inner = block.inner(area);
    f.render_widget(block, area);
    let parts = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(1), Constraint::Length(2)])
        .split(inner);
    let para = Paragraph::new(lines)
        .style(theme_base())
        .wrap(Wrap { trim: false });
    let total = para.line_count(parts[0].width);
    let max = total
        .saturating_sub(parts[0].height as usize)
        .min(u16::MAX as usize) as u16;
    m.scroll = m.scroll.min(max);
    f.render_widget(para.scroll((m.scroll, 0)), parts[0]);
    if !m.message.is_empty() {
        f.render_widget(
            Paragraph::new(m.message.clone())
                .style(theme_base())
                .wrap(Wrap { trim: false }),
            parts[1],
        );
    }
}

fn handle_update_key(
    app: &mut App,
    code: KeyCode,
    update_tx: &tokio::sync::mpsc::UnboundedSender<UpdateMsg>,
) {
    let Some(state) = app.update_modal.as_ref().map(|m| m.state) else {
        return;
    };
    match code {
        KeyCode::Esc | KeyCode::Char('q') if state != InstallState::Working => {
            app.update_modal = None;
        }
        KeyCode::Down | KeyCode::Char('j') => {
            if let Some(m) = &mut app.update_modal {
                m.scroll = m.scroll.saturating_add(1);
            }
        }
        KeyCode::Up | KeyCode::Char('k') => {
            if let Some(m) = &mut app.update_modal {
                m.scroll = m.scroll.saturating_sub(1);
            }
        }
        KeyCode::Char('d') if state == InstallState::Idle || state == InstallState::Failed => {
            if let (Some(u), Some(path)) = (&app.update, &app.update_cache) {
                let _ = crate::update::dismiss(path, &u.version);
            }
            app.update = None;
            app.update_modal = None;
            app.status = "update dismissed".into();
        }
        KeyCode::Enter | KeyCode::Char('i')
            if state == InstallState::Idle || state == InstallState::Failed =>
        {
            let Some(tag) = app.update.as_ref().map(|u| u.tag_name.clone()) else {
                return;
            };
            if let Some(m) = &mut app.update_modal {
                m.state = InstallState::Working;
                m.message = "Starting…".into();
            }
            let tx = update_tx.clone();
            tokio::spawn(async move {
                let (ptx, mut prx) = tokio::sync::mpsc::unbounded_channel::<String>();
                let fwd = tx.clone();
                let relay = tokio::spawn(async move {
                    while let Some(p) = prx.recv().await {
                        let _ = fwd.send(UpdateMsg::Progress(p));
                    }
                });
                let res = crate::update::tui_install(tag, ptx).await;
                let _ = relay.await;
                let _ = tx.send(match res {
                    Ok(exe) => UpdateMsg::Installed(exe),
                    Err(e) => UpdateMsg::Failed(format!("{e:#}")),
                });
            });
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    fn sample_app() -> App {
        App {
            chats: vec![ChatRow {
                id: 10,
                name: "Alice".into(),
                preview: "hi".into(),
                contact_request: false,
                can_send: true,
            }],
            chat_state: ListState::default().with_selected(Some(0)),
            msgs: vec![MsgRow {
                id: 1,
                chat_id: 10,
                from: "Alice".into(),
                outgoing: false,
                timestamp: 1_700_000_000,
                text: "hello\nworld".into(),
                attachment: Some("[image: a.png, 2 KB]".into()),
                image_path: None,
                is_image: true,
                mention: Some("#V3f9a1c02".into()),
                quote: None,
            }],
            scroll_up: 0,
            msg_selected: None,
            focus: Focus::Chats,
            composer: String::new(),
            composer_chat: None,
            drafts: HashMap::new(),
            chat_gone: false,
            reply_to: None,
            members: Vec::new(),
            members_chat: None,
            mention_sel: 0,
            mention_dismissed: false,
            slash_sel: 0,
            slash_dismissed: false,
            requested_overlay: None,
            status: String::new(),
            account: None,
            graphics_on: false,
            preview: None,
            quit: false,
            pending_send: None,
            layout: LayoutMode::Split,
            width: 80,
            show_help: false,
            update: None,
            update_modal: None,
            update_cache: None,
            wrap_rows_cache: HashMap::new(),
            restart: false,
            restart_exe: None,
        }
    }

    fn render(app: &mut App) -> String {
        let mut term = Terminal::new(TestBackend::new(80, 24)).unwrap();
        term.draw(|f| draw(f, app)).unwrap();
        let buf = term.backend().buffer().clone();
        buf.content().iter().map(|c| c.symbol()).collect()
    }

    fn render_receive_rows(ui: &ReceiveUi, w: u16, h: u16) -> Vec<String> {
        let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
        term.draw(|f| draw_receive_overlay(f, ui)).unwrap();
        let buf = term.backend().buffer().clone();
        buf.content()
            .chunks(w as usize)
            .map(|row| row.iter().map(|c| c.symbol()).collect::<String>())
            .collect()
    }

    fn render_receive(ui: &ReceiveUi) -> String {
        render_receive_rows(ui, 80, 24).join("\n")
    }

    #[test]
    fn draws_receive_overlay_qr_and_pin_without_panicking() {
        let mut ui = ReceiveUi {
            qr_blocks: crate::qr::render_half_blocks("DCACCEPT1:demo").unwrap(),
            device_name: "MyTermux".into(),
            lan_active: true,
            pending_tap: None,
            confirmed_tap: None,
            progress_permille: None,
            note: String::new(),
        };
        let s = render_receive(&ui);
        assert!(s.contains("Transfer profile from another device"));
        assert!(s.contains("MyTermux"));

        ui.pending_tap = Some(("Pixel Phone".into(), "482 910".into()));
        let s2 = render_receive(&ui);
        assert!(s2.contains("Pixel Phone"));
        assert!(s2.contains("482 910"));
    }

    #[test]
    fn real_size_dcaccept_qr_never_wraps_and_falls_back_when_too_big() {
        // Same size class as a real DCACCEPT1 string (JSON NodeAddr inside).
        let payload = format!("DCACCEPT1:{}", "a".repeat(240));
        let qr_blocks = crate::qr::render_half_blocks(&payload).unwrap();
        let (qr_w, qr_h) = qr_block_size(&qr_blocks);
        assert!(
            qr_h > 20,
            "real-size QR is taller than an 80x24 pane: {qr_h}"
        );
        let ui = ReceiveUi {
            qr_blocks: qr_blocks.clone(),
            device_name: "MyTermux".into(),
            lan_active: true,
            pending_tap: None,
            confirmed_tap: None,
            progress_permille: None,
            note: String::new(),
        };

        // Standard 80x24 terminal: honest fallback with LAN instructions, no torn QR.
        let small = render_receive_rows(&ui, 80, 24);
        let small_joined = small.join("\n");
        assert!(small_joined.contains("too small"), "{small_joined}");
        assert!(small_joined.contains("MyTermux"), "{small_joined}");
        assert!(!small_joined.contains('█'), "no torn QR rows in fallback");

        // Large enough terminal: every QR row appears intact on one screen row.
        let w = qr_w + 4;
        let h = (qr_h + 10) as u16;
        let big = render_receive_rows(&ui, w, h);
        for qr_line in qr_blocks.lines() {
            assert!(
                big.iter().any(|row| row.contains(qr_line)),
                "QR row was wrapped or clipped: {qr_line:?}"
            );
        }
        assert!(big
            .join("\n")
            .contains("Tap this name on the sending device: MyTermux"));

        // LAN receive paused (or disabled): QR-only header, no dead tap hint.
        let stopped_ui = ReceiveUi {
            qr_blocks: qr_blocks.clone(),
            device_name: "MyTermux".into(),
            lan_active: false,
            pending_tap: None,
            confirmed_tap: None,
            progress_permille: None,
            note: velta_transfer::LAN_STOPPED_TOO_MANY_ABANDONED.into(),
        };
        let stopped = render_receive_rows(&stopped_ui, w, h).join("\n");
        assert!(stopped.contains("scan this QR:"), "{stopped}");
        assert!(
            !stopped.contains("Tap this name on the sending device"),
            "{stopped}"
        );
        assert!(stopped.contains("LAN receive paused"), "{stopped}");
    }

    #[test]
    fn receive_overlay_keys() {
        use ReceiveKey::*;
        let key = |code, modifiers| {
            Some(Ok(Event::Key(crossterm::event::KeyEvent::new(
                code, modifiers,
            ))))
        };
        // Nothing is waiting: Esc and q go back, the rest is ignored.
        assert_eq!(
            receive_key(key(KeyCode::Esc, KeyModifiers::NONE), false).unwrap(),
            Some(Back)
        );
        assert_eq!(
            receive_key(key(KeyCode::Char('q'), KeyModifiers::NONE), false).unwrap(),
            Some(Back)
        );
        assert_eq!(
            receive_key(key(KeyCode::Enter, KeyModifiers::NONE), false).unwrap(),
            None
        );
        // A code is waiting: only an explicit answer counts, and q no longer leaves.
        assert_eq!(
            receive_key(key(KeyCode::Enter, KeyModifiers::NONE), true).unwrap(),
            Some(Confirm)
        );
        assert_eq!(
            receive_key(key(KeyCode::Char('y'), KeyModifiers::NONE), true).unwrap(),
            Some(Confirm)
        );
        assert_eq!(
            receive_key(key(KeyCode::Char('N'), KeyModifiers::NONE), true).unwrap(),
            Some(Reject)
        );
        assert_eq!(
            receive_key(key(KeyCode::Esc, KeyModifiers::NONE), true).unwrap(),
            Some(Reject)
        );
        assert_eq!(
            receive_key(key(KeyCode::Char('q'), KeyModifiers::NONE), true).unwrap(),
            None
        );
        // Ctrl+C and a closed terminal leave.
        assert_eq!(
            receive_key(key(KeyCode::Char('c'), KeyModifiers::CONTROL), true).unwrap(),
            Some(Quit)
        );
        assert_eq!(receive_key(None, false).unwrap(), Some(Quit));
    }

    /// Child half of `piped_stdin_becomes_the_terminal_before_detection`.
    #[cfg(unix)]
    #[test]
    fn stdin_from_terminal_child() {
        use std::io::IsTerminal;
        let Some(case) = std::env::var_os("VELTA_TEST_STDIN_FROM_TERMINAL") else {
            return;
        };
        assert!(!io::stdin().is_terminal(), "child stdin should be the pipe");
        stdin_from_terminal();
        // With a terminal on stdout stdin becomes it; without one it stays the pipe.
        println!("stdin_tty={}", io::stdin().is_terminal());
        assert_eq!(io::stdin().is_terminal(), case == "tty");
    }

    #[cfg(unix)]
    #[test]
    fn piped_stdin_becomes_the_terminal_before_detection() {
        // Runs the child test with stdin piped and stdout either on a pty or
        // on a pipe, like `--db-key-stdin tui` in a terminal or redirected.
        let exe = std::env::current_exe().unwrap();
        let script = r#"
import os, pty, subprocess, sys
exe, case = sys.argv[1], sys.argv[2]
env = dict(os.environ, VELTA_TEST_STDIN_FROM_TERMINAL=case)
cmd = [exe, "tui::tests::stdin_from_terminal_child", "--exact", "--nocapture"]
if case == "tty":
    master, slave = pty.openpty()
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=slave, stderr=slave, env=env)
    os.close(slave)
else:
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    master = p.stdout.fileno()
p.stdin.write(b"not-a-key\n")
p.stdin.close()
out = b""
while True:
    try:
        chunk = os.read(master, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
sys.stdout.buffer.write(out)
sys.exit(p.wait())
"#;
        for (case, want) in [("tty", "stdin_tty=true"), ("pipe", "stdin_tty=false")] {
            let out = std::process::Command::new("python3")
                .args(["-c", script])
                .arg(&exe)
                .arg(case)
                .output()
                .unwrap();
            let text = String::from_utf8_lossy(&out.stdout);
            assert!(out.status.success(), "{case}: {text}");
            assert!(text.contains(want), "{case}: {text}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn restart_hands_the_key_over_as_one_stdin_line() {
        let key = crate::security::DbKey::parse(&"ab".repeat(32)).unwrap();
        let mut cat = std::process::Command::new("cat");
        cat.stdin(key_pipe(&key).unwrap());
        // `cat` returns, so the pipe also ends after the key.
        let out = cat.output().unwrap();
        assert_eq!(out.stdout, format!("{}\n", key.hex()).as_bytes());
    }

    #[test]
    fn restart_after_update_does_not_pass_on_the_database_key() {
        let cmd = restart_command(Path::new("velta"));
        assert!(cmd.get_envs().any(|e| e == ("VELTA_DB_KEY".as_ref(), None)));
        assert_eq!(cmd.get_args().len(), std::env::args_os().len() - 1);
    }

    #[test]
    fn draws_two_panes_without_panicking() {
        let text = render(&mut sample_app());
        assert!(text.contains("Alice"));
        assert!(text.contains("[image: a.png, 2 KB]"));
        assert!(text.contains("hello"));
    }

    #[test]
    fn paste_goes_into_the_composer_and_never_sends() {
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer = "> ".into();
        handle_paste(&mut app, "one\r\nthank god\rq\x1b[31m\n");
        assert_eq!(app.composer, "> one\nthank god\nq[31m\n");
        assert!(app.focus == Focus::Compose && !app.quit);

        let text = render(&mut app);
        assert!(text.contains("> one") && text.contains("thank god"));
    }

    #[test]
    fn long_paste_shows_its_last_lines() {
        let mut app = sample_app();
        app.focus = Focus::Compose;
        let lines: Vec<_> = (0..100).map(|i| format!("line{i}")).collect();
        handle_paste(&mut app, &lines.join("\r"));
        let text = render(&mut app);
        assert!(text.contains("line95") && text.contains("line99"));
        assert!(!text.contains("line94"));
    }

    #[test]
    fn paste_outside_the_composer_does_nothing() {
        for focus in [Focus::Chats, Focus::Timeline] {
            let mut app = sample_app();
            app.focus = focus;
            handle_paste(&mut app, "q\nj\n");
            assert!(app.focus == focus && !app.quit && app.composer.is_empty());
            assert_eq!(app.chat_state.selected(), Some(0));
        }
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.preview = Some(Preview::Text("[image]".into()));
        handle_paste(&mut app, "text");
        assert!(app.composer.is_empty() && app.preview.is_some());
    }

    #[test]
    fn ctrl_and_alt_keys_do_not_type() {
        let key = |m| KeyEvent::new(KeyCode::Char('x'), m);
        assert!(types_text(&key(KeyModifiers::NONE)));
        assert!(types_text(&key(KeyModifiers::SHIFT)));
        assert!(types_text(&key(KeyModifiers::CONTROL | KeyModifiers::ALT)));
        assert!(!types_text(&key(KeyModifiers::CONTROL)));
        assert!(!types_text(&key(KeyModifiers::ALT)));
    }

    fn core_event(id: u32, typ: EventType) -> CoreEvent {
        CoreEvent { id, typ }
    }

    #[test]
    fn log_and_progress_events_do_not_reload() {
        for typ in [
            EventType::Info("imap".into()),
            EventType::Warning("w".into()),
            EventType::Error("e".into()),
            EventType::ConnectivityChanged,
            EventType::SmtpConnected("s".into()),
        ] {
            assert_eq!(
                refresh_for(&core_event(1, typ), Some(1), Some(10)),
                Refresh::default()
            );
        }
    }

    #[test]
    fn message_events_reload_only_what_they_change() {
        let incoming = core_event(
            1,
            EventType::IncomingMsg {
                chat_id: ChatId::new(10),
                msg_id: deltachat::message::MsgId::new(5),
            },
        );
        assert_eq!(
            refresh_for(&incoming, Some(1), Some(10)),
            Refresh {
                chats: true,
                msgs: true
            }
        );
        // Another chat: the list changes, the open timeline does not.
        assert_eq!(
            refresh_for(&incoming, Some(1), Some(11)),
            Refresh {
                chats: true,
                msgs: false
            }
        );
        // Another account: nothing.
        assert_eq!(
            refresh_for(&incoming, Some(2), Some(10)),
            Refresh::default()
        );
        let delivered = core_event(
            1,
            EventType::MsgDelivered {
                chat_id: ChatId::new(10),
                msg_id: deltachat::message::MsgId::new(5),
            },
        );
        assert!(refresh_for(&delivered, Some(1), Some(10)).msgs);
        assert!(refresh_for(&core_event(1, EventType::ChatlistChanged), Some(1), None).chats);
        // Lost events: reload everything, whatever the account.
        assert_eq!(
            refresh_for(
                &core_event(0, EventType::EventChannelOverflow { n: 3 }),
                Some(1),
                Some(10)
            ),
            Refresh {
                chats: true,
                msgs: true
            }
        );
    }

    #[test]
    fn wrapped_long_messages_keep_the_newest_in_view() {
        let mut app = sample_app();
        app.msgs = (1..=6)
            .map(|i| MsgRow {
                id: i,
                chat_id: 10,
                from: "Alice".into(),
                outgoing: false,
                timestamp: 1_700_000_000,
                text: format!("{} end{i}", "word ".repeat(60)),
                attachment: None,
                image_path: None,
                is_image: false,
                mention: None,
                quote: None,
            })
            .collect();
        let text = render(&mut app);
        assert!(text.contains("end6"), "{text}");
        // Scrolling up reaches the oldest message.
        app.scroll_up = usize::MAX / 2;
        let text = render(&mut app);
        assert!(text.contains("Alice"), "{text}");
        assert!(!text.contains("end6"), "{text}");
    }

    #[test]
    fn delivery_updates_the_queued_status() {
        let mut pending = Some(7);
        let mut status = "message 7 queued, not sent yet".to_string();
        let other = core_event(
            1,
            EventType::MsgDelivered {
                chat_id: ChatId::new(10),
                msg_id: deltachat::message::MsgId::new(8),
            },
        );
        note_send_result(&other, Some(1), &mut pending, &mut status);
        assert_eq!(pending, Some(7));
        let mine = core_event(
            1,
            EventType::MsgDelivered {
                chat_id: ChatId::new(10),
                msg_id: deltachat::message::MsgId::new(7),
            },
        );
        note_send_result(&mine, Some(1), &mut pending, &mut status);
        assert_eq!(pending, None);
        assert_eq!(status, "sent message 7");
    }

    #[test]
    fn read_only_chat_refuses_composer_and_shows_markers() {
        let mut app = sample_app();
        app.chats[0].can_send = false;
        request_compose(&mut app);
        assert_eq!(app.focus, Focus::Timeline);
        assert!(app.status.contains("read-only"));
        let s = render(&mut app);
        assert!(s.contains("[ro] Alice"), "{s}");
        assert!(s.contains("Alice (read-only)"), "{s}");
        assert!(s.contains("Read-only (cannot send)"), "{s}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_only_enter_send_keeps_draft_and_sends_nothing() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.chats[0].can_send = false;
        app.focus = Focus::Compose;
        app.composer = "must not be sent".into();
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.composer, "must not be sent");
        assert_eq!(app.focus, Focus::Timeline);
        assert!(app.status.contains("read-only"));
    }

    #[test]
    fn theme_uses_velta_tokens_without_pure_colors_or_reverse() {
        assert_eq!(BG, Color::Rgb(0x0f, 0x0f, 0x14));
        assert_eq!(TEXT, Color::Rgb(0xf2, 0xf2, 0xf5));
        assert_eq!(BG_SELECTED, Color::Rgb(0x2b, 0x52, 0x78));
        assert_ne!(BG, Color::Rgb(0, 0, 0));
        assert_ne!(TEXT, Color::Rgb(0xff, 0xff, 0xff));
        let src = include_str!("tui.rs");
        for needle in [
            concat!("Modifier::", "REVERSED"),
            concat!("Color::", "White"),
            concat!("Color::", "Black"),
        ] {
            assert!(!src.contains(needle), "unexpected {needle} in TUI source");
        }
    }

    #[test]
    fn selected_row_uses_design_surface_colors() {
        let mut app = sample_app();
        let mut term = Terminal::new(TestBackend::new(100, 30)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer().clone();
        let areas = tui_areas(Rect::new(0, 0, 100, 30), 0, PaneLayout::Split, Focus::Chats);
        let x = areas.list_inner.x as usize + 1;
        let y = areas.list_inner.y as usize;
        let cell = &buf.content()[y * 100 + x];
        assert_eq!(cell.bg, BG_SELECTED);
        assert_eq!(cell.fg, TEXT);
        let cx = areas.composer.x as usize + 2;
        let cy = areas.composer.y as usize + 1;
        assert_eq!(buf.content()[cy * 100 + cx].bg, BG);
    }

    #[test]
    fn mouse_click_maps_offset_rows_and_respects_boxes() {
        let mut app = sample_app();
        for i in 1..3u32 {
            app.chats.push(ChatRow {
                id: 10 + i,
                name: format!("Chat {i}"),
                preview: "p".into(),
                contact_request: false,
                can_send: true,
            });
        }
        app.chat_state = ListState::default().with_selected(Some(1)).with_offset(1);
        let areas = tui_areas(Rect::new(0, 0, 100, 30), 0, PaneLayout::Split, Focus::Chats);
        let (ix, iy) = (areas.list_inner.x, areas.list_inner.y);
        assert_eq!(
            mouse_click_action(&app, &areas, ix + 2, iy),
            MouseAction::SelectChat(1)
        );
        assert_eq!(
            mouse_click_action(&app, &areas, ix + 2, iy + 2),
            MouseAction::SelectChat(2)
        );
        assert_eq!(
            mouse_click_action(&app, &areas, ix + 2, iy + 4),
            MouseAction::Ignore
        );
        assert_eq!(
            mouse_click_action(&app, &areas, areas.list_outer.x, iy),
            MouseAction::Ignore
        );
        assert_eq!(
            mouse_click_action(&app, &areas, areas.chat_inner.x + 3, areas.chat_inner.y + 1),
            MouseAction::Timeline
        );
        assert_eq!(
            mouse_click_action(&app, &areas, areas.composer.x + 3, areas.composer.y + 1),
            MouseAction::Compose
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mouse_click_and_wheel_on_timeline_and_composer() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        let area = Rect::new(0, 0, 100, 30);
        let areas = tui_areas(area, 0, PaneLayout::Split, Focus::Chats);
        let mouse = |kind, x, y| MouseEvent {
            kind,
            column: x,
            row: y,
            modifiers: KeyModifiers::NONE,
        };
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse(
                MouseEventKind::Down(MouseButton::Left),
                areas.chat_inner.x + 2,
                areas.chat_inner.y + 1,
            ),
        )
        .await
        .unwrap();
        assert_eq!(app.focus, Focus::Timeline);

        handle_mouse(
            &mut app,
            &client,
            area,
            mouse(
                MouseEventKind::ScrollUp,
                areas.chat_inner.x + 2,
                areas.chat_inner.y + 1,
            ),
        )
        .await
        .unwrap();
        assert_eq!(app.scroll_up, 3);
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse(
                MouseEventKind::ScrollDown,
                areas.chat_inner.x + 2,
                areas.chat_inner.y + 1,
            ),
        )
        .await
        .unwrap();
        assert_eq!(app.scroll_up, 0);

        app.chats[0].can_send = false;
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse(
                MouseEventKind::Down(MouseButton::Left),
                areas.composer.x + 2,
                areas.composer.y + 1,
            ),
        )
        .await
        .unwrap();
        assert_ne!(app.focus, Focus::Compose);
        assert!(app.status.contains("read-only"));
    }

    fn two_chats_app() -> App {
        let mut app = sample_app();
        app.chats.push(ChatRow {
            id: 11,
            name: "Bob".into(),
            preview: "yo".into(),
            contact_request: false,
            can_send: true,
        });
        app
    }

    fn mouse_at(kind: MouseEventKind, x: u16, y: u16) -> MouseEvent {
        MouseEvent {
            kind,
            column: x,
            row: y,
            modifiers: KeyModifiers::NONE,
        }
    }

    async fn press_enter(app: &mut App, client: &core_client::Client) {
        handle_key(
            app,
            client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn wheel_over_chat_list_while_composing_keeps_the_draft_chat() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = two_chats_app();
        app.focus = Focus::Compose;
        app.composer = "for Alice".into();
        sync_composer_chat(&mut app);
        let area = Rect::new(0, 0, 100, 30);
        let areas = tui_areas(area, 1, PaneLayout::Split, Focus::Compose);
        for kind in [MouseEventKind::ScrollDown, MouseEventKind::ScrollUp] {
            handle_mouse(
                &mut app,
                &client,
                area,
                mouse_at(kind, areas.list_inner.x + 2, areas.list_inner.y),
            )
            .await
            .unwrap();
            sync_composer_chat(&mut app);
            assert_eq!(app.chat_state.selected(), Some(0));
            assert_eq!(selected_chat(&app).map(|c| c.id), Some(10));
            assert_eq!(app.composer, "for Alice");
            assert_eq!(app.focus, Focus::Compose);
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn clicking_another_chat_while_composing_does_not_carry_the_draft() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = two_chats_app();
        app.focus = Focus::Compose;
        app.composer = "for Alice".into();
        sync_composer_chat(&mut app);
        let area = Rect::new(0, 0, 100, 30);
        let areas = tui_areas(area, 1, PaneLayout::Split, Focus::Compose);
        // Second chat: each list item is two rows.
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse_at(
                MouseEventKind::Down(MouseButton::Left),
                areas.list_inner.x + 2,
                areas.list_inner.y + 2,
            ),
        )
        .await
        .ok(); // sample chats are not in this empty profile
        sync_composer_chat(&mut app);
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(11));
        // Bob has no draft of his own, so Alice's text is not in the composer.
        assert!(app.composer.is_empty(), "{:?}", app.composer);
        assert_eq!(app.drafts.get(&10).map(String::as_str), Some("for Alice"));

        // Enter in Bob sends nothing of Alice's draft.
        app.focus = Focus::Compose;
        press_enter(&mut app, &client).await;
        assert!(app.pending_send.is_none());
        assert!(!app.status.starts_with("sent"), "{}", app.status);

        // Back on Alice, her draft is still there.
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse_at(
                MouseEventKind::Down(MouseButton::Left),
                areas.list_inner.x + 2,
                areas.list_inner.y,
            ),
        )
        .await
        .ok(); // sample chats are not in this empty profile
        sync_composer_chat(&mut app);
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(10));
        assert_eq!(app.composer, "for Alice");
    }

    async fn press_key(app: &mut App, client: &core_client::Client, code: KeyCode) {
        handle_key(
            app,
            client,
            KeyEvent::new(code, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
    }

    /// Two real group chats; "Written to" is open. Returns the ids of the
    /// chat that is open and of the other one.
    async fn app_with_open_chat(client: &mut core_client::Client) -> (App, u32, u32) {
        let account = client.accounts.add_account().await.unwrap();
        let mut app = sample_app();
        app.account = Some(account);
        let ctx = client.context(app.account).unwrap();
        let open = core_client::new_group(&ctx, "Written to").await.unwrap();
        let other = core_client::new_group(&ctx, "Bystander").await.unwrap();
        app.chats.clear();
        app.msgs.clear();
        app.chat_state.select(None);
        reload_chats(&mut app, client).await.unwrap();
        select_loaded_chat_by_id(&mut app, open);
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(open));
        (app, open, other)
    }

    /// The open chat is archived on another device in the middle of a
    /// sentence: the rest of it and Enter must not reach another chat.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn typing_does_not_follow_a_vanished_chat_into_another_one() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let (mut app, open, other) = app_with_open_chat(&mut client).await;
        let ctx = client.context(app.account).unwrap();
        app.focus = Focus::Compose;
        app.composer = "see you ".into();
        let before = core_client::messages(&ctx, other, PAGE, None)
            .await
            .unwrap()
            .len();

        let archived = deltachat::chat::ChatVisibility::Archived;
        ChatId::new(open)
            .set_visibility(&ctx, archived)
            .await
            .unwrap();
        reload_chats(&mut app, &client).await.unwrap();
        assert_ne!(app.focus, Focus::Compose);
        assert!(app.status.contains("is gone"), "{}", app.status);

        // "i" would open the composer of the chat selected now, "q" would quit.
        for c in "in the bar, quick".chars() {
            press_key(&mut app, &client, KeyCode::Char(c)).await;
        }
        press_key(&mut app, &client, KeyCode::Enter).await;
        assert_ne!(app.focus, Focus::Compose);
        assert!(!app.quit);
        assert!(app.composer.is_empty(), "{:?}", app.composer);
        assert!(app.status.contains("is gone"), "{}", app.status);
        let after = core_client::messages(&ctx, other, PAGE, None)
            .await
            .unwrap()
            .len();
        assert_eq!(after, before);

        // Esc confirms the notice, then keys work again.
        press_key(&mut app, &client, KeyCode::Esc).await;
        assert!(app.status.is_empty(), "{}", app.status);
        press_key(&mut app, &client, KeyCode::Char('i')).await;
        assert_eq!(app.focus, Focus::Compose);
        assert!(app.composer.is_empty(), "{:?}", app.composer);
        app.focus = Focus::Chats;

        // The draft comes back together with its chat.
        let normal = deltachat::chat::ChatVisibility::Normal;
        ChatId::new(open)
            .set_visibility(&ctx, normal)
            .await
            .unwrap();
        reload_chats(&mut app, &client).await.unwrap();
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(other));
        select_loaded_chat_by_id(&mut app, open);
        assert_eq!(app.composer, "see you ");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_vanished_chat_is_reported_while_reading_too() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let (mut app, open, _) = app_with_open_chat(&mut client).await;
        let ctx = client.context(app.account).unwrap();
        app.focus = Focus::Timeline;
        ChatId::new(open).delete(&ctx).await.unwrap();
        reload_chats(&mut app, &client).await.unwrap();
        assert_eq!(app.focus, Focus::Chats);
        assert!(app.status.contains("is gone"), "{}", app.status);
        // Nothing was being typed, so keys are not held back.
        press_key(&mut app, &client, KeyCode::Char('?')).await;
        assert!(app.show_help);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reload_keeps_composing_while_the_open_chat_is_still_listed() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let (mut app, open, other) = app_with_open_chat(&mut client).await;
        let ctx = client.context(app.account).unwrap();
        app.focus = Focus::Compose;
        app.composer = "still here".into();
        ChatId::new(other).delete(&ctx).await.unwrap();
        reload_chats(&mut app, &client).await.unwrap();
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(open));
        assert_eq!(app.focus, Focus::Compose);
        assert_eq!(app.composer, "still here");
        assert!(app.status.is_empty(), "{}", app.status);
    }

    /// `n` opens the composer without any chat. The first chat to appear
    /// must not become the recipient of what is being typed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_first_chat_does_not_take_over_an_open_composer() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let account = client.accounts.add_account().await.unwrap();
        let ctx = client.context(Some(account)).unwrap();
        let mut app = sample_app();
        app.account = Some(account);
        app.chats.clear();
        app.msgs.clear();
        app.chat_state.select(None);
        open_slash_prefill(&mut app, "/new ");
        core_client::new_group(&ctx, "Incoming").await.unwrap();
        reload_chats(&mut app, &client).await.unwrap();
        assert_eq!(app.chats.len(), 1);
        assert_eq!(selected_chat(&app).map(|c| c.id), None);
        assert_eq!(app.focus, Focus::Compose);
        assert_eq!(app.composer, "/new ");
        // Out of the composer, the next reload selects a chat as usual.
        app.focus = Focus::Chats;
        reload_chats(&mut app, &client).await.unwrap();
        assert_eq!(app.chat_state.selected(), Some(0));
    }

    /// `/new` for an archived contact: the TUI has no archive view, so the
    /// chat comes back to the list and is the one that is open afterwards.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn new_and_join_open_an_archived_chat() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let (mut app, previous, _) = app_with_open_chat(&mut client).await;
        let ctx = client.context(app.account).unwrap();
        let archived = deltachat::chat::ChatVisibility::Archived;

        let ada = core_client::start_chat_by_addr(&ctx, "ada@example.org", "Ada")
            .await
            .unwrap();
        ChatId::new(ada)
            .set_visibility(&ctx, archived)
            .await
            .unwrap();
        let cmd = crate::slash::LocalCmd::NewChat {
            addr: "ada@example.org".into(),
            name: String::new(),
        };
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.status.starts_with("chat opened"), "{}", app.status);
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(ada));

        // An invite to a group this account is already in returns that group.
        select_loaded_chat_by_id(&mut app, previous);
        let group = core_client::new_group(&ctx, "Hikers").await.unwrap();
        let grpid = deltachat::chat::Chat::load_from_db(&ctx, ChatId::new(group))
            .await
            .unwrap()
            .grpid;
        let invite = format!(
            "https://i.delta.chat/#{}&v=3&x={grpid}&i=abcdefghijk&s=lmnopqrstuv\
             &a=bob%40example.org&n=Bob&g=Hikers",
            "AB".repeat(20)
        );
        ChatId::new(group)
            .set_visibility(&ctx, archived)
            .await
            .unwrap();
        let cmd = crate::slash::LocalCmd::Join { code: invite };
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.status.starts_with("joined"), "{}", app.status);
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(group));

        // A group is always new, so it is listed right away.
        let cmd = crate::slash::LocalCmd::NewGroup {
            name: "Fresh".into(),
        };
        run_local_command(&mut app, &client, cmd).await;
        assert_eq!(
            selected_chat(&app).map(|c| c.name.clone()).as_deref(),
            Some("Fresh")
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_command_chat_that_is_not_listed_is_not_reported_as_open() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let (mut app, previous, _) = app_with_open_chat(&mut client).await;
        let ctx = client.context(app.account).unwrap();
        app.focus = Focus::Compose;
        assert!(!open_command_chat(&mut app, &client, &ctx, 9999).await);
        assert_eq!(selected_chat(&app).map(|c| c.id), Some(previous));
        assert_eq!(app.focus, Focus::Chats);
        assert!(app.status.contains("not opened"), "{}", app.status);
    }

    #[test]
    fn each_chat_keeps_its_own_draft_across_keyboard_switches() {
        let mut app = two_chats_app();
        sync_composer_chat(&mut app);
        app.composer = "alice draft".into();
        app.chat_state.select(Some(1));
        sync_composer_chat(&mut app);
        assert!(app.composer.is_empty());
        app.composer = "bob draft".into();
        app.chat_state.select(Some(0));
        sync_composer_chat(&mut app);
        assert_eq!(app.composer, "alice draft");
        app.chat_state.select(Some(1));
        sync_composer_chat(&mut app);
        assert_eq!(app.composer, "bob draft");
    }

    fn render_at(app: &mut App, w: u16, h: u16) -> Vec<String> {
        let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
        term.draw(|f| draw(f, app)).unwrap();
        let buf = term.backend().buffer().clone();
        buf.content()
            .chunks((w as usize).max(1))
            .map(|row| row.iter().map(|c| c.symbol()).collect::<String>())
            .collect()
    }

    fn press(app: &mut App, code: KeyCode) {
        if app.preview.is_some() {
            app.preview = None;
            return;
        }
        if app.show_help {
            app.show_help = false;
            return;
        }
        if app.focus == Focus::Compose {
            match code {
                KeyCode::Esc => app.focus = Focus::Timeline,
                KeyCode::Enter => app.focus = Focus::Timeline,
                KeyCode::Backspace => {
                    app.composer.pop();
                }
                KeyCode::Char(c) => app.composer.push(c),
                _ => {}
            }
            return;
        }
        view_key(app, code);
    }

    #[test]
    fn layout_resolution() {
        assert_eq!(resolve_layout(LayoutMode::Auto, 48), PaneLayout::Single);
        assert_eq!(resolve_layout(LayoutMode::Auto, 79), PaneLayout::Single);
        assert_eq!(resolve_layout(LayoutMode::Auto, 80), PaneLayout::Split);
        assert_eq!(resolve_layout(LayoutMode::Auto, 120), PaneLayout::Split);
        for w in [1, 20, 48, 79, 80, 120, 400] {
            assert_eq!(resolve_layout(LayoutMode::Split, w), PaneLayout::Split);
            assert_eq!(resolve_layout(LayoutMode::Single, w), PaneLayout::Single);
        }
    }

    #[test]
    fn portrait_chat_list_is_full_width_without_composer() {
        let mut app = sample_app();
        app.layout = LayoutMode::Auto;
        let rows = render_at(&mut app, 48, 30);
        let screen = rows.join("\n");
        assert_eq!(app.pane_layout(), PaneLayout::Single);
        assert!(
            rows[0].starts_with('\u{250c}') && rows[0].ends_with('\u{2510}'),
            "{}",
            rows[0]
        );
        assert!(rows[0].contains("Chats"));
        assert!(screen.contains("Alice"));
        assert!(screen.contains("hi"));
        assert!(!screen.contains("Compose"), "{screen}");
        assert!(!screen.contains("hello"), "{screen}");
        assert!(
            rows[29].contains("select") && rows[29].contains("? help"),
            "{}",
            rows[29]
        );
    }

    #[test]
    fn portrait_chat_history_shows_messages_composer_and_back_hint() {
        let mut app = sample_app();
        app.layout = LayoutMode::Auto;
        app.focus = Focus::Timeline;
        let rows = render_at(&mut app, 48, 30);
        let screen = rows.join("\n");
        assert!(
            rows[0].contains("Alice") && rows[0].contains("Esc: chats"),
            "{}",
            rows[0]
        );
        assert!(!screen.contains("Chats "), "{screen}");
        assert!(screen.contains("hello") && screen.contains("world"));
        assert!(screen.contains("Compose (i)"));
        assert!(
            rows[29].contains("Esc chats") && rows[29].contains("i write"),
            "{}",
            rows[29]
        );
        // Full width.
        assert!(rows[0].starts_with('\u{250c}') && rows[0].trim_end().ends_with('\u{2510}'));
    }

    #[test]
    fn desktop_auto_keeps_the_split() {
        let mut app = sample_app();
        app.layout = LayoutMode::Auto;
        let rows = render_at(&mut app, 120, 36);
        let screen = rows.join("\n");
        assert_eq!(app.pane_layout(), PaneLayout::Split);
        assert!(
            rows[0].contains("Chats") && rows[0].contains("Alice"),
            "{}",
            rows[0]
        );
        assert!(!rows[0].contains("Esc: chats"));
        assert!(screen.contains("hello"));
        assert!(screen.contains("Compose (i)"));
        assert!(
            rows[35].contains("L layout")
                && rows[35].contains("? help")
                && rows[35].contains("P receive"),
            "{}",
            rows[35]
        );
        // Same picture as an explicit split.
        let mut forced = sample_app();
        forced.layout = LayoutMode::Split;
        assert_eq!(rows, render_at(&mut forced, 120, 36));
    }

    #[test]
    fn forced_split_on_a_narrow_terminal_still_splits_with_compact_hints() {
        let mut app = sample_app();
        app.layout = LayoutMode::Split;
        let rows = render_at(&mut app, 48, 30);
        assert!(rows[0].contains("Chats"), "{}", rows[0]);
        assert!(rows.join("\n").contains("Compose"));
        assert!(rows[29].contains("? help"), "{}", rows[29]);
        assert!(rows[29].chars().count() <= 48);
    }

    #[test]
    fn forced_single_on_desktop_is_one_pane() {
        let mut app = sample_app();
        app.layout = LayoutMode::Single;
        let rows = render_at(&mut app, 120, 36);
        assert!(!rows.join("\n").contains("Compose"));
        app.focus = Focus::Timeline;
        let rows = render_at(&mut app, 120, 36);
        assert!(rows[0].contains("Esc: chats"), "{}", rows[0]);
    }

    #[test]
    fn tiny_terminals_do_not_panic() {
        for (w, h) in [(20, 10), (19, 10), (20, 7), (1, 1), (0, 0), (5, 3), (48, 4)] {
            for focus in [Focus::Chats, Focus::Timeline, Focus::Compose] {
                for layout in [LayoutMode::Auto, LayoutMode::Split, LayoutMode::Single] {
                    let mut app = sample_app();
                    app.focus = focus;
                    app.layout = layout;
                    app.composer = "some text that wraps\nmore".into();
                    app.show_help = true;
                    app.preview = Some(Preview::Text("[image]".into()));
                    let _ = render_at(&mut app, w, h);
                    app.preview = None;
                    let _ = render_at(&mut app, w, h);
                }
            }
            let ob = Onboard {
                custom: true,
                relay: "nine.testrun.org".into(),
                name: "P".into(),
                field: ObField::Relay,
                status: String::new(),
                busy: false,
            };
            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            term.draw(|f| draw_onboard(f, &ob)).unwrap();
            let ui = ReceiveUi {
                qr_blocks: crate::qr::render_half_blocks("DCACCEPT1:demo").unwrap(),
                device_name: "MyTermux".into(),
                lan_active: true,
                pending_tap: Some(("Phone".into(), "123456".into())),
                confirmed_tap: None,
                progress_permille: None,
                note: String::new(),
            };
            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            term.draw(|f| draw_receive_overlay(f, &ui)).unwrap();
        }
    }

    #[test]
    fn help_overlay_fits_portrait_and_wraps() {
        let mut app = sample_app();
        app.layout = LayoutMode::Auto;
        app.show_help = true;
        let rows = render_at(&mut app, 48, 30);
        let screen = rows.join("\n");
        assert!(screen.contains("Help"), "{screen}");
        assert!(
            screen.contains("layout: auto -> single -> split")
                || screen.contains("single -> split"),
            "{screen}"
        );
        assert!(screen.contains("--layout auto|split|single"), "{screen}");
        assert!(screen.contains("receive a profile"), "{screen}");
        // Wrapped help is sized to fit: the last line is visible.
        assert!(screen.contains("any key closes"), "{screen}");
        for (w, h) in [(48, 30), (120, 36), (20, 10), (22, 9)] {
            let mut app = sample_app();
            app.show_help = true;
            let rows = render_at(&mut app, w, h);
            assert!(rows.iter().all(|r| r.chars().count() == w as usize));
        }
    }

    #[test]
    fn help_two_columns_align_and_fit_80x24() {
        let render_help = |w: u16, h: u16| {
            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            term.draw(draw_help).unwrap();
            term.backend().buffer().clone()
        };
        let row_text = |buf: &ratatui::buffer::Buffer, y: u16| {
            (0..buf.area.width)
                .map(|x| buf[(x, y)].symbol())
                .collect::<String>()
        };

        // Full table and both footer lines fit on a standard 80x24 terminal and on 48x30.
        for (w, h) in [(80u16, 24u16), (48u16, 30u16)] {
            let buf = render_help(w, h);
            let full: String = (0..h)
                .map(|y| row_text(&buf, y))
                .collect::<Vec<_>>()
                .join("\n");
            assert!(full.contains("update"), "{w}x{h} missing last row:\n{full}");
            assert!(
                full.contains("any key closes"),
                "{w}x{h} missing footer:\n{full}"
            );
            assert!(
                full.contains("--layout auto|split|single"),
                "{w}x{h} missing flag footer:\n{full}"
            );
        }

        // Index by chars (every glyph in Help is 1 cell wide) rather than UTF-8 byte offsets.
        let chars_of = |buf: &ratatui::buffer::Buffer, y: u16| -> Vec<char> {
            row_text(buf, y).chars().collect()
        };
        let pos_of = |cs: &[char], sub: &str, before: usize| -> Option<usize> {
            let t: Vec<char> = sub.chars().collect();
            cs[..before]
                .windows(t.len())
                .position(|w| w == t.as_slice())
        };
        let rpos_of = |cs: &[char], sub: &str, before: usize| -> Option<usize> {
            let t: Vec<char> = sub.chars().collect();
            cs[..before]
                .windows(t.len())
                .rposition(|w| w == t.as_slice())
        };

        let buf = render_help(90, 36);
        let mut key_xs = Vec::new();
        let mut desc_xs = Vec::new();
        for (k, d) in [
            ("Tab, h/l", "switch pane"),
            ("/group", "create a group chat"),
            ("Enter", "open chat"),
            ("L", "layout: auto -> single -> split"),
        ] {
            let y = (0..36u16)
                .find(|&y| pos_of(&chars_of(&buf, y), d, 90).is_some())
                .unwrap();
            let cs = chars_of(&buf, y);
            let d_idx = pos_of(&cs, d, cs.len()).unwrap();
            desc_xs.push(d_idx);
            key_xs.push(rpos_of(&cs, k, d_idx).unwrap());
        }
        assert!(
            key_xs.windows(2).all(|w| w[0] == w[1]),
            "key xs: {key_xs:?}"
        );
        assert!(
            desc_xs.windows(2).all(|w| w[0] == w[1]),
            "desc xs: {desc_xs:?}"
        );
        assert_eq!(desc_xs[0] - key_xs[0], 10, "key column width");

        let y0 = (0..36u16)
            .find(|&y| pos_of(&chars_of(&buf, y), "select chat or message row", 90).is_some())
            .unwrap();
        let first_cs = chars_of(&buf, y0);
        let border_x = first_cs.iter().position(|c| *c == '│').unwrap();
        assert_eq!(
            key_xs[0],
            border_x + 2,
            "border + 1 col horizontal padding before key"
        );

        // Wrapped descriptions keep continuation lines in the description column.
        let narrow = render_help(40, 30);
        let ny = (0..30u16)
            .find(|&y| pos_of(&chars_of(&narrow, y), "select chat or", 40).is_some())
            .unwrap();
        let first_cs = chars_of(&narrow, ny);
        let d_col = pos_of(&first_cs, "select chat or", first_cs.len()).unwrap();
        let cont_cs = chars_of(&narrow, ny + 1);
        let inner_start = cont_cs.iter().position(|c| *c == '│').unwrap() + 2;
        assert!(
            cont_cs[inner_start..d_col].iter().all(|c| *c == ' '),
            "continuation indents to desc col: {cont_cs:?}"
        );
        assert_ne!(
            narrow[(d_col as u16, ny + 1)].symbol(),
            " ",
            "description continues at desc column: {cont_cs:?}"
        );
    }

    #[test]
    fn single_pane_navigation() {
        let mut app = sample_app();
        app.layout = LayoutMode::Single;
        app.width = 48;
        assert!(app.focus == Focus::Chats);
        press(&mut app, KeyCode::Enter);
        assert!(app.focus == Focus::Timeline);
        // Esc in the composer goes to the history, the next Esc to the chats.
        press(&mut app, KeyCode::Char('i'));
        assert!(app.focus == Focus::Compose);
        press(&mut app, KeyCode::Esc);
        assert!(app.focus == Focus::Timeline);
        press(&mut app, KeyCode::Esc);
        assert!(app.focus == Focus::Chats);
        // b from the history.
        press(&mut app, KeyCode::Enter);
        press(&mut app, KeyCode::Char('b'));
        assert!(app.focus == Focus::Chats);
        // Tab cycles list <-> history.
        press(&mut app, KeyCode::Tab);
        assert!(app.focus == Focus::Timeline);
        press(&mut app, KeyCode::Tab);
        assert!(app.focus == Focus::Chats);
        // h / l move between list and history.
        press(&mut app, KeyCode::Char('l'));
        assert!(app.focus == Focus::Timeline);
        press(&mut app, KeyCode::Char('h'));
        assert!(app.focus == Focus::Chats);
    }

    #[test]
    fn split_navigation_is_unchanged() {
        let mut app = sample_app();
        app.layout = LayoutMode::Split;
        // Enter on the chat list composes, as before.
        press(&mut app, KeyCode::Enter);
        assert!(app.focus == Focus::Compose);
        press(&mut app, KeyCode::Esc);
        assert!(app.focus == Focus::Timeline);
        // Esc and b in the history do nothing in split mode.
        press(&mut app, KeyCode::Esc);
        assert!(app.focus == Focus::Timeline);
        press(&mut app, KeyCode::Char('b'));
        assert!(app.focus == Focus::Timeline);
        press(&mut app, KeyCode::Tab);
        assert!(app.focus == Focus::Chats);
    }

    #[test]
    fn typing_esc_and_b_in_the_composer_is_text_or_leave() {
        let mut app = sample_app();
        app.layout = LayoutMode::Single;
        app.focus = Focus::Compose;
        press(&mut app, KeyCode::Char('b'));
        assert_eq!(app.composer, "b");
        assert!(app.focus == Focus::Compose);
    }

    #[test]
    fn layout_toggle_cycles_and_notes_it() {
        let mut app = sample_app();
        app.layout = LayoutMode::Auto;
        app.width = 48;
        press(&mut app, KeyCode::Char('L'));
        assert_eq!(app.layout, LayoutMode::Single);
        assert_eq!(app.status, "layout: single pane");
        press(&mut app, KeyCode::Char('L'));
        assert_eq!(app.layout, LayoutMode::Split);
        assert_eq!(app.status, "layout: split");
        press(&mut app, KeyCode::Char('L'));
        assert_eq!(app.layout, LayoutMode::Auto);
        assert_eq!(app.status, "layout: auto (single pane)");
        app.width = 120;
        app.layout = LayoutMode::Split;
        press(&mut app, KeyCode::Char('L'));
        assert_eq!(app.status, "layout: auto (split)");
        // Lowercase l still switches pane.
        app.focus = Focus::Chats;
        press(&mut app, KeyCode::Char('l'));
        assert!(app.focus == Focus::Timeline);
    }

    #[test]
    fn help_key_opens_and_any_key_closes() {
        let mut app = sample_app();
        press(&mut app, KeyCode::Char('?'));
        assert!(app.show_help);
        press(&mut app, KeyCode::Char('q'));
        assert!(!app.show_help && !app.quit);
        // In the composer ? is text.
        app.focus = Focus::Compose;
        press(&mut app, KeyCode::Char('?'));
        assert!(!app.show_help && app.composer == "?");
    }

    #[test]
    fn empty_chat_list_enter_stays_on_the_list() {
        let mut app = sample_app();
        app.layout = LayoutMode::Single;
        app.chats.clear();
        app.chat_state.select(None);
        press(&mut app, KeyCode::Enter);
        assert!(app.focus == Focus::Chats);
    }

    #[test]
    fn single_pane_mouse_only_hits_the_visible_pane() {
        let mut app = two_chats_app();
        app.layout = LayoutMode::Single;
        app.width = 48;
        let area = Rect::new(0, 0, 48, 30);

        // Chat list view: the whole pane is the list, no composer.
        app.focus = Focus::Chats;
        let areas = app_areas(&app, area);
        assert!(areas.show_list && !areas.show_chat && !areas.show_composer);
        assert_eq!(
            mouse_click_action(&app, &areas, 40, areas.list_inner.y + 2),
            MouseAction::SelectChat(1)
        );
        assert_eq!(
            mouse_click_action(&app, &areas, 10, areas.composer.y),
            MouseAction::Ignore
        );

        // Open chat view: the same spot is the timeline, never a chat row,
        // so a click cannot silently switch to another chat.
        app.focus = Focus::Timeline;
        let areas = app_areas(&app, area);
        assert!(!areas.show_list && areas.show_chat && areas.show_composer);
        assert_eq!(
            mouse_click_action(&app, &areas, 40, areas.chat_inner.y + 2),
            MouseAction::Timeline
        );
        assert_eq!(
            mouse_click_action(&app, &areas, 10, areas.composer.y + 1),
            MouseAction::Compose
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn single_pane_wheel_in_open_chat_keeps_the_selection() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = two_chats_app();
        app.layout = LayoutMode::Single;
        app.width = 48;
        app.focus = Focus::Timeline;
        let area = Rect::new(0, 0, 48, 30);
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse_at(MouseEventKind::ScrollUp, 20, 5),
        )
        .await
        .unwrap();
        assert_eq!(app.chat_state.selected(), Some(0));
        assert_eq!(app.scroll_up, 3);

        // Help overlay: a click only closes it.
        app.show_help = true;
        app.focus = Focus::Chats;
        handle_mouse(
            &mut app,
            &client,
            area,
            mouse_at(MouseEventKind::Down(MouseButton::Left), 10, 3),
        )
        .await
        .unwrap();
        assert!(!app.show_help);
        assert_eq!(app.chat_state.selected(), Some(0));
        assert_eq!(app.focus, Focus::Chats);
    }

    #[test]
    fn receive_overlay_narrow_title_fits() {
        let ui = ReceiveUi {
            qr_blocks: crate::qr::render_half_blocks("DCACCEPT1:demo").unwrap(),
            device_name: "MyTermux".into(),
            lan_active: true,
            pending_tap: Some(("Phone".into(), "123456".into())),
            confirmed_tap: None,
            progress_permille: None,
            note: String::new(),
        };
        let rows = render_receive_rows(&ui, 40, 20);
        assert!(rows[0].contains("Receive profile (Esc)"), "{}", rows[0]);
        let joined = rows.join("\n");
        assert!(joined.contains("123456"), "{joined}");
        let wide = render_receive_rows(&ui, 80, 24);
        assert!(
            wide[0].contains("Transfer profile from another device"),
            "{}",
            wide[0]
        );
    }

    #[test]
    fn hotkeys_stay_visible_when_status_is_set() {
        let mut app = sample_app();
        app.status = "sent message 7".into();
        app.layout = LayoutMode::Split;
        app.width = 120;
        let mut term = Terminal::new(TestBackend::new(120, 30)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer().clone();
        let row = |y: usize| -> String {
            buf.content()[y * 120..(y + 1) * 120]
                .iter()
                .map(|c| c.symbol())
                .collect::<String>()
        };
        assert!(
            row(28).contains("sent message 7"),
            "status row: {}",
            row(28)
        );
        assert!(
            row(29).contains("? help") && row(29).contains("q quit"),
            "hints row: {}",
            row(29)
        );
    }

    fn push_test_msg(app: &mut App, id: u32, text: &str) {
        app.msgs.push(MsgRow {
            id,
            chat_id: 10,
            from: "Bob".into(),
            outgoing: false,
            timestamp: 1_700_000_100,
            text: text.into(),
            attachment: None,
            image_path: None,
            is_image: false,
            mention: None,
            quote: None,
        });
    }

    #[test]
    fn message_row_selection_moves_and_highlights_wrapped_rows() {
        let mut app = sample_app();
        app.msgs.clear();
        push_test_msg(&mut app, 1, "first body");
        push_test_msg(&mut app, 2, "second body");
        app.msgs[1].quote = Some("quoted line".into());
        push_test_msg(&mut app, 3, "third body");
        assert_eq!(app.msg_selected, None);
        move_msg_selection(&mut app, -1);
        assert_eq!(app.msg_selected, Some(2));
        move_msg_selection(&mut app, -1);
        assert_eq!(app.msg_selected, Some(1));

        let mut term = Terminal::new(TestBackend::new(100, 30)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer().clone();
        let screen: Vec<String> = buf
            .content()
            .chunks(100)
            .map(|row| row.iter().map(|c| c.symbol()).collect())
            .collect();
        assert!(
            screen.iter().any(|r| r.contains("\u{2502} quoted line")),
            "{screen:?}"
        );
        let found_row = screen
            .iter()
            .position(|r| r.contains("second body"))
            .unwrap();
        let areas = app_areas(&app, Rect::new(0, 0, 100, 30));
        let cx = areas.chat_inner.x as usize + 2;
        assert_eq!(buf.content()[found_row * 100 + cx].bg, BG_SELECTED);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn reply_attach_esc_cancels_banner_before_leaving_composer() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Timeline;
        app.msg_selected = Some(0);
        attach_reply_selected(&mut app);
        assert_eq!(app.focus, Focus::Compose);
        assert_eq!(app.reply_to.as_ref().map(|r| r.msg_id), Some(1));
        let mut term = Terminal::new(TestBackend::new(80, 24)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let s: String = term
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(s.contains("Reply to Alice"), "{s}");

        let esc = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        handle_key(
            &mut app,
            &client,
            esc,
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(app.reply_to.is_none(), "first Esc clears reply banner");
        assert_eq!(app.focus, Focus::Compose, "first Esc keeps composer open");
        handle_key(
            &mut app,
            &client,
            esc,
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.focus, Focus::Timeline, "second Esc leaves composer");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn mention_popup_enter_inserts_token_instead_of_sending() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer = "hi @al".into();
        app.members = vec![crate::mentions::Member {
            id: 2,
            name: "Alice".into(),
            code: "C0FE".into(),
        }];
        assert_eq!(mention_candidates_for(&app).len(), 1);
        let mut term = Terminal::new(TestBackend::new(80, 24)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let s: String = term
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(s.contains("Mention"), "{s}");

        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.composer, "hi @Alice (C0FE) ");
        assert_eq!(app.focus, Focus::Compose);
        assert!(
            mention_candidates_for(&app).is_empty(),
            "popup closes after insert"
        );

        app.composer = "@al".into();
        assert_eq!(mention_candidates_for(&app).len(), 1);
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(mention_candidates_for(&app).is_empty());
        assert_eq!(
            app.focus,
            Focus::Compose,
            "Esc on mention popup stays in composer"
        );
        assert_eq!(app.composer, "@al");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn slash_menu_inserts_first_then_enter_executes_local_command() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer = "/inv".into();
        assert_eq!(slash_candidates_for(&app).len(), 1);

        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.composer, "/invite ", "menu Enter only inserts command");
        assert_eq!(app.requested_overlay, None, "insert never auto-runs");

        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            app.requested_overlay,
            Some(TuiOverlayRequest::InviteQr(Some(app.chats[0].id)))
        );
        assert!(app.composer.is_empty(), "executed command clears composer");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn slash_usage_error_keeps_composer_and_bot_commands_pass_through() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer = "/group ".into();
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(app.status.contains("usage: /group"), "{}", app.status);
        assert_eq!(app.composer, "/group ", "usage error keeps text to fix");
        assert_eq!(app.focus, Focus::Compose);

        // Unknown / token (/start bot command) is treated as ordinary text:
        // with no account context the send fails and keeps text + focus to fix.
        app.composer = "/start".into();
        app.slash_dismissed = true;
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.requested_overlay, None);
        assert_eq!(app.focus, Focus::Compose);
        assert_eq!(app.composer, "/start");
    }

    #[test]
    fn chrome_and_about_and_invite_render() {
        let mut app = sample_app();
        let screen = render(&mut app);
        assert!(screen.contains("Velta · Chats"), "{screen}");
        let about: String = about_lines()
            .iter()
            .flat_map(|l| l.spans.iter().map(|s| s.content.as_ref()))
            .collect();
        assert!(about.contains("Velta CLI v"), "{about}");
        assert!(about.contains("Slash command menu"), "{about}");

        let qr_blocks = crate::qr::render_half_blocks("https://velta.cc/join/?demo").unwrap();
        let mut term = Terminal::new(TestBackend::new(100, 50)).unwrap();
        term.draw(|f| draw_invite_qr(f, &qr_blocks, "https://velta.cc/join/?demo"))
            .unwrap();
        let s: String = term
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(s.contains("Invite QR"), "{s}");
        assert!(s.contains("https://velta.cc/join/?demo"), "{s}");
    }

    #[test]
    fn wrap_row_cache_matches_full_paragraph_counts_and_old_highlight() {
        let mut app = sample_app();
        app.msgs.clear();
        push_test_msg(&mut app, 1, "short");
        push_test_msg(
            &mut app,
            2,
            "a very long message body with several words that wraps across multiple rows at narrow widths and even wider panes",
        );
        app.msgs[1].quote = Some("quoted context line that is fairly long and wraps too".into());
        push_test_msg(
            &mut app,
            3,
            "unicode: привет мир, 👋 emoji width and wrapping behavior",
        );
        push_test_msg(&mut app, 4, "");
        app.msgs[3].attachment = Some("[image: picture-with-a-long-name.png, 120 KB]".into());

        for w in [1u16, 7, 20, 45, 100] {
            let cached = msg_row_counts(&mut app.wrap_rows_cache, &app.msgs, w);
            let fresh = msg_row_counts(&mut HashMap::new(), &app.msgs, w);
            assert_eq!(
                cached, fresh,
                "cache hit must equal fresh count at width {w}"
            );
            let all_lines: Vec<Line> = app.msgs.iter().flat_map(|m| msg_lines(m, w)).collect();
            let full_total = Paragraph::new(all_lines.clone())
                .wrap(Wrap { trim: false })
                .line_count(w);
            assert_eq!(cached.iter().sum::<usize>(), full_total, "total at {w}");

            let mut line_starts = Vec::with_capacity(app.msgs.len());
            let mut line_at = 0usize;
            for m in &app.msgs {
                line_starts.push(line_at);
                line_at += msg_lines(m, w).len();
            }
            let trailing_rows = Paragraph::new(vec![Line::default()])
                .wrap(Wrap { trim: false })
                .line_count(w);
            for (sel, &line_start) in line_starts.iter().enumerate() {
                let g_len = msg_lines(&app.msgs[sel], w).len();
                let end = line_start + g_len.saturating_sub(1).max(1);
                let old_ws = Paragraph::new(all_lines[..line_start].to_vec())
                    .wrap(Wrap { trim: false })
                    .line_count(w);
                let old_we = Paragraph::new(all_lines[..end].to_vec())
                    .wrap(Wrap { trim: false })
                    .line_count(w);
                let new_ws: usize = cached[..sel].iter().sum();
                let new_we = (new_ws + cached[sel])
                    .saturating_sub(trailing_rows)
                    .max(new_ws + 1);
                assert_eq!(new_ws, old_ws, "wrapped_start msg {sel} width {w}");
                assert_eq!(new_we, old_we, "wrapped_end msg {sel} width {w}");
            }
        }
    }

    #[test]
    fn wrap_row_cache_caps_and_evicts_per_entry_without_full_clear() {
        let mut app = sample_app();
        app.msgs.clear();
        for i in 0..(WRAP_CACHE_MAX_ENTRIES + 500) {
            push_test_msg(
                &mut app,
                (i + 1) as u32,
                "body text long enough to wrap a little bit at narrow widths",
            );
        }
        let mut cache = HashMap::new();
        let counts1 = msg_row_counts(&mut cache, &app.msgs, 20);
        assert!(
            cache.len() <= WRAP_CACHE_MAX_ENTRIES,
            "cache must stay bounded: {}",
            cache.len()
        );
        let fresh = msg_row_counts(&mut HashMap::new(), &app.msgs, 20);
        assert_eq!(counts1, fresh, "evicted entries recomputed to exact counts");
        // Metadata-only change (attachment change with identical text) invalidates entry.
        app.msgs[0].attachment = Some("attachment-changed".into());
        let updated = msg_row_counts(&mut cache, &app.msgs, 20);
        assert_eq!(
            updated[0],
            msg_row_counts(&mut HashMap::new(), &app.msgs, 20)[0]
        );
    }

    #[test]
    fn wrap_row_cache_invalidates_on_width_and_content_change() {
        let mut app = sample_app();
        app.msgs.clear();
        push_test_msg(&mut app, 1, "hi");
        let mut cache = HashMap::new();
        let first = msg_row_counts(&mut cache, &app.msgs, 10);
        assert_eq!(cache.len(), 1);
        let again = msg_row_counts(&mut cache, &app.msgs, 10);
        assert_eq!(first, again);
        assert_eq!(cache.len(), 1, "same key must not insert duplicates");

        let narrow = msg_row_counts(&mut cache, &app.msgs, 4);
        assert!(narrow[0] >= first[0]);
        assert_eq!(cache.len(), 2, "different width is a separate cache entry");

        app.msgs[0].text = "a much longer body that wraps into several more rows than hi".into();
        let after_edit = msg_row_counts(&mut cache, &app.msgs, 10);
        let fresh = msg_row_counts(&mut HashMap::new(), &app.msgs, 10);
        assert_eq!(after_edit, fresh);
        assert!(after_edit[0] > first[0]);
    }

    #[test]
    fn onboard_masks_dclogin_query_credentials() {
        let ob = Onboard {
            custom: true,
            relay: "dclogin:example.org?email=a%40b.example&password=TOPSECRETPW".into(),
            name: String::new(),
            field: ObField::Relay,
            status: String::new(),
            busy: false,
        };
        let mut term = Terminal::new(TestBackend::new(100, 24)).unwrap();
        term.draw(|f| draw_onboard(f, &ob)).unwrap();
        let s: String = term
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(
            !s.contains("TOPSECRETPW"),
            "dclogin password leaked in onboarding: {s}"
        );
        assert!(
            s.contains("dclogin:example.org"),
            "scheme/host still recognizable: {s}"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn page_up_load_older_error_does_not_escape_or_lose_draft() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        client.accounts.add_account().await.unwrap();
        let mut app = sample_app();
        app.account = core_client::configured_account_ids(&client)
            .await
            .into_iter()
            .next();
        app.chats[0].id = 9999;
        app.focus = Focus::Timeline;
        app.composer = "unsent draft text".into();
        app.composer_chat = Some(9999);
        let res = handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::PageUp, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await;
        assert!(res.is_ok(), "load_older error escaped handle_key: {res:?}");
        assert!(!app.status.is_empty(), "error shown in status line");
        assert!(
            app.status.contains("failed") || app.status.contains("no chat"),
            "status names failure: {}",
            app.status
        );
        assert!(
            app.chats.is_empty(),
            "chat list reloaded from core after failure"
        );
        assert!(
            app.composer.contains("unsent draft text")
                || app.drafts.values().any(|d| d.contains("unsent draft text")),
            "unsent draft lost: composer={:?} drafts={:?}",
            app.composer,
            app.drafts
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn chat_switch_reload_msgs_error_does_not_escape_or_lose_draft() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        client.accounts.add_account().await.unwrap();
        let mut app = two_chats_app();
        app.account = core_client::configured_account_ids(&client)
            .await
            .into_iter()
            .next();
        app.chat_state.select(Some(0));
        app.chats[1].id = 8888;
        app.focus = Focus::Chats;
        app.composer = "draft on ten".into();
        app.composer_chat = Some(10);
        let res = handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Down, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await;
        assert!(res.is_ok(), "reload_msgs error escaped handle_key: {res:?}");
        assert!(!app.status.is_empty(), "error shown in status line");
        assert!(
            app.drafts.get(&10).map(String::as_str) == Some("draft on ten")
                || app.composer == "draft on ten",
            "unsent draft lost: composer={:?} drafts={:?}",
            app.composer,
            app.drafts
        );
    }

    #[test]
    fn onboard_custom_relay_label_says_enter_relay_domain() {
        let ob = Onboard {
            custom: true,
            relay: String::new(),
            name: String::new(),
            field: ObField::Relay,
            status: String::new(),
            busy: false,
        };
        let mut term = Terminal::new(TestBackend::new(100, 24)).unwrap();
        term.draw(|f| draw_onboard(f, &ob)).unwrap();
        let s: String = term
            .backend()
            .buffer()
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect();
        assert!(s.contains("Enter relay domain"), "{s}");
        assert!(!s.contains("Custom relay"), "{s}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn chat_creating_commands_work_with_zero_chats_and_failed_draft_survives() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        client.accounts.add_account().await.unwrap();

        let empty_app = |composer: &str| {
            let mut app = sample_app();
            app.chats.clear();
            app.msgs.clear();
            app.chat_state.select(None);
            app.composer_chat = None;
            app.composer = composer.to_string();
            app.focus = Focus::Compose;
            app
        };

        // `n` prefill opens the composer even when no chat exists.
        let mut app = empty_app("");
        open_slash_prefill(&mut app, "/new ");
        assert_eq!(app.focus, Focus::Compose);
        assert_eq!(app.composer, "/new ");

        // /join with a broken link must reach core (not the chat gate) and keep the draft.
        let mut app = empty_app("/join not-a-valid-invite");
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(
            app.status.starts_with("could not join invite:"),
            "{}",
            app.status
        );
        assert_eq!(app.composer, "/join not-a-valid-invite");

        // /new and /group create a profile's first chats without a selected chat.
        let mut app = empty_app("/new ada@example.org Ada");
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.status.starts_with("chat open"), "{}", app.status);
        assert!(!app.chats.is_empty());
        assert!(app.composer.is_empty(), "successful command clears draft");

        let mut app = empty_app("/group Alpine Hikers");
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.status.starts_with("created group"), "{}", app.status);
        assert!(app.chats.iter().any(|c| c.name == "Alpine Hikers"));
        assert!(app.composer.is_empty());

        // Only /say and /add still require a selected chat, and also keep text.
        let mut app = empty_app("/say hello");
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert_eq!(app.status, "select a chat first for /say");
        assert_eq!(app.composer, "/say hello");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn attach_reports_missing_file_and_keeps_draft_and_reply() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let account = client.accounts.add_account().await.unwrap();
        let ctx = client.context(Some(account)).unwrap();
        deltachat::transport::add_pseudo_transport(&ctx, "me@example.org")
            .await
            .unwrap();
        let chat = core_client::new_group(&ctx, "Attach").await.unwrap();
        let mut app = sample_app();
        app.account = Some(account);
        reload_chats(&mut app, &client).await.unwrap();
        select_loaded_chat_by_id(&mut app, chat);

        let missing = d.path().join("nope.png");
        app.composer = format!(r#"/attach "{}" caption"#, missing.display());
        app.reply_to = Some(ReplyTarget {
            msg_id: 42,
            from: "me".into(),
            preview: "orig".into(),
        });
        let draft = app.composer.clone();
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(
            app.status.contains("cannot read attachment"),
            "{}",
            app.status
        );
        assert_eq!(app.composer, draft, "failed /attach keeps the draft");
        assert_eq!(app.reply_to.as_ref().map(|r| r.msg_id), Some(42));

        // A real file is queued as an image attachment with its caption.
        let png = d.path().join("pic.png");
        std::fs::write(&png, b"\x89\x50\x4e\x47\x0d\x0a\x1a\x0a\x00\x00\x00\x0d\x49\x48\x44\x52\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\x0d\x49\x44\x41\x54\x78\xda\x63\xfc\xcf\xc0\x50\x0f\x00\x04\x85\x01\x80\x84\xa9\x8c\x21\x00\x00\x00\x00\x49\x45\x4e\x44\xae\x42\x60\x82").unwrap();
        app.reply_to = None;
        app.composer = format!("/attach {} hello", png.display());
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.composer.is_empty(), "{}", app.status);
        let rows = core_client::messages(&ctx, chat, 10, None).await.unwrap();
        let last = rows.last().unwrap();
        let sent = deltachat::message::Message::load_from_db(
            &ctx,
            deltachat::message::MsgId::new(last.id),
        )
        .await
        .unwrap();
        assert_eq!(sent.get_viewtype(), deltachat::message::Viewtype::Image);
        assert_eq!(sent.get_text(), "hello");

        // An armed reply banner rides along: a cross-chat quote is rejected by core.
        app.chats.iter_mut().for_each(|c| c.can_send = true);
        let other = core_client::new_group(&ctx, "Other").await.unwrap();
        let cross = deltachat::chat::get_chat_msgs(&ctx, deltachat::chat::ChatId::new(other))
            .await
            .unwrap()
            .into_iter()
            .find_map(|it| match it {
                deltachat::chat::ChatItem::Message { msg_id } => Some(msg_id.to_u32()),
                _ => None,
            })
            .unwrap();
        app.reply_to = Some(ReplyTarget {
            msg_id: cross,
            from: "me".into(),
            preview: "over there".into(),
        });
        app.composer = format!("/attach {}", png.display());
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.status.contains("another chat"), "{}", app.status);
        assert_eq!(app.reply_to.as_ref().map(|r| r.msg_id), Some(cross));

        // Read-only chats refuse /attach like text sends.
        app.chats.iter_mut().for_each(|c| c.can_send = false);
        app.composer = format!("/attach {}", png.display());
        let cmd = crate::slash::parse_local_command(&app.composer)
            .unwrap()
            .unwrap();
        run_local_command(&mut app, &client, cmd).await;
        assert!(app.status.contains("read-only"), "{}", app.status);
    }

    #[test]
    fn popup_click_matches_geometry_and_scroll_window() {
        let area = Rect::new(0, 0, 100, 30);
        let areas = tui_areas(area, 1, PaneLayout::Split, Focus::Compose);
        let rect = popup_above_composer(area, &areas, 8, SLASH_POPUP_WIDTH);
        assert_eq!(rect.width, SLASH_POPUP_WIDTH);
        assert_eq!(rect.y + rect.height, areas.composer.y);

        let left = MouseEventKind::Down(MouseButton::Left);
        // Second item row with selection at top (window starts at 0).
        let ev = mouse_at(left, rect.x + 2, rect.y + 2);
        assert_eq!(
            popup_click(area, &areas, SLASH_POPUP_WIDTH, 8, 0, &ev),
            PopupClick::Complete(1)
        );
        // Scrolled window: selection 7 of 8 shows rows starting at index 3.
        let first_row = mouse_at(left, rect.x + 2, rect.y + 1);
        assert_eq!(
            popup_click(area, &areas, SLASH_POPUP_WIDTH, 8, 7, &first_row),
            PopupClick::Complete(3)
        );
        // Border consumes without selecting; outside dismisses; wheel passes.
        let border = mouse_at(left, rect.x + 2, rect.y);
        assert_eq!(
            popup_click(area, &areas, SLASH_POPUP_WIDTH, 8, 0, &border),
            PopupClick::Consume
        );
        let outside = mouse_at(left, rect.x - 1, rect.y + 2);
        assert_eq!(
            popup_click(area, &areas, SLASH_POPUP_WIDTH, 8, 0, &outside),
            PopupClick::Dismiss
        );
        let wheel = mouse_at(MouseEventKind::ScrollDown, rect.x + 2, rect.y + 2);
        assert_eq!(
            popup_click(area, &areas, SLASH_POPUP_WIDTH, 8, 0, &wheel),
            PopupClick::Pass
        );
        assert_eq!(
            popup_click(area, &areas, SLASH_POPUP_WIDTH, 0, 0, &first_row),
            PopupClick::Pass
        );
    }

    #[test]
    fn n_prefill_respects_read_only_chat() {
        let mut app = sample_app();
        app.chats[0].can_send = false;
        app.focus = Focus::Chats;
        assert!(view_key(&mut app, KeyCode::Char('n')));
        assert_eq!(app.focus, Focus::Timeline);
        assert!(app.composer.is_empty());
        assert!(app.status.contains("read-only"), "{}", app.status);

        app.chats[0].can_send = true;
        app.focus = Focus::Chats;
        assert!(view_key(&mut app, KeyCode::Char('n')));
        assert_eq!(app.focus, Focus::Compose);
        assert_eq!(app.composer, "/new ");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn failed_reply_send_restores_draft_and_reply_target() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        client.accounts.add_account().await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer_chat = Some(10);
        app.composer = "reply draft".into();
        app.reply_to = Some(ReplyTarget {
            msg_id: 42,
            from: "Alice".into(),
            preview: "orig".into(),
        });
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(app.status.starts_with("send failed:"), "{}", app.status);
        assert_eq!(app.composer, "reply draft");
        assert_eq!(app.reply_to.as_ref().map(|r| r.msg_id), Some(42));
        assert_eq!(app.focus, Focus::Compose);

        // Missing account context also restores draft and reply target.
        let d2 = tempfile::tempdir().unwrap();
        let client_no_acct = core_client::Client::open(d2.path()).await.unwrap();
        app.composer = "second draft".into();
        app.reply_to = Some(ReplyTarget {
            msg_id: 43,
            from: "Alice".into(),
            preview: "orig2".into(),
        });
        handle_key(
            &mut app,
            &client_no_acct,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.composer, "second draft");
        assert_eq!(app.reply_to.as_ref().map(|r| r.msg_id), Some(43));
        assert_eq!(app.focus, Focus::Compose);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn say_sends_the_attached_reply_and_consumes_the_banner() {
        // #965: `r` on a message, then `/say …` — the armed reply id must
        // ride the /say send like it would a normal Enter send. The account
        // here cannot deliver (no transport), so the pass-through is pinned
        // through core's own reply validation instead of delivery.
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        let account = client.accounts.add_account().await.unwrap();
        let ctx = client.context(Some(account)).unwrap();
        let chat_a = core_client::new_group(&ctx, "Say reply").await.unwrap();
        let chat_b = core_client::new_group(&ctx, "Other").await.unwrap();
        // A fresh group carries a locally created group-info message — use
        // it as the cross-chat reply target (real sends are impossible on
        // an account without a transport).
        let cross_msg = deltachat::chat::get_chat_msgs(&ctx, deltachat::chat::ChatId::new(chat_b))
            .await
            .unwrap()
            .into_iter()
            .find_map(|it| match it {
                deltachat::chat::ChatItem::Message { msg_id } => Some(msg_id.to_u32()),
                _ => None,
            })
            .expect("group info message");
        let mut app = sample_app();
        app.account = Some(account);
        app.chats.clear();
        app.msgs.clear();
        app.chat_state.select(None);
        reload_chats(&mut app, &client).await.unwrap();
        select_loaded_chat_by_id(&mut app, chat_a);
        app.reply_to = Some(ReplyTarget {
            msg_id: cross_msg,
            from: "me".into(),
            preview: "over there".into(),
        });
        app.composer = "/say hello there".into();
        app.focus = Focus::Compose;
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        // Passing the id made core reject the cross-chat quote. The old code
        // sent reply_to = None and would only fail later with "create send
        // jobs" — never with this error.
        assert!(
            app.status.contains("another chat"),
            "reply id must reach core: {}",
            app.status
        );
        assert_eq!(
            app.reply_to.as_ref().map(|r| r.msg_id),
            Some(cross_msg),
            "failed send keeps the banner"
        );
        assert_eq!(
            app.composer, "/say hello there",
            "failed send keeps the draft"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn multiline_paste_starting_with_a_command_sends_as_text() {
        // #964: `/add a@b\n<long note>` must not perform the membership add
        // from the paste's first token nor drop the note — it is a message.
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer_chat = Some(10);
        app.composer = "/add bob@example.org\nthe rest of my long note".into();
        app.reply_to = Some(ReplyTarget {
            msg_id: 42,
            from: "Alice".into(),
            preview: "orig".into(),
        });
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        // The command path would answer "select a chat first for /add"; the
        // paste went down the message path instead (no account → send not
        // attempted) and both the draft and the reply target survive.
        assert!(
            !app.status.contains("/add"),
            "paste must be sent as text: {}",
            app.status
        );
        assert_eq!(
            app.composer,
            "/add bob@example.org\nthe rest of my long note"
        );
        assert_eq!(app.reply_to.as_ref().map(|r| r.msg_id), Some(42));

        // Same for a multi-line /say paste: text, not the command.
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer_chat = Some(10);
        app.composer = "/say line one\nline two".into();
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(
            !app.status.contains("/say"),
            "paste must be sent as text: {}",
            app.status
        );
        assert_eq!(app.composer, "/say line one\nline two");
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn slash_error_statuses_strip_escape_codes() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        client.accounts.add_account().await.unwrap();
        let mut app = sample_app();

        let commands = [
            crate::slash::LocalCmd::NewChat {
                addr: "bad\u{1b}[31m\u{1b}]8;;https://evil".into(),
                name: String::new(),
            },
            crate::slash::LocalCmd::Join {
                code: "https://velta.cc/join/?bad\u{1b}[2J".into(),
            },
            crate::slash::LocalCmd::Say {
                text: "/say hi".into(),
            },
        ];
        for cmd in commands {
            app.status.clear();
            run_local_command(&mut app, &client, cmd).await;
            assert!(!app.status.is_empty());
            assert!(
                !app.status.contains('\u{1b}'),
                "escape in status: {:?}",
                app.status
            );
            assert!(
                !app.status.chars().any(char::is_control),
                "{:?}",
                app.status
            );
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ctrl_arrows_page_history_without_moving_row_selection() {
        let d = tempfile::tempdir().unwrap();
        let mut client = core_client::Client::open(d.path()).await.unwrap();
        client.accounts.add_account().await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Timeline;
        app.msg_selected = None;
        app.scroll_up = 0;
        let tx = &tokio::sync::mpsc::unbounded_channel().0;

        // Bare Up moves message-row selection without paging.
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Up, KeyModifiers::NONE),
            tx,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(app.msg_selected.is_some());
        assert_eq!(app.scroll_up, 0);

        // Ctrl+Up pages older history instead of moving the message selection.
        app.msgs.clear();
        app.msg_selected = None;
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Up, KeyModifiers::CONTROL),
            tx,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert_eq!(app.scroll_up, 10);
        assert_eq!(app.msg_selected, None);

        // Ctrl+Down scrolls newer, saturating at 0.
        for _ in 0..2 {
            handle_key(
                &mut app,
                &client,
                KeyEvent::new(KeyCode::Down, KeyModifiers::CONTROL),
                tx,
                #[cfg(feature = "graphics")]
                None,
            )
            .await
            .unwrap();
        }
        assert_eq!(app.scroll_up, 0);
    }
    #[test]
    fn compose_focus_sets_terminal_cursor_position() {
        let mut app = sample_app();
        app.focus = Focus::Compose;

        let mut term = Terminal::new(ratatui::backend::TestBackend::new(40, 16)).unwrap();
        let draw_and_cursor = |term: &mut Terminal<ratatui::backend::TestBackend>,
                               app: &mut App| {
            term.draw(|f| draw(f, app)).unwrap();
            term.get_cursor_position().unwrap()
        };

        // Empty composer -> top-left of composer inner area.
        let areas = app_areas(&app, Rect::new(0, 0, 40, 16));
        let inner = Block::default()
            .borders(Borders::ALL)
            .padding(Padding::horizontal(1))
            .inner(areas.composer);
        let pos = draw_and_cursor(&mut term, &mut app);
        assert_eq!((pos.x, pos.y), (inner.x, inner.y));

        // Single-line text.
        app.composer = "hello".into();
        let pos = draw_and_cursor(&mut term, &mut app);
        assert_eq!((pos.x, pos.y), (inner.x + 5, inner.y));

        // Multi-line draft.
        app.composer = "first\nhi".into();
        let areas = app_areas(&app, Rect::new(0, 0, 40, 16));
        let inner = Block::default()
            .borders(Borders::ALL)
            .padding(Padding::horizontal(1))
            .inner(areas.composer);
        let pos = draw_and_cursor(&mut term, &mut app);
        assert_eq!((pos.x, pos.y), (inner.x + 2, inner.y + 1));

        // Wrapped line exceeding composer inner width (36 cols after padding).
        app.composer = "a".repeat(40);
        let areas = app_areas(&app, Rect::new(0, 0, 40, 16));
        let inner = Block::default()
            .borders(Borders::ALL)
            .padding(Padding::horizontal(1))
            .inner(areas.composer);
        let pos = draw_and_cursor(&mut term, &mut app);
        assert_eq!((pos.x, pos.y), (inner.x + 40 - inner.width, inner.y + 1));
        assert_eq!(term.backend().buffer()[(pos.x - 1, pos.y)].symbol(), "a");

        // Split pane: cursor tracks composer inner width, not terminal width.
        app.layout = LayoutMode::Split;
        app.composer = "hi".into();
        let mut term = Terminal::new(ratatui::backend::TestBackend::new(100, 24)).unwrap();
        let pos = draw_and_cursor(&mut term, &mut app);
        let areas = app_areas(&app, Rect::new(0, 0, 100, 24));
        let inner = Block::default()
            .borders(Borders::ALL)
            .padding(Padding::horizontal(1))
            .inner(areas.composer);
        assert_eq!((pos.x, pos.y), (inner.x + 2, inner.y));
    }

    #[test]
    fn onboard_single_cursor_single_radio_highlight_and_error_style() {
        let render_ob = |ob: &Onboard| {
            let mut term = Terminal::new(ratatui::backend::TestBackend::new(90, 16)).unwrap();
            term.draw(|f| draw_onboard(f, ob)).unwrap();
            term.backend().buffer().clone()
        };
        let buf_text = |buf: &ratatui::buffer::Buffer| {
            (0..buf.area.height)
                .map(|y| {
                    (0..buf.area.width)
                        .map(|x| buf[(x, y)].symbol())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
        };

        // Choice focus, autopick selected: only Autopick highlighted, zero cursors.
        let ob = Onboard {
            custom: false,
            relay: String::new(),
            name: String::new(),
            field: ObField::Choice,
            status: String::new(),
            busy: false,
        };
        let buf = render_ob(&ob);
        let rows = buf_text(&buf);
        let all_text = rows.join("\n");
        assert_eq!(all_text.matches('▏').count(), 0);
        let radio_y = rows
            .iter()
            .position(|r| r.contains("Autopick fastest relay"))
            .unwrap() as u16;
        let auto_x = rows[radio_y as usize].find("Autopick").unwrap() as u16;
        let custom_x = rows[radio_y as usize].find("Enter relay").unwrap() as u16;
        assert_eq!(buf[(auto_x, radio_y)].bg, BG_SELECTED);
        assert_ne!(buf[(custom_x, radio_y)].bg, BG_SELECTED);

        // Custom relay focus + error status: single cursor on Relay, error in ERROR color.
        let ob = Onboard {
            custom: true,
            relay: "bad".into(),
            name: "Pavel".into(),
            field: ObField::Relay,
            status: "invalid relay domain".into(),
            busy: false,
        };
        let buf = render_ob(&ob);
        let rows = buf_text(&buf);
        assert_eq!(rows.join("\n").matches('▏').count(), 1);
        assert!(rows.iter().any(|r| r.contains("Relay:  bad▏")));
        assert!(rows
            .iter()
            .any(|r| r.contains("Name:   Pavel") && !r.contains("Pavel▏")));
        let err_y = rows
            .iter()
            .position(|r| r.contains("invalid relay domain"))
            .unwrap() as u16;
        let err_x = rows[err_y as usize].find("invalid").unwrap() as u16;
        assert_eq!(buf[(err_x, err_y)].fg, ERROR);

        // Name focus: single cursor on Name, none on Relay.
        let ob = Onboard {
            custom: true,
            relay: "example.org".into(),
            name: "Pavel".into(),
            field: ObField::Name,
            status: String::new(),
            busy: false,
        };
        let buf = render_ob(&ob);
        let rows = buf_text(&buf);
        assert_eq!(rows.join("\n").matches('▏').count(), 1);
        assert!(rows.iter().any(|r| r.contains("Name:   Pavel▏")));
        assert!(rows
            .iter()
            .any(|r| r.contains("Relay:  example.org") && !r.contains("example.org▏")));
    }
    #[test]
    fn wrapped_messages_keep_hanging_indent_and_quotes_keep_bar() {
        let msg = MsgRow {
            id: 42,
            chat_id: 10,
            from: "Alice".into(),
            outgoing: false,
            timestamp: 1_700_000_000,
            text: "This is a long message body that must wrap across multiple lines".into(),
            attachment: None,
            image_path: None,
            is_image: false,
            mention: None,
            quote: Some("Quoted text that is also long enough to wrap cleanly".into()),
        };
        let lines = msg_lines(&msg, 24);
        let texts: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
        let quote_lines: Vec<&String> = texts
            .iter()
            .filter(|l| l.contains("Quoted") || l.contains("wrap cleanly") || l.starts_with("  │ "))
            .collect();
        assert!(quote_lines.len() >= 2, "expected wrapped quote: {texts:?}");
        for ql in &quote_lines {
            assert!(
                ql.starts_with("  │ "),
                "quote continuation lost bar: {ql:?}"
            );
        }
        // Body lines are between quote lines and the trailing blank line.
        let body_start = 1 + quote_lines.len();
        let body_lines = &texts[body_start..texts.len() - 1];
        assert!(body_lines.len() >= 2, "expected wrapped body: {texts:?}");
        for bl in body_lines {
            assert!(
                bl.starts_with("  "),
                "body continuation lost 2-space indent: {bl:?}"
            );
        }
    }

    #[test]
    fn chat_list_truncates_overflowing_names_and_previews_with_ellipsis() {
        let mut app = sample_app();
        app.chats[0].name = "Very Long Group Conversation Name Here".into();
        app.chats[0].preview = "This preview message should end with an ellipsis".into();
        let mut term = Terminal::new(TestBackend::new(80, 20)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer();
        let areas = app_areas(&app, Rect::new(0, 0, 80, 20));
        let read_row = |y: u16| -> String {
            (areas.list_inner.x..areas.list_inner.x + areas.list_inner.width)
                .map(|x| buf[(x, y)].symbol())
                .collect::<String>()
                .trim_end()
                .to_string()
        };
        let name_row = read_row(areas.list_inner.y);
        let prev_row = read_row(areas.list_inner.y + 1);
        assert!(
            name_row.ends_with('…'),
            "expected ellipsis on name: {name_row:?}"
        );
        assert!(
            prev_row.ends_with('…'),
            "expected ellipsis on preview: {prev_row:?}"
        );
        assert!(
            prev_row.starts_with("  "),
            "expected 2-space indent on preview: {prev_row:?}"
        );
    }
    #[test]
    fn wrap_text_preserves_leading_and_inner_spaces() {
        assert_eq!(
            wrap_text("    fn main() {}", 40),
            vec!["    fn main() {}".to_string()]
        );
        assert_eq!(wrap_text("a  b", 20), vec!["a  b".to_string()]);
        let lines = wrap_prefixed("  indented", "  ", 40, None);
        assert_eq!(lines[0].to_string(), "    indented");
    }

    #[test]
    fn image_rows_show_dim_preview_cue_and_non_images_do_not() {
        let mut img_msg = sample_app().msgs.remove(0);
        img_msg.is_image = true;
        img_msg.attachment = Some("[image: cat.png, 12 KB]".into());
        let lines = msg_lines(&img_msg, 80);
        let att_line = lines
            .iter()
            .find(|l| l.to_string().contains("[image: cat.png, 12 KB]"))
            .expect("image attachment line");
        assert!(att_line.to_string().contains("(p to preview)"));
        let cue_span = att_line
            .spans
            .iter()
            .find(|s| s.content.contains("(p to preview)"))
            .expect("cue span");
        assert_eq!(cue_span.style.fg, Some(TEXT_DIM));

        let mut file_msg = img_msg;
        file_msg.is_image = false;
        file_msg.attachment = Some("[file: report.pdf, 40 KB]".into());
        let file_lines = msg_lines(&file_msg, 80);
        assert!(file_lines
            .iter()
            .all(|l| !l.to_string().contains("(p to preview)")));
    }

    #[test]
    fn select_preview_message_prefers_selected_image_and_falls_back_to_newest() {
        let mut app = sample_app();
        let older_img = MsgRow {
            id: 1,
            chat_id: 10,
            from: "Alice".into(),
            outgoing: false,
            timestamp: 1_700_000_000,
            text: String::new(),
            attachment: Some("[image: old.png]".into()),
            image_path: None,
            is_image: true,
            mention: None,
            quote: None,
        };
        let text_only = MsgRow {
            id: 2,
            chat_id: 10,
            from: "Bob".into(),
            outgoing: false,
            timestamp: 1_700_000_010,
            text: "hi".into(),
            attachment: None,
            image_path: None,
            is_image: false,
            mention: None,
            quote: None,
        };
        let newer_img = MsgRow {
            id: 3,
            chat_id: 10,
            from: "Alice".into(),
            outgoing: false,
            timestamp: 1_700_000_020,
            text: String::new(),
            attachment: Some("[image: new.png]".into()),
            image_path: None,
            is_image: true,
            mention: None,
            quote: None,
        };
        app.msgs = vec![older_img, text_only, newer_img];

        // Selected image wins over newer image.
        app.msg_selected = Some(0);
        assert_eq!(select_preview_message(&app).map(|m| m.id), Some(1));

        // Selected non-image falls back to newest image.
        app.msg_selected = Some(1);
        assert_eq!(select_preview_message(&app).map(|m| m.id), Some(3));

        // No selection falls back to newest image.
        app.msg_selected = None;
        assert_eq!(select_preview_message(&app).map(|m| m.id), Some(3));
    }

    #[test]
    fn image_preview_updates_timeline_title_and_hotkey_bar() {
        let mut app = sample_app();
        app.focus = Focus::Timeline;
        app.preview = Some(Preview::Text("[image: a.png, 2 KB]".into()));
        let mut term = Terminal::new(TestBackend::new(90, 20)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer();
        let text: String = (0..buf.area.height)
            .map(|y| {
                (0..buf.area.width)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(
            text.contains("Image preview (Esc / p close)"),
            "missing preview title: {text}"
        );
        assert!(
            text.contains("Esc / p close preview"),
            "missing preview hotkey hint: {text}"
        );
        assert!(hotkey_line(&app, 32).contains("Esc / p close preview"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn preview_hotkeys_match_hints() {
        let d = tempfile::tempdir().unwrap();
        let client = core_client::Client::open(d.path()).await.unwrap();
        let mut app = sample_app();
        app.focus = Focus::Timeline;

        app.preview = Some(Preview::Text("img".into()));
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Char('?'), KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(
            app.preview.is_none() && app.show_help,
            "? opens help from preview"
        );

        app.show_help = false;
        app.preview = Some(Preview::Text("img".into()));
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Char('p'), KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(
            app.preview.is_none() && !app.quit,
            "p closes preview without quitting"
        );

        app.preview = Some(Preview::Text("img".into()));
        handle_key(
            &mut app,
            &client,
            KeyEvent::new(KeyCode::Char('q'), KeyModifiers::NONE),
            &tokio::sync::mpsc::unbounded_channel().0,
            #[cfg(feature = "graphics")]
            None,
        )
        .await
        .unwrap();
        assert!(app.quit, "q quits from preview as hinted");
    }

    #[test]
    fn side_by_side_qr_rejects_text_that_overflows_height() {
        let qr = (0..4)
            .map(|_| "█".repeat(10))
            .collect::<Vec<_>>()
            .join("\n");
        let text: Vec<Line<'static>> = (0..10)
            .map(|i| Line::from(format!("line {i} with plenty of words to wrap")))
            .collect();
        let mut term = Terminal::new(TestBackend::new(60, 20)).unwrap();
        let mut ok = true;
        term.draw(|f| {
            ok = draw_qr_with_text(f, &qr, text, Rect::new(0, 0, 45, 6));
        })
        .unwrap();
        assert!(
            !ok,
            "overflowing side-by-side text must fall back instead of clipping"
        );
    }

    #[test]
    fn empty_profile_renders_quick_start_guide_in_split_and_single_pane() {
        for (w, h, mode) in [(90, 24, LayoutMode::Split), (64, 24, LayoutMode::Single)] {
            let mut app = sample_app();
            app.chats.clear();
            app.msgs.clear();
            app.chat_state.select(None);
            app.layout = mode;
            app.focus = Focus::Chats;
            let mut term = Terminal::new(TestBackend::new(w, h)).unwrap();
            term.draw(|f| draw(f, &mut app)).unwrap();
            let buf = term.backend().buffer();
            let text: String = (0..buf.area.height)
                .map(|y| {
                    (0..buf.area.width)
                        .map(|x| buf[(x, y)].symbol())
                        .collect::<String>()
                })
                .collect::<Vec<_>>()
                .join("\n");
            assert!(text.contains("No chats yet"), "{mode:?}: {text}");
            assert!(text.contains("Start a new chat"), "{mode:?}: {text}");
            assert!(text.contains("/group"), "{mode:?}: {text}");
            assert!(text.contains("invite QR"), "{mode:?}: {text}");
            assert!(text.contains("Receive profile"), "{mode:?}: {text}");
        }
    }

    #[test]
    fn empty_quickstart_columns_align() {
        let mut app = sample_app();
        app.chats.clear();
        app.msgs.clear();
        app.chat_state.select(None);
        app.layout = LayoutMode::Split;
        app.focus = Focus::Chats;
        let mut term = Terminal::new(TestBackend::new(90, 24)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer();
        let row_str = |y: u16| (0..90u16).map(|x| buf[(x, y)].symbol()).collect::<String>();
        let pairs = [
            ("n", "Start a new chat"),
            ("/group", "Create a group chat"),
            ("I", "Show your invite QR code"),
            ("P", "Receive profile from another device"),
            ("?", "Show all hotkeys"),
        ];
        let mut key_xs = Vec::new();
        let mut desc_xs = Vec::new();
        for (k, d) in pairs {
            let y = (0..24u16).find(|&y| row_str(y).contains(d)).unwrap();
            let line = row_str(y);
            let d_idx = line.find(d).unwrap();
            desc_xs.push(d_idx);
            key_xs.push(line[..d_idx].rfind(k).unwrap());
        }
        assert!(
            key_xs.windows(2).all(|w| w[0] == w[1]),
            "key xs: {key_xs:?}"
        );
        assert!(
            desc_xs.windows(2).all(|w| w[0] == w[1]),
            "desc xs: {desc_xs:?}"
        );
    }

    #[test]
    fn invite_and_receive_qr_render_side_by_side_on_80x24() {
        let payload = "OPENPGP4FPR:0123456789ABCDEF0123456789ABCDEF01234567#a=u%40example.org&n=Pavel&i=12345&s=67890";
        let qr_blocks = crate::qr::render_half_blocks(payload).unwrap();
        let (qr_w, qr_h) = qr_block_size(&qr_blocks);
        assert!(
            qr_w + 32 <= 78,
            "test payload qr_w={qr_w} should fit side-by-side in 80x24"
        );
        assert!(
            qr_h <= 22,
            "test payload qr_h={qr_h} should fit height in 80x24"
        );

        // Invite QR on 80x24
        let mut term = Terminal::new(TestBackend::new(80, 24)).unwrap();
        term.draw(|f| draw_invite_qr(f, &qr_blocks, payload))
            .unwrap();
        let buf = term.backend().buffer();
        let rows: Vec<String> = (0..buf.area.height)
            .map(|y| (0..buf.area.width).map(|x| buf[(x, y)].symbol()).collect())
            .collect();
        let joined = rows.join("\n");
        assert!(
            !joined.contains("Terminal too small"),
            "invite QR fell back: {joined}"
        );
        assert!(
            joined.contains("Scan in Velta"),
            "invite instructions missing: {joined}"
        );
        // Side-by-side: instruction text appears on a row that also has QR blocks.
        assert!(
            rows.iter()
                .any(|r| r.contains('█') && r.contains("Scan in Velta")),
            "expected side-by-side invite QR + instructions on same row: {joined}"
        );

        // Receive QR on 80x24
        let ui = ReceiveUi {
            qr_blocks,
            device_name: "Linux Box".into(),
            lan_active: true,
            pending_tap: None,
            confirmed_tap: None,
            progress_permille: None,
            note: String::new(),
        };
        let mut term = Terminal::new(TestBackend::new(80, 24)).unwrap();
        term.draw(|f| draw_receive_overlay(f, &ui)).unwrap();
        let buf = term.backend().buffer();
        let rows: Vec<String> = (0..buf.area.height)
            .map(|y| (0..buf.area.width).map(|x| buf[(x, y)].symbol()).collect())
            .collect();
        let joined = rows.join("\n");
        assert!(
            !joined.contains("Terminal too small"),
            "receive QR fell back: {joined}"
        );
        assert!(
            joined.contains("Linux Box"),
            "receive device name missing: {joined}"
        );
        assert!(
            rows.iter()
                .any(|r| r.contains('█') && r.contains("On the sending device")),
            "expected side-by-side receive QR + instructions on same row: {joined}"
        );
    }

    #[test]
    fn modals_and_composer_have_horizontal_padding() {
        // Help modal
        let mut term = Terminal::new(TestBackend::new(90, 30)).unwrap();
        term.draw(draw_help).unwrap();
        let buf = term.backend().buffer();
        let help_row = (0..30)
            .find(|&y| {
                (0..90)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
                    .contains("select chat or message row")
            })
            .expect("help row");
        let left_border = (0..90)
            .find(|&x| buf[(x, help_row)].symbol() == "│")
            .unwrap();
        assert_eq!(buf[(left_border + 1, help_row)].symbol(), " ");

        // About modal
        let mut term = Terminal::new(TestBackend::new(90, 24)).unwrap();
        term.draw(draw_about).unwrap();
        let buf = term.backend().buffer();
        let about_row = (0..24)
            .find(|&y| {
                (0..90)
                    .map(|x| buf[(x, y)].symbol())
                    .collect::<String>()
                    .contains("Minimal terminal messenger")
            })
            .expect("about row");
        let left_border = (0..90)
            .find(|&x| buf[(x, about_row)].symbol() == "│")
            .unwrap();
        assert_eq!(buf[(left_border + 1, about_row)].symbol(), " ");

        // Onboarding
        let ob = Onboard {
            custom: false,
            relay: String::new(),
            name: String::new(),
            field: ObField::Choice,
            status: String::new(),
            busy: false,
        };
        let mut term = Terminal::new(TestBackend::new(90, 20)).unwrap();
        term.draw(|f| draw_onboard(f, &ob)).unwrap();
        let buf = term.backend().buffer();
        assert_eq!(buf[(0, 1)].symbol(), "│");
        assert_eq!(buf[(1, 1)].symbol(), " ");

        // Composer
        let mut app = sample_app();
        app.focus = Focus::Compose;
        app.composer = "hello".into();
        let mut term = Terminal::new(TestBackend::new(80, 20)).unwrap();
        term.draw(|f| draw(f, &mut app)).unwrap();
        let buf = term.backend().buffer();
        let areas = app_areas(&app, Rect::new(0, 0, 80, 20));
        let cy = areas.composer.y + 1;
        assert_eq!(buf[(areas.composer.x, cy)].symbol(), "│");
        assert_eq!(buf[(areas.composer.x + 1, cy)].symbol(), " ");
        assert_eq!(buf[(areas.composer.x + 2, cy)].symbol(), "h");
    }

    #[test]
    fn read_only_chat_hides_write_and_reply_hotkeys() {
        let mut app = sample_app();
        app.chats[0].can_send = false;
        for focus in [Focus::Timeline, Focus::Chats] {
            app.focus = focus;
            for width in [32u16, 64, 100] {
                let line = hotkey_line(&app, width);
                assert!(
                    !line.contains("i write"),
                    "focus={focus:?} w={width}: {line}"
                );
                assert!(
                    !line.contains("R reply"),
                    "focus={focus:?} w={width}: {line}"
                );
            }
        }
    }
}

#[cfg(test)]
mod receive_banner_tests {
    #[test]
    fn confirmed_state_renders_keeps_pin_and_sender_not_phone() {
        let ui = super::ReceiveUi {
            qr_blocks: crate::qr::render_half_blocks("DCACCEPT1:demo").unwrap(),
            device_name: "Tablet".into(),
            lan_active: true,
            pending_tap: None,
            confirmed_tap: Some(("Office PC".into(), "123 456".into())),
            progress_permille: None,
            note: String::new(),
        };
        let term = ratatui::backend::TestBackend::new(80, 24);
        let mut term = ratatui::Terminal::new(term).unwrap();
        term.draw(|f| super::draw_receive_overlay(f, &ui)).unwrap();
        let text = ratatui::backend::TestBackend::buffer(term.backend())
            .content()
            .iter()
            .map(|c| c.symbol())
            .collect::<Vec<_>>()
            .join("");
        assert!(text.contains("123 456"), "{text}");
        assert!(text.contains("Office PC"), "{text}");
        assert!(text.contains("Keep this terminal open"), "{text}");
        assert!(!text.to_lowercase().contains("your phone"), "{text}");
    }
}

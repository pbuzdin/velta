//! Minimal two-pane TUI: chat list | message timeline + composer.

use std::io::{self, stdout, Stdout};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use crossterm::event::{
    DisableBracketedPaste, Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use futures_util::StreamExt;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Wrap};
use ratatui::Terminal;
use std::path::{Path, PathBuf};

use crate::cli::Cli;
use deltachat::chat::ChatId;
use deltachat::Event as CoreEvent;
use deltachat::EventEmitter;
use deltachat::EventType;

use crate::core_client::{self, ChatRow, Client, MsgRow, SendOutcome};

const PAGE: usize = 50;
/// Most composer lines shown at once.
const COMPOSER_LINES: usize = 5;
/// Longest time one pass spends taking core events off the queue.
const EVENT_DRAIN_BUDGET: Duration = Duration::from_millis(20);
/// Shortest gap between two event-driven reloads, so a long sync costs a few
/// reloads per second instead of one per event burst.
const RELOAD_INTERVAL: Duration = Duration::from_millis(250);

#[derive(PartialEq, Eq, Clone, Copy)]
enum Focus {
    Chats,
    Timeline,
    Compose,
}

struct App {
    chats: Vec<ChatRow>,
    chat_state: ListState,
    msgs: Vec<MsgRow>,
    /// Lines scrolled up from the bottom of the timeline.
    scroll_up: usize,
    focus: Focus,
    composer: String,
    status: String,
    account: Option<u32>,
    graphics_on: bool,
    preview: Option<Preview>,
    quit: bool,
    /// A message sent from here that the relay has not accepted yet.
    pending_send: Option<u32>,
    /// A newer Velta CLI release, when the startup check found one.
    update: Option<crate::update::TuiUpdate>,
    update_modal: Option<UpdateModal>,
    show_help: bool,
    /// Where the update check keeps its cache (for dismissing a version).
    update_cache: PathBuf,
    /// Quit and start the newly installed binary.
    restart: bool,
    /// Executable installed by the update, captured before the swap.
    restart_exe: Option<PathBuf>,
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

enum Preview {
    #[cfg(feature = "graphics")]
    Image(Box<ratatui_image::protocol::StatefulProtocol>),
    Text(String),
}

type Term = Terminal<CrosstermBackend<Stdout>>;

struct TerminalGuard;

impl TerminalGuard {
    fn enter() -> Result<(Self, Term)> {
        enable_raw_mode()?;
        // Created before the next step, so a failure there still leaves raw
        // mode through `Drop`.
        let guard = Self;
        execute!(stdout(), EnterAlternateScreen)?;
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

pub async fn run(cli: &Cli, client: &mut Client) -> Result<()> {
    let graphics_on = cli.graphics_enabled();
    #[cfg(feature = "graphics")]
    let gfx = if graphics_on {
        Some(crate::graphics::Graphics::detect())
    } else {
        None
    };

    install_panic_hook();
    let (guard, mut term) = TerminalGuard::enter()?;
    client.accounts.start_io().await;

    let mut app = App {
        chats: Vec::new(),
        chat_state: ListState::default(),
        msgs: Vec::new(),
        scroll_up: 0,
        focus: Focus::Chats,
        composer: String::new(),
        status: String::new(),
        account: cli.account,
        graphics_on,
        preview: None,
        quit: false,
        pending_send: None,
        update: None,
        update_modal: None,
        show_help: false,
        update_cache: crate::update::cache_path(cli.data_dir.as_deref()),
        restart: false,
        restart_exe: None,
    };
    #[cfg(feature = "graphics")]
    if let Some(g) = &gfx {
        app.status = format!("graphics: {}", g.protocol_name());
    }

    let check_updates = !crate::update::checks_disabled(cli.no_update_check);
    let res = async {
        // No configured account yet: offer to create one instead of failing.
        if core_client::configured_account_ids(client).await.is_empty() {
            match onboard(&mut term, client).await? {
                Some(id) => app.account = Some(id),
                None => return Ok(()),
            }
        }
        event_loop(
            &mut term,
            &mut app,
            client,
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
        restart_into_new_binary(app.restart_exe.as_deref())?;
    }
    Ok(())
}

/// Start the binary that was just installed, with the same arguments.
///
/// `installed` is the path captured before the atomic replace. On Linux and
/// Termux, `current_exe` afterwards is `<path> (deleted)` and cannot be run.
fn restart_into_new_binary(installed: Option<&Path>) -> Result<()> {
    let exe = crate::update::restart_path(installed.map(Path::to_path_buf))?;
    let mut cmd = std::process::Command::new(exe);
    cmd.args(std::env::args_os().skip(1));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        Err(err).context("updated, but could not restart; start velta again")
    }
    #[cfg(not(unix))]
    {
        let _ = cmd;
        println!("velta was updated. Start velta again to use the new version.");
        Ok(())
    }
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
    let active = Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED);
    let dim = Style::default().add_modifier(Modifier::DIM);
    let mark = |on: bool| if on { "(•) " } else { "( ) " };
    let field_style = |fld: ObField| {
        if ob.field == fld && !ob.busy {
            active
        } else {
            Style::default()
        }
    };
    let mut lines = vec![
        Line::from(Span::styled(
            "Welcome to Velta",
            Style::default().add_modifier(Modifier::BOLD),
        )),
        Line::from("This profile has no account yet. Create one:"),
        Line::default(),
        Line::from(vec![
            Span::styled(
                format!("{}Autopick fastest relay", mark(!ob.custom)),
                field_style(ObField::Choice),
            ),
            Span::raw("    "),
            Span::styled(
                format!("{}Custom relay", mark(ob.custom)),
                field_style(ObField::Choice),
            ),
        ]),
    ];
    if ob.custom {
        lines.push(Line::from(vec![
            Span::raw("Relay:  "),
            Span::styled(
                format!("{}▏", crate::security::sanitize_line(&ob.relay)),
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
            format!("{}▏", crate::security::sanitize_line(&ob.name)),
            field_style(ObField::Name),
        ),
        Span::styled("  (optional)", dim),
    ]));
    lines.push(Line::default());
    lines.push(Line::from(Span::styled(
        if ob.busy {
            "Esc / Ctrl+C: cancel creation"
        } else {
            "Tab / ↑↓: move   ←→: choose relay mode   Enter: create   Esc / Ctrl+C: quit"
        },
        dim,
    )));
    lines.push(Line::default());
    lines.push(Line::from(crate::security::sanitize_terminal_text(
        &ob.status, true,
    )));
    let block = Block::default()
        .borders(Borders::ALL)
        .title(" Velta · new account ");
    f.render_widget(
        Paragraph::new(lines)
            .block(block)
            .wrap(Wrap { trim: false }),
        f.area(),
    );
}

/// Returns the new account id, or None when the user quit.
async fn onboard(term: &mut Term, client: &mut Client) -> Result<Option<u32>> {
    let mut ob = Onboard {
        custom: false,
        relay: String::new(),
        name: String::new(),
        field: ObField::Choice,
        status: String::new(),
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
            None => return Ok(None),
        };
        let ctrl_c =
            key.modifiers.contains(KeyModifiers::CONTROL) && key.code == KeyCode::Char('c');
        if ctrl_c || key.code == KeyCode::Esc {
            return Ok(None);
        }
        match key.code {
            KeyCode::Tab | KeyCode::Down => ob.step(true),
            KeyCode::BackTab | KeyCode::Up => ob.step(false),
            KeyCode::Left | KeyCode::Right if ob.field == ObField::Choice => {
                ob.custom = !ob.custom;
            }
            KeyCode::Char(' ') if ob.field == ObField::Choice => ob.custom = !ob.custom,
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
                    Ok(Some(created)) => return Ok(Some(created)),
                    Ok(None) => return Ok(None),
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

async fn reload_chats(app: &mut App, client: &Client) -> Result<()> {
    let ctx = client.context(app.account)?;
    let keep = selected_chat(app).map(|c| c.id);
    app.chats = core_client::list_chats(&ctx).await?;
    let idx = keep
        .and_then(|id| app.chats.iter().position(|c| c.id == id))
        .unwrap_or(0);
    if app.chats.is_empty() {
        app.chat_state.select(None);
    } else {
        app.chat_state.select(Some(idx.min(app.chats.len() - 1)));
    }
    Ok(())
}

async fn reload_msgs(app: &mut App, client: &Client) -> Result<()> {
    let Some(chat) = selected_chat(app).map(|c| c.id) else {
        app.msgs.clear();
        return Ok(());
    };
    let ctx = client.context(app.account)?;
    let want = app.msgs.len().max(PAGE);
    app.msgs = core_client::messages(&ctx, chat, want, None).await?;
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
    older.append(&mut app.msgs);
    app.msgs = older;
    Ok(())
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
    client: &Client,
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
        let tx = update_tx.clone();
        let path = app.update_cache.clone();
        tokio::spawn(async move {
            if let Some(found) = crate::update::tui_check(path).await {
                let _ = tx.send(UpdateMsg::Found(found));
            }
        });
    }
    loop {
        term.draw(|f| draw(f, app))?;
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
                    }
                    Some(Ok(Event::Paste(text))) => handle_paste(app, &text),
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
                reload_chats(app, client).await?;
            }
            if pending.msgs || pending.chats {
                // The chat list reload can move the selection to another chat.
                reload_msgs(app, client).await?;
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
}

/// Does this key type its character? Ctrl+X and Alt+X do not, but AltGr
/// characters are reported as Ctrl+Alt on Windows.
fn types_text(key: &KeyEvent) -> bool {
    key.modifiers.contains(KeyModifiers::CONTROL) == key.modifiers.contains(KeyModifiers::ALT)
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
        app.preview = None;
        return Ok(());
    }
    if app.show_help {
        app.show_help = false;
        return Ok(());
    }
    if app.update_modal.is_some() {
        handle_update_key(app, key.code, update_tx);
        return Ok(());
    }
    if app.focus == Focus::Compose {
        match key.code {
            KeyCode::Esc => app.focus = Focus::Timeline,
            KeyCode::Enter => {
                let text = std::mem::take(&mut app.composer);
                if !text.trim().is_empty() {
                    if let (Some(chat), Ok(ctx)) = (
                        selected_chat(app).map(|c| c.id),
                        client.context(app.account),
                    ) {
                        app.pending_send = None;
                        match core_client::send_text(&ctx, chat, text).await {
                            // Queued is not sent: say so until the relay accepts it.
                            Ok(id) => match core_client::send_outcome(&ctx, id).await {
                                Ok(SendOutcome::Delivered) => {
                                    app.status = format!("sent message {id}");
                                }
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
                            },
                            Err(e) => app.status = format!("send failed: {e:#}"),
                        }
                        reload_msgs(app, client).await?;
                        app.scroll_up = 0;
                    }
                }
                app.focus = Focus::Timeline;
            }
            KeyCode::Backspace => {
                app.composer.pop();
            }
            KeyCode::Char(c) if !c.is_control() && types_text(&key) => app.composer.push(c),
            _ => {}
        }
        return Ok(());
    }

    match key.code {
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
        KeyCode::Tab => {
            app.focus = match app.focus {
                Focus::Chats => Focus::Timeline,
                _ => Focus::Chats,
            }
        }
        KeyCode::Char('h') | KeyCode::Left => app.focus = Focus::Chats,
        KeyCode::Char('l') | KeyCode::Right => app.focus = Focus::Timeline,
        KeyCode::Char('i') | KeyCode::Enter => {
            if selected_chat(app).is_some() {
                app.focus = Focus::Compose;
            }
        }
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
                    reload_msgs(app, client).await?;
                }
            }
            _ => app.scroll_up = app.scroll_up.saturating_sub(1),
        },
        KeyCode::Up | KeyCode::Char('k') => match app.focus {
            Focus::Chats => {
                if !app.chats.is_empty() {
                    let i = app.chat_state.selected().unwrap_or(0).saturating_sub(1);
                    app.chat_state.select(Some(i));
                    app.msgs.clear();
                    app.scroll_up = 0;
                    reload_msgs(app, client).await?;
                }
            }
            _ => app.scroll_up += 1,
        },
        KeyCode::PageUp => {
            if app.focus != Focus::Chats {
                load_older(app, client).await?;
                app.scroll_up += 10;
            }
        }
        KeyCode::Char('g') | KeyCode::Home => {
            if app.focus == Focus::Chats {
                if !app.chats.is_empty() {
                    app.chat_state.select(Some(0));
                    app.msgs.clear();
                    reload_msgs(app, client).await?;
                }
            } else {
                load_older(app, client).await?;
                app.scroll_up = usize::MAX / 2;
            }
        }
        KeyCode::Char('G') | KeyCode::End => {
            if app.focus == Focus::Chats {
                if !app.chats.is_empty() {
                    app.chat_state.select(Some(app.chats.len() - 1));
                    app.msgs.clear();
                    reload_msgs(app, client).await?;
                }
            } else {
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
async fn preview(
    app: &mut App,
    client: &Client,
    #[cfg(feature = "graphics")] gfx: Option<&crate::graphics::Graphics>,
) {
    let Some(msg) = app.msgs.iter().rev().find(|m| m.is_image) else {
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
    Paragraph::new(text.to_string())
        .wrap(Wrap { trim: false })
        .line_count(width)
        .max(1)
}

fn timeline_lines(app: &App) -> Vec<Line<'static>> {
    let mut lines = Vec::new();
    for m in &app.msgs {
        let secs = m.timestamp.rem_euclid(86_400);
        lines.push(Line::from(vec![
            Span::styled(
                m.from.clone(),
                Style::default().add_modifier(Modifier::BOLD),
            ),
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
        if let Some(a) = &m.attachment {
            lines.push(Line::from(format!("  {a}")));
        }
        for l in m.text.lines() {
            lines.push(Line::from(format!("  {l}")));
        }
        lines.push(Line::default());
    }
    lines
}

fn draw(f: &mut ratatui::Frame, app: &mut App) {
    // A paste can hold several lines; show the last ones.
    let composer_width = f.area().width.saturating_sub(2);
    let composer_lines = composer_rows(&app.composer, composer_width);
    let shown_lines = composer_lines.min(COMPOSER_LINES);
    let rows = Layout::default()
        .direction(Direction::Vertical)
        .constraints([
            Constraint::Min(3),
            Constraint::Length(shown_lines as u16 + 2),
            Constraint::Length(1),
        ])
        .split(f.area());
    let cols = Layout::default()
        .direction(Direction::Horizontal)
        .constraints([Constraint::Percentage(30), Constraint::Percentage(70)])
        .split(rows[0]);

    let active = Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED);
    let items: Vec<ListItem> = app
        .chats
        .iter()
        .map(|c| {
            let mark = if c.contact_request { "? " } else { "" };
            ListItem::new(vec![
                Line::from(format!("{mark}{}", c.name)),
                Line::from(Span::styled(
                    format!("  {}", c.preview),
                    Style::default().add_modifier(Modifier::DIM),
                )),
            ])
        })
        .collect();
    let list = List::new(items)
        .block(
            Block::default()
                .borders(Borders::ALL)
                .title(" Chats ")
                .border_style(if app.focus == Focus::Chats {
                    active
                } else {
                    Style::default()
                }),
        )
        .highlight_style(Style::default().add_modifier(Modifier::REVERSED));
    f.render_stateful_widget(list, cols[0], &mut app.chat_state);

    let title = selected_chat(app)
        .map(|c| format!(" {} ", c.name))
        .unwrap_or_else(|| " Messages ".into());
    let block = Block::default()
        .borders(Borders::ALL)
        .title(title)
        .border_style(if app.focus == Focus::Timeline {
            active
        } else {
            Style::default()
        });
    let inner = block.inner(cols[1]);
    f.render_widget(block, cols[1]);

    if let Some(p) = app.preview.as_mut() {
        match p {
            #[cfg(feature = "graphics")]
            Preview::Image(proto) => crate::graphics::render(f, inner, proto),
            Preview::Text(t) => {
                f.render_widget(Paragraph::new(t.clone()).wrap(Wrap { trim: false }), inner)
            }
        }
    } else {
        let lines = timeline_lines(app);
        let height = inner.height as usize;
        // Count rows after wrapping: a long message takes several rows, and
        // counting logical lines left the newest messages below the view.
        let total = Paragraph::new(lines.clone())
            .wrap(Wrap { trim: false })
            .line_count(inner.width);
        let max_scroll = total.saturating_sub(height);
        let up = app.scroll_up.min(max_scroll);
        app.scroll_up = up;
        let offset = max_scroll - up;
        let para = Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .scroll((offset.min(u16::MAX as usize) as u16, 0));
        f.render_widget(para, inner);
    }

    let composer = Paragraph::new(app.composer.clone())
        .wrap(Wrap { trim: false })
        .block(
            Block::default()
                .borders(Borders::ALL)
                .title(if app.focus == Focus::Compose {
                    " Compose (Enter send, Esc cancel) "
                } else {
                    " Compose (i) "
                })
                .border_style(if app.focus == Focus::Compose {
                    active
                } else {
                    Style::default()
                }),
        );
    let hidden = (composer_lines - shown_lines).min(u16::MAX as usize) as u16;
    f.render_widget(composer.scroll((hidden, 0)), rows[1]);

    let help = if app.status.is_empty() {
        "j/k move  Tab/h/l pane  i compose  g/G jump  PgUp older  p preview  ? help  q quit"
            .to_string()
    } else {
        app.status.clone()
    };
    match &app.update {
        Some(u) => {
            let badge = format!(" ↑ {} [U] ", u.version);
            let cols = Layout::default()
                .direction(Direction::Horizontal)
                .constraints([
                    Constraint::Min(0),
                    Constraint::Length(badge.chars().count() as u16),
                ])
                .split(rows[2]);
            f.render_widget(Paragraph::new(help), cols[0]);
            f.render_widget(
                Paragraph::new(badge).style(Style::default().add_modifier(Modifier::REVERSED)),
                cols[1],
            );
        }
        None => f.render_widget(Paragraph::new(help), rows[2]),
    }

    if app.show_help {
        draw_help(f);
    }
    if app.update_modal.is_some() {
        draw_update_modal(f, app);
    }
}

fn centered(area: ratatui::layout::Rect, width: u16, height: u16) -> ratatui::layout::Rect {
    let w = width.min(area.width);
    let h = height.min(area.height);
    ratatui::layout::Rect {
        x: area.x + (area.width - w) / 2,
        y: area.y + (area.height - h) / 2,
        width: w,
        height: h,
    }
}

const HELP_LINES: &[&str] = &[
    "j/k, Up/Down     move in the focused pane",
    "Tab, h/l         switch pane",
    "i, Enter         compose; Enter sends, Esc cancels",
    "g/G, Home/End    jump to top / bottom",
    "PgUp             load older messages",
    "p                preview the newest image (any key closes)",
    "U                update available: open the update dialog",
    "q, Ctrl+C        quit",
    "",
    "any key closes this help",
];

fn draw_help(f: &mut ratatui::Frame) {
    let area = centered(f.area(), 60, HELP_LINES.len() as u16 + 2);
    f.render_widget(Clear, area);
    let lines: Vec<Line> = HELP_LINES.iter().map(|l| Line::from(*l)).collect();
    f.render_widget(
        Paragraph::new(lines).block(Block::default().borders(Borders::ALL).title(" Keys ")),
        area,
    );
}

fn draw_update_modal(f: &mut ratatui::Frame, app: &mut App) {
    let Some(u) = app.update.clone() else { return };
    let Some(m) = &mut app.update_modal else {
        return;
    };
    let area = centered(f.area(), 72, 20);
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
        .title(format!(" Update available: {} ", u.version))
        .title_bottom(Line::from(format!(" {actions} ")));
    let inner = block.inner(area);
    f.render_widget(block, area);
    let parts = Layout::default()
        .direction(Direction::Vertical)
        .constraints([Constraint::Min(1), Constraint::Length(2)])
        .split(inner);
    let para = Paragraph::new(lines).wrap(Wrap { trim: false });
    let total = para.line_count(parts[0].width);
    let max = total
        .saturating_sub(parts[0].height as usize)
        .min(u16::MAX as usize) as u16;
    m.scroll = m.scroll.min(max);
    f.render_widget(para.scroll((m.scroll, 0)), parts[0]);
    if !m.message.is_empty() {
        f.render_widget(
            Paragraph::new(m.message.clone()).wrap(Wrap { trim: false }),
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
            if let Some(u) = &app.update {
                let _ = crate::update::dismiss(&app.update_cache, &u.version);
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
                mention: Some("#m3f9a1c02".into()),
            }],
            scroll_up: 0,
            focus: Focus::Chats,
            composer: String::new(),
            status: String::new(),
            account: None,
            graphics_on: false,
            preview: None,
            quit: false,
            pending_send: None,
            update: None,
            update_modal: None,
            show_help: false,
            update_cache: PathBuf::new(),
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
}

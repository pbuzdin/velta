//! TUI: chat list | message timeline + composer, or one pane at a time on
//! narrow terminals (portrait phones, narrow tmux splits).

use std::io::{self, stdout, Stdout};
use std::time::{Duration, Instant};

use anyhow::Result;
use crossterm::event::{
    DisableBracketedPaste, Event, EventStream, KeyCode, KeyEvent, KeyEventKind, KeyModifiers,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, EnterAlternateScreen, LeaveAlternateScreen,
};
use futures_util::StreamExt;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::{Constraint, Direction, Layout, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, Clear, List, ListItem, ListState, Paragraph, Widget, Wrap};
use ratatui::Terminal;

use crate::cli::{Cli, LayoutMode};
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
    /// Layout preference (`--layout`, cycled with `L`).
    layout: LayoutMode,
    /// Terminal width of the last draw, so keys resolve `auto` the same way.
    width: u16,
    show_help: bool,
}

impl App {
    fn pane_layout(&self) -> PaneLayout {
        resolve_layout(self.layout, self.width)
    }

    fn single_pane(&self) -> bool {
        self.pane_layout() == PaneLayout::Single
    }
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
        layout: match cli.command {
            crate::cli::Command::Tui { layout } => layout,
            _ => LayoutMode::Auto,
        },
        width: term.size().map(|s| s.width).unwrap_or(SPLIT_MIN_WIDTH),
        show_help: false,
    };
    #[cfg(feature = "graphics")]
    if let Some(g) = &gfx {
        app.status = format!("graphics: {}", g.protocol_name());
    }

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
            #[cfg(feature = "graphics")]
            gfx.as_ref(),
        )
        .await
    }
    .await;

    client.accounts.stop_io().await;
    discard_pending_input();
    drop(guard);
    res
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
    #[cfg(feature = "graphics")] gfx: Option<&crate::graphics::Graphics>,
) -> Result<()> {
    reload_chats(app, client).await?;
    reload_msgs(app, client).await?;
    let mut input = EventStream::new();
    let emitter = client.accounts.get_event_emitter();
    let mut pending = Refresh::default();
    let mut last_reload = Instant::now();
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
                        handle_key(app, client, key, #[cfg(feature = "graphics")] gfx).await?;
                    }
                    Some(Ok(Event::Paste(text))) => handle_paste(app, &text),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(e.into()),
                    None => return Ok(()),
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
    if app.focus != Focus::Compose || app.preview.is_some() {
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

/// Composer keys other than Enter (which sends).
fn compose_edit(app: &mut App, key: &KeyEvent) {
    match key.code {
        // Leaves the composer for the message history; in single-pane mode a
        // second Esc (or `b`) then goes back to the chat list.
        KeyCode::Esc => app.focus = Focus::Timeline,
        KeyCode::Backspace => {
            app.composer.pop();
        }
        KeyCode::Char(c) if !c.is_control() && types_text(key) => app.composer.push(c),
        _ => {}
    }
}

/// Keys outside the composer that only move focus or change the view.
/// Returns true when the key was handled.
fn view_key(app: &mut App, code: KeyCode) -> bool {
    let single = app.single_pane();
    match code {
        KeyCode::Char('q') => app.quit = true,
        KeyCode::Char('?') => app.show_help = true,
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
        KeyCode::Char('i') | KeyCode::Enter => {
            if selected_chat(app).is_some() {
                app.focus = Focus::Compose;
            }
        }
        _ => return false,
    }
    true
}

async fn handle_key(
    app: &mut App,
    client: &Client,
    key: KeyEvent,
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
        // Any key closes the help overlay.
        app.show_help = false;
        return Ok(());
    }
    if app.focus == Focus::Compose && key.code != KeyCode::Enter {
        compose_edit(app, &key);
        return Ok(());
    }
    if app.focus == Focus::Compose {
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
        return Ok(());
    }

    if view_key(app, key.code) {
        return Ok(());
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

/// Cut `text` to at most `width` terminal columns (ASCII-width estimate is
/// fine for the hint line; wide glyphs only make it shorter).
fn fit(text: &str, width: u16) -> String {
    text.chars().take(width as usize).collect()
}

/// Status-bar text: a pending status message, else key hints. Narrow
/// terminals get short hints for the active view so nothing is clipped.
fn status_line(app: &App, width: u16) -> String {
    if !app.status.is_empty() {
        return app.status.clone();
    }
    if width < 40 {
        // Very narrow (split panes, small windows): keep the hints short.
        return match app.focus {
            Focus::Compose => "Enter send  Esc back".into(),
            Focus::Chats => "Enter open  ? help  q quit".into(),
            Focus::Timeline if app.single_pane() => "Esc chats  i write  ? help".into(),
            Focus::Timeline => "i write  ? help  q quit".into(),
        };
    }
    if width < SPLIT_MIN_WIDTH {
        return match app.focus {
            Focus::Compose => "Enter send  Esc back  Ctrl+C quit".into(),
            Focus::Chats => "\u{2191}\u{2193} select  Enter open  ? help  q quit".into(),
            Focus::Timeline if app.single_pane() => {
                "Esc chats  i write  \u{2191}\u{2193} scroll  ? help".into()
            }
            Focus::Timeline => "i write  \u{2191}\u{2193} scroll  ? help  q quit".into(),
        };
    }
    "j/k move  Tab/h/l pane  i compose  g/G jump  PgUp older  p preview  L layout  ? help  q quit"
        .into()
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

const HELP_LINES: &[&str] = &[
    "j/k, \u{2191}/\u{2193}   move in the focused pane",
    "Tab, h/l    switch pane",
    "i           compose; Enter sends, Esc leaves the composer",
    "Enter       compose (split); open the chat (single pane, chat list)",
    "Esc, b      single pane: back from the chat to the chat list",
    "g/G         jump to top / bottom",
    "PgUp        load older messages",
    "p           preview the newest image",
    "L           layout: auto -> single -> split",
    "?           this help",
    "q, Ctrl+C   quit",
    "",
    "--layout auto|split|single",
    "auto: one pane below 80 columns, split from 80",
    "",
    "any key closes",
];

fn draw_help(f: &mut ratatui::Frame) {
    let area = f.area();
    // Size the popup to the wrapped text, so narrow screens lose no lines.
    let inner_w = area.width.saturating_sub(4).clamp(1, 62);
    let lines: Vec<Line> = HELP_LINES.iter().map(|l| Line::from(*l)).collect();
    let needed = Paragraph::new(lines.clone())
        .wrap(Wrap { trim: false })
        .line_count(inner_w);
    let rect = popup_rect(
        area,
        64,
        (needed.min(u16::MAX as usize) as u16).saturating_add(2),
    );
    Clear.render(rect, f.buffer_mut());
    f.render_widget(
        Paragraph::new(lines)
            .block(Block::default().borders(Borders::ALL).title(" Help "))
            .wrap(Wrap { trim: false }),
        rect,
    );
}

fn draw_too_small(f: &mut ratatui::Frame) {
    f.render_widget(
        Paragraph::new("Terminal too small").wrap(Wrap { trim: false }),
        f.area(),
    );
}

fn too_small(area: Rect) -> bool {
    area.width < MIN_WIDTH || area.height < MIN_HEIGHT
}

fn draw(f: &mut ratatui::Frame, app: &mut App) {
    let area = f.area();
    app.width = area.width;
    if too_small(area) {
        draw_too_small(f);
        return;
    }
    let layout = app.pane_layout();
    let single = layout == PaneLayout::Single;
    let show_list = !single || app.focus == Focus::Chats;
    let show_chat = !single || app.focus != Focus::Chats;
    // The chat list in single-pane mode has no composer row.
    let show_composer = show_chat;

    // A paste can hold several lines; show the last ones.
    let composer_width = area.width.saturating_sub(2);
    let composer_lines = composer_rows(&app.composer, composer_width.max(1));
    let shown_lines = composer_lines.min(COMPOSER_LINES);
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
        ])
        .split(area);
    let (list_area, chat_area) = if single {
        (rows[0], rows[0])
    } else {
        let cols = Layout::default()
            .direction(Direction::Horizontal)
            .constraints([Constraint::Percentage(30), Constraint::Percentage(70)])
            .split(rows[0]);
        (cols[0], cols[1])
    };

    let active = Style::default().add_modifier(Modifier::BOLD | Modifier::REVERSED);
    if show_list {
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
        f.render_stateful_widget(list, list_area, &mut app.chat_state);
    }

    if show_chat {
        let title = match selected_chat(app) {
            Some(c) if single => format!(" {} \u{b7} Esc: chats ", c.name),
            Some(c) => format!(" {} ", c.name),
            None if single => " Messages \u{b7} Esc: chats ".into(),
            None => " Messages ".into(),
        };
        let block = Block::default()
            .borders(Borders::ALL)
            .title(title)
            .border_style(if app.focus == Focus::Timeline {
                active
            } else {
                Style::default()
            });
        let inner = block.inner(chat_area);
        f.render_widget(block, chat_area);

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
                .line_count(inner.width.max(1));
            let max_scroll = total.saturating_sub(height);
            let up = app.scroll_up.min(max_scroll);
            app.scroll_up = up;
            let offset = max_scroll - up;
            let para = Paragraph::new(lines)
                .wrap(Wrap { trim: false })
                .scroll((offset.min(u16::MAX as usize) as u16, 0));
            f.render_widget(para, inner);
        }
    }

    if show_composer {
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
    }

    let help = fit(&status_line(app, area.width), area.width);
    f.render_widget(Paragraph::new(help), rows[2]);

    if app.show_help {
        draw_help(f);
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
            layout: LayoutMode::Split,
            width: 80,
            show_help: false,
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
        if app.focus == Focus::Compose && code != KeyCode::Enter {
            compose_edit(app, &KeyEvent::new(code, KeyModifiers::NONE));
            return;
        }
        if app.focus == Focus::Compose {
            app.focus = Focus::Timeline;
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
            rows[35].contains("L layout") && rows[35].contains("? help"),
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
}

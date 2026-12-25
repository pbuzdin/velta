//! Minimal two-pane TUI: chat list | message timeline + composer.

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
use ratatui::layout::{Constraint, Direction, Layout};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Block, Borders, List, ListItem, ListState, Paragraph, Wrap};
use ratatui::Terminal;

use crate::cli::Cli;
use crate::core_client::{self, ChatRow, Client, MsgRow};

const PAGE: usize = 50;
/// Most composer lines shown at once.
const COMPOSER_LINES: usize = 5;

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
        execute!(stdout(), EnterAlternateScreen)?;
        // Without this a paste arrives as key presses: its first newline sends
        // and the rest runs as commands. crossterm parses pastes on Unix only;
        // on Windows the paste markers themselves would arrive as keys.
        #[cfg(unix)]
        execute!(stdout(), crossterm::event::EnableBracketedPaste)?;
        let term = Terminal::new(CrosstermBackend::new(stdout()))?;
        Ok((Self, term))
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
    };
    #[cfg(feature = "graphics")]
    if let Some(g) = &gfx {
        app.status = format!("graphics: {}", g.protocol_name());
    }

    let res = event_loop(
        &mut term,
        &mut app,
        client,
        #[cfg(feature = "graphics")]
        gfx.as_ref(),
    )
    .await;

    client.accounts.stop_io().await;
    discard_pending_input();
    drop(guard);
    res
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
    let (Some(chat), Some(oldest)) = (
        selected_chat(app).map(|c| c.id),
        app.msgs.first().map(|m| m.id),
    ) else {
        return Ok(());
    };
    let ctx = client.context(app.account)?;
    let mut older = core_client::messages(&ctx, chat, PAGE, Some(oldest)).await?;
    if older.is_empty() {
        app.status = "start of chat".into();
        return Ok(());
    }
    older.append(&mut app.msgs);
    app.msgs = older;
    Ok(())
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
    loop {
        term.draw(|f| draw(f, app))?;
        if app.quit {
            return Ok(());
        }
        tokio::select! {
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
                if ev.is_none() { continue; }
                // Coalesce bursts so a flood of events costs one reload.
                while let Ok(Some(_)) = tokio::time::timeout(std::time::Duration::from_millis(50), emitter.recv()).await {}
                reload_chats(app, client).await?;
                reload_msgs(app, client).await?;
            }
        }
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
                        match core_client::send_text(&ctx, chat, text).await {
                            Ok(_) => app.status = "sent".into(),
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
    let composer_lines = app.composer.split('\n').count();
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
        let max_scroll = lines.len().saturating_sub(height);
        let up = app.scroll_up.min(max_scroll);
        app.scroll_up = up;
        let offset = max_scroll - up;
        let para = Paragraph::new(lines)
            .wrap(Wrap { trim: false })
            .scroll((offset.min(u16::MAX as usize) as u16, 0));
        f.render_widget(para, inner);
    }

    let composer = Paragraph::new(app.composer.clone()).block(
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
        "j/k move  Tab/h/l pane  i compose  g/G jump  PgUp older  p preview  q quit".to_string()
    } else {
        app.status.clone()
    };
    f.render_widget(Paragraph::new(help), rows[2]);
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
}

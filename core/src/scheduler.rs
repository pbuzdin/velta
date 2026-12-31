use std::cmp;
use std::future::Future;
use std::num::NonZeroUsize;
use std::pin::Pin;
use std::sync::atomic::Ordering;

use anyhow::{Context as _, Error, Result};
use async_channel::{self as channel, Receiver, Sender};
use futures_lite::FutureExt;
use tokio::sync::{RwLock, oneshot};
use tokio::task::{self, JoinSet};
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;

pub(crate) use self::connectivity::ConnectivityStore;
use crate::config::Config;
use crate::contact::{ContactId, RecentlySeenLoop};
use crate::context::Context;
use crate::download::{download_known_post_messages_without_pre_message, download_msgs};
use crate::ephemeral;
use crate::events::EventType;
use crate::imap::{Imap, session::Session};
use crate::keyupdate::{maybe_send_keyupdate_message, schedule_keyupdate_check};
use crate::location;
use crate::log::{LogExt, warn};
use crate::reaction::broadcast_reactions::maybe_broadcast_reactions;
use crate::smtp::{Smtp, send_smtp_messages};
use crate::sql;
use crate::stats::maybe_send_stats;
use crate::tools::{self, duration_to_str, maybe_add_time_based_warnings, time, time_elapsed};
use crate::transport::ConfiguredLoginParam;
use crate::{constants, stats};

pub(crate) mod connectivity;

/// State of the IO scheduler, as stored on the [`Context`].
///
/// The IO scheduler can be stopped or started, but core can also pause it.  After pausing
/// the IO scheduler will be restarted only if it was running before paused or
/// [`Context::start_io`] was called in the meantime while it was paused.
#[derive(Debug, Default)]
pub(crate) struct SchedulerState {
    inner: RwLock<InnerSchedulerState>,
    /// Velta #27 (#241): an interrupt skipped by a #18 `try_read` (IO
    /// start/stop held the lock) is delivered on the next start instead of
    /// being lost.
    velta_wake_pending: std::sync::atomic::AtomicBool,
    /// Velta #394: abort an in-flight SMTP send so a per-message bind is
    /// read before that attempt can finish on the relay it was already using.
    /// `notify_waiters` stores no permit, so a kick during idle does not
    /// cancel the next send.
    velta_smtp_kick: tokio::sync::Notify,
    /// Velta #1128: generation counter debouncing IO apply on paused-transport set changes.
    pub(crate) velta_transport_apply_gen: std::sync::atomic::AtomicU64,
}

impl SchedulerState {
    pub(crate) fn new() -> Self {
        Default::default()
    }

    /// Whether the scheduler is currently running.
    pub(crate) async fn is_running(&self) -> bool {
        let inner = self.inner.read().await;
        matches!(*inner, InnerSchedulerState::Started(_))
    }

    /// Starts the scheduler if it is not yet started.
    pub(crate) async fn start(&self, context: &Context) {
        let mut inner = self.inner.write().await;
        match *inner {
            // Velta #27: a wake skipped while a no-op start was queued.
            InnerSchedulerState::Started(ref scheduler) => {
                if self.velta_wake_pending.swap(false, Ordering::SeqCst) {
                    scheduler.interrupt_inbox();
                    scheduler.interrupt_smtp();
                    // Velta #27 (#260): the running start delivers skipped ephemeral wakes too.
                    scheduler.interrupt_ephemeral_task();
                }
            }
            InnerSchedulerState::Stopped => Self::do_start(&mut inner, context).await,
            InnerSchedulerState::Paused {
                ref mut started, ..
            } => *started = true,
        }
        context.update_connectivities(&inner);
    }

    /// Starts the scheduler if it is not yet started.
    async fn do_start(inner: &mut InnerSchedulerState, context: &Context) {
        info!(context, "starting IO");

        // Notify message processing loop
        // to allow processing old messages after restart.
        context.new_msgs_notify.notify_one();

        match Scheduler::start(context).await {
            Ok(scheduler) => {
                // Velta #27: deliver interrupts skipped during the restart.
                if context
                    .scheduler
                    .velta_wake_pending
                    .swap(false, Ordering::SeqCst)
                {
                    scheduler.interrupt_inbox();
                    scheduler.interrupt_smtp();
                    // Velta #27 (#260): the restart delivers skipped ephemeral wakes too.
                    scheduler.interrupt_ephemeral_task();
                }
                *inner = InnerSchedulerState::Started(scheduler);
                context.emit_event(EventType::ConnectivityChanged);
            }
            Err(err) => error!(context, "Failed to start IO: {:#}", err),
        }
    }

    /// Stops the scheduler if it is currently running.
    pub(crate) async fn stop(&self, context: &Context) {
        let mut inner = self.inner.write().await;
        match *inner {
            InnerSchedulerState::Started(_) => {
                Self::do_stop(&mut inner, context, InnerSchedulerState::Stopped).await
            }
            InnerSchedulerState::Stopped => (),
            InnerSchedulerState::Paused {
                ref mut started, ..
            } => *started = false,
        }
        context.update_connectivities(&inner);
    }

    /// Stops the scheduler if it is currently running.
    async fn do_stop(
        inner: &mut InnerSchedulerState,
        context: &Context,
        new_state: InnerSchedulerState,
    ) {
        // Sending an event wakes up event pollers (get_next_event)
        // so the caller of stop_io() can arrange for proper termination.
        // For this, the caller needs to instruct the event poller
        // to terminate on receiving the next event and then call stop_io()
        // which will emit the below event(s)
        info!(context, "stopping IO");

        // Wake up message processing loop even if there are no messages
        // to allow for clean shutdown.
        context.new_msgs_notify.notify_one();

        let prev_state = std::mem::replace(inner, new_state);
        context.emit_event(EventType::ConnectivityChanged);
        match prev_state {
            InnerSchedulerState::Started(scheduler) => scheduler.stop(context).await,
            InnerSchedulerState::Stopped | InnerSchedulerState::Paused { .. } => (),
        }
    }

    /// Pauses the IO scheduler.
    ///
    /// If it is currently running the scheduler will be stopped.  When the
    /// [`IoPausedGuard`] is dropped the scheduler is started again.
    ///
    /// If in the meantime [`SchedulerState::start`] or [`SchedulerState::stop`] is called
    /// resume will do the right thing and restore the scheduler to the state requested by
    /// the last call.
    pub(crate) async fn pause(&'_ self, context: &Context) -> Result<IoPausedGuard> {
        {
            let mut inner = self.inner.write().await;
            match *inner {
                InnerSchedulerState::Started(_) => {
                    let new_state = InnerSchedulerState::Paused {
                        started: true,
                        pause_guards_count: NonZeroUsize::MIN,
                    };
                    Self::do_stop(&mut inner, context, new_state).await;
                }
                InnerSchedulerState::Stopped => {
                    *inner = InnerSchedulerState::Paused {
                        started: false,
                        pause_guards_count: NonZeroUsize::MIN,
                    };
                }
                InnerSchedulerState::Paused {
                    ref mut pause_guards_count,
                    ..
                } => {
                    *pause_guards_count = pause_guards_count
                        .checked_add(1)
                        .ok_or_else(|| Error::msg("Too many pause guards active"))?
                }
            }
            context.update_connectivities(&inner);
        }

        let (tx, rx) = oneshot::channel();
        let context = context.clone();
        tokio::spawn(async move {
            rx.await.ok();
            let mut inner = context.scheduler.inner.write().await;
            match *inner {
                InnerSchedulerState::Started(_) => {
                    warn!(&context, "IoPausedGuard resume: started instead of paused");
                }
                InnerSchedulerState::Stopped => {
                    warn!(&context, "IoPausedGuard resume: stopped instead of paused");
                }
                InnerSchedulerState::Paused {
                    ref started,
                    ref mut pause_guards_count,
                } => {
                    if *pause_guards_count == NonZeroUsize::MIN {
                        match *started {
                            true => SchedulerState::do_start(&mut inner, &context).await,
                            false => *inner = InnerSchedulerState::Stopped,
                        }
                    } else {
                        let new_count = pause_guards_count.get() - 1;
                        // SAFETY: Value was >=2 before due to if condition
                        *pause_guards_count = NonZeroUsize::new(new_count).unwrap();
                    }
                }
            }
            context.update_connectivities(&inner);
        });
        Ok(IoPausedGuard { sender: Some(tx) })
    }

    /// Restarts the scheduler, only if it is running.
    pub(crate) async fn restart(&self, context: &Context) {
        info!(context, "restarting IO");
        // Velta #1128: hold one write lock across stop+start so a concurrent
        // stop() cannot land between them and be undone by our start().
        let mut inner = self.inner.write().await;
        if matches!(*inner, InnerSchedulerState::Started(_)) {
            Self::do_stop(&mut inner, context, InnerSchedulerState::Stopped).await;
            Self::do_start(&mut inner, context).await;
        }
        context.update_connectivities(&inner);
    }

    /// Indicate that the network likely has come back.
    pub(crate) async fn maybe_network(&self) {
        self.interrupt_inbox_idle().await;
        self.interrupt_smtp().await;
    }

    /// Interrupts IDLE on all transports so that they fetch,
    /// and marks them as having work to do.
    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn interrupt_inbox_idle(&self) {
        // Velta #18 (interrupt_inbox_idle): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_inbox_idle): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        let inboxes = match *inner {
            InnerSchedulerState::Started(ref scheduler) => {
                scheduler.interrupt_inbox();
                scheduler
                    .inboxes
                    .iter()
                    .map(|b| b.conn_state.state.connectivity.clone())
                    .collect::<Vec<_>>()
            }
            _ => return,
        };
        drop(inner);
        connectivity::idle_interrupted(inboxes);
    }

    /// Indicate that the network likely is lost.
    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn maybe_network_lost(&self, context: &Context) {
        // Velta #18 (maybe_network_lost): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (maybe_network_lost): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        let stores = match *inner {
            InnerSchedulerState::Started(ref scheduler) => {
                scheduler.maybe_network_lost();
                scheduler
                    .boxes()
                    .map(|b| b.conn_state.state.connectivity.clone())
                    .collect()
            }
            _ => return,
        };
        drop(inner);
        connectivity::maybe_network_lost(context, stores);
    }

    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn interrupt_inbox(&self) {
        // Velta #18 (interrupt_inbox): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_inbox): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        if let InnerSchedulerState::Started(ref scheduler) = *inner {
            scheduler.interrupt_inbox();
        }
    }

    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn interrupt_smtp(&self) {
        // Velta #18 (interrupt_smtp): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_smtp): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        if let InnerSchedulerState::Started(ref scheduler) = *inner {
            scheduler.interrupt_smtp();
        }
    }

    /// Velta #394: drop the SMTP attempt already on the wire.
    pub(crate) fn velta_kick_smtp(&self) {
        self.velta_smtp_kick.notify_waiters();
    }

    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn interrupt_ephemeral_task(&self) {
        // Velta #18 (interrupt_ephemeral_task): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_ephemeral_task): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        if let InnerSchedulerState::Started(ref scheduler) = *inner {
            scheduler.interrupt_ephemeral_task();
        }
    }

    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn interrupt_location(&self) {
        // Velta #18 (interrupt_location): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_location): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        if let InnerSchedulerState::Started(ref scheduler) = *inner {
            scheduler.interrupt_location();
        }
    }

    #[allow(clippy::unused_async)] // Velta #18: try_read() removed the only await; upstream callers .await this
    pub(crate) async fn interrupt_recently_seen(&self, contact_id: ContactId, timestamp: i64) {
        // Velta #18 (interrupt_recently_seen): never wait behind an IO start/stop (#176).
        let Ok(inner) = self.inner.try_read() else {
            // Velta #27 (interrupt_recently_seen): remember the wake for the next start.
            self.velta_wake_pending.store(true, Ordering::SeqCst);
            return;
        };
        if let InnerSchedulerState::Started(ref scheduler) = *inner {
            scheduler.interrupt_recently_seen(contact_id, timestamp);
        }
    }

    /// Fetches from all transports at once, each on a dedicated connection,
    /// with I/O paused so that the scheduler does not connect as well.
    ///
    /// Returns as soon as one transport fetched messages:
    /// the others then fetch nothing more and are dropped,
    /// so that a caller woken up by a push notification
    /// does not wait for a transport that may never answer.
    pub(crate) async fn background_fetch_any(&self, context: &Context) -> Result<()> {
        let _pause_guard = self.pause(context).await?;

        let stop_token = CancellationToken::new();
        let mut set = JoinSet::new();
        // Velta patch (#24, #189): paused transports are not fetched.
        let velta_disabled = crate::transport::velta_disabled_transports(context).await?;
        for (transport_id, param) in ConfiguredLoginParam::load_all(context).await? {
            if velta_disabled.contains(&param.addr.to_lowercase()) {
                continue;
            }
            let context = context.clone();
            let stop_token = stop_token.clone();
            set.spawn(async move {
                match background_fetch_from_transport(&context, transport_id, param, stop_token)
                    .await
                {
                    Ok(fetched) => fetched,
                    Err(err) => {
                        warn!(context, "Transport {transport_id}: fetch failed: {err:#}.");
                        false
                    }
                }
            });
        }

        while let Some(fetched) = set.join_next().await {
            if fetched.context("background_fetch_any: Failed to join a task")? {
                break;
            }
        }
        Ok(())
    }
}

async fn background_fetch_from_transport(
    context: &Context,
    transport_id: u32,
    param: ConfiguredLoginParam,
    stop_token: CancellationToken,
) -> Result<bool> {
    // A single fetch has nothing to interrupt.
    let (_, idle_interrupt_receiver) = channel::bounded(1);
    let mut connection = Imap::new(context, transport_id, param, idle_interrupt_receiver).await?;
    connection.background_fetch_stop_token = Some(stop_token);
    let mut session = connection.prepare(context).await?;

    let folder = connection.folder.clone();
    connection
        .fetch_delete(context, &mut session, &folder)
        .await
}

#[derive(Debug, Default)]
pub(crate) enum InnerSchedulerState {
    Started(Scheduler),
    #[default]
    Stopped,
    Paused {
        started: bool,
        pause_guards_count: NonZeroUsize,
    },
}

/// Guard to make sure the IO Scheduler is resumed.
///
/// Returned by [`SchedulerState::pause`].  To resume the IO scheduler simply drop this
/// guard.
#[derive(Default, Debug)]
pub(crate) struct IoPausedGuard {
    sender: Option<oneshot::Sender<()>>,
}

impl Drop for IoPausedGuard {
    fn drop(&mut self) {
        if let Some(sender) = self.sender.take() {
            // Can only fail if receiver is dropped, but then we're already resumed.
            sender.send(()).ok();
        }
    }
}

#[derive(Debug)]
struct SchedBox {
    /// Address at the used chatmail/email relay
    addr: String,

    /// Folder name
    folder: String,

    conn_state: ImapConnectionState,

    /// IMAP loop task handle.
    handle: task::JoinHandle<()>,
}

/// Job and connection scheduler.
#[derive(Debug)]
pub(crate) struct Scheduler {
    /// Inboxes, one per transport.
    inboxes: Vec<SchedBox>,
    smtp: SmtpConnectionState,
    smtp_handle: task::JoinHandle<()>,
    ephemeral_handle: task::JoinHandle<()>,
    ephemeral_interrupt_send: Sender<()>,
    location_handle: task::JoinHandle<()>,
    location_interrupt_send: Sender<()>,

    recently_seen_loop: RecentlySeenLoop,
}

async fn inbox_loop(ctx: Context, inbox_handlers: ImapConnectionHandlers) {
    use futures::future::FutureExt;

    info!(ctx, "Starting inbox loop.");
    let ImapConnectionHandlers {
        mut connection,
        stop_token,
    } = inbox_handlers;

    let transport_id = connection.transport_id();
    let ctx1 = ctx.clone();
    let fut = async move {
        let ctx = ctx1;

        let mut old_session: Option<Session> = None;
        loop {
            let session = if let Some(session) = old_session.take() {
                session
            } else {
                info!(
                    ctx,
                    "Transport {transport_id}: Preparing new IMAP session for inbox."
                );
                match connection.prepare(&ctx).await {
                    Err(err) => {
                        warn!(
                            ctx,
                            "Transport {transport_id}: Failed to prepare inbox connection: {err:#}."
                        );
                        continue;
                    }
                    Ok(session) => {
                        info!(
                            ctx,
                            "Transport {transport_id}: Prepared new IMAP session for inbox."
                        );
                        // Velta #898: SMTP does not dial while every IMAP connection is
                        // in error. This one is up, so send what is waiting.
                        ctx.scheduler.interrupt_smtp().await;
                        session
                    }
                }
            };

            match inbox_fetch_idle(&ctx, &mut connection, session).await {
                Err(err) => warn!(
                    ctx,
                    "Transport {transport_id}: Failed inbox fetch_idle: {err:#}."
                ),
                Ok(session) => {
                    old_session = Some(session);
                }
            }
        }
    };

    stop_token
        .cancelled()
        .map(|_| {
            info!(ctx, "Transport {transport_id}: Shutting down inbox loop.");
        })
        .race(fut)
        .await;
}

/// Same as `context.restart_io_if_running()`, but `Box::pin`ed and with a `+ Send` bound
/// to break the async type cycle with the IMAP loop it restarts.
fn restart_io_if_running_boxed(context: Context) -> Pin<Box<dyn Future<Output = ()> + Send>> {
    Box::pin(async move { context.restart_io_if_running().await })
}

async fn inbox_fetch_idle(ctx: &Context, imap: &mut Imap, mut session: Session) -> Result<Session> {
    let transport_id = session.transport_id();

    // Update quota no more than once a minute.
    if ctx.quota_needs_update(session.transport_id(), 60).await
        && let Err(err) = ctx.update_recent_quota(&mut session, &imap.folder).await
    {
        warn!(
            ctx,
            "Transport {transport_id}: Failed to update quota: {err:#}."
        );
    }

    if let Ok(()) = imap.resync_request_receiver.try_recv()
        && let Err(err) = session.resync_uids_with_server(ctx, &imap.folder).await
    {
        warn!(
            ctx,
            "Transport {transport_id}: Failed to resync UIDs: {err:#}."
        );
        imap.resync_request_sender.try_send(()).ok();
    }

    maybe_add_time_based_warnings(ctx).await;
    sql::maybe_add_unencrypted_device_msg(ctx)
        .await
        .log_err(ctx)
        .ok();

    match ctx.get_config_i64(Config::LastHousekeeping).await {
        Ok(last_housekeeping_time) => {
            let next_housekeeping_time =
                last_housekeeping_time.saturating_add(constants::HOUSEKEEPING_PERIOD);
            if next_housekeeping_time <= time() {
                sql::housekeeping(ctx).await.log_err(ctx).ok();
            }
        }
        Err(err) => {
            warn!(
                ctx,
                "Transport {transport_id}: Failed to get last housekeeping time: {err:#}"
            );
        }
    };

    maybe_broadcast_reactions(ctx).await.log_err(ctx).ok();

    session
        .update_metadata(ctx)
        .await
        .context("update_metadata")?;
    if let Err(err) = session.register_token(ctx).await {
        warn!(
            ctx,
            "Transport {transport_id}: Failed to register push token: {err:#}."
        );
    }

    maybe_send_stats(ctx).await.log_err(ctx).ok();

    let session = fetch_idle(ctx, imap, session).await?;
    Ok(session)
}

/// Implement a single iteration of IMAP loop.
///
/// This function performs all IMAP operations on a single folder, selecting it if necessary and
/// handling all the errors. In case of an error, an error is returned and connection is dropped,
/// otherwise connection is returned.
async fn fetch_idle(ctx: &Context, connection: &mut Imap, mut session: Session) -> Result<Session> {
    let transport_id = session.transport_id();

    let watch_folder = connection.folder.clone();

    session
        .store_seen_flags_on_imap(ctx)
        .await
        .context("store_seen_flags_on_imap")?;

    // Fetch the watched folder.
    connection
        .fetch_delete(ctx, &mut session, &watch_folder)
        .await
        .context("fetch_delete")?;

    download_known_post_messages_without_pre_message(ctx, &mut session).await?;
    download_msgs(ctx, &mut session)
        .await
        .context("download_msgs")?;

    if ctx.restart_io_after_fetch.swap(false, Ordering::Relaxed) {
        // Restarting IO cancels the IMAP loop.
        // Therefore, we only restart when we're anyways about to go IDLE.
        task::spawn(restart_io_if_running_boxed(ctx.clone()));
    }

    connection.connectivity.set_idle(ctx);

    ctx.emit_event(EventType::ImapInboxIdle);

    if !session.can_idle() {
        info!(
            ctx,
            "Transport {transport_id}: IMAP session does not support IDLE, going to fake idle."
        );
        connection.fake_idle(ctx, &watch_folder).await?;
        return Ok(session);
    }

    if ctx
        .get_config_bool(Config::DisableIdle)
        .await
        .context("Failed to get disable_idle config")
        .log_err(ctx)
        .unwrap_or_default()
    {
        info!(
            ctx,
            "Transport {transport_id}: IMAP IDLE is disabled, going to fake idle."
        );
        connection.fake_idle(ctx, &watch_folder).await?;
        return Ok(session);
    }

    let session = session
        .idle(
            ctx,
            connection.idle_interrupt_receiver.clone(),
            &watch_folder,
        )
        .await
        .context("idle")?;

    Ok(session)
}

async fn smtp_loop(ctx: Context, smtp_handlers: SmtpConnectionHandlers) {
    use futures::future::FutureExt;

    info!(ctx, "Starting SMTP loop.");
    let SmtpConnectionHandlers {
        mut connection,
        stop_token,
        idle_interrupt_receiver,
    } = smtp_handlers;

    let ctx1 = ctx.clone();
    let fut = async move {
        let ctx = ctx1;

        // Reschedule the check to catch changes lost to a restart.
        schedule_keyupdate_check(&ctx).await.log_err(&ctx).ok();

        let mut timeout = None;
        loop {
            // Velta #394: a bind must win over the attempt already inside
            // send_smtp_messages. That attempt would finish on the live
            // relay and then drop the bind.
            let velta_kicked = tokio::select! {
                biased;
                _ = ctx.scheduler.velta_smtp_kick.notified() => true,
                res = send_smtp_messages(&ctx, &mut connection) => {
                    if let Err(err) = res {
                        if let Some(wait) = err.downcast_ref::<crate::smtp::VeltaDeferred>() {
                            timeout = Some(wait.0.max(1));
                        } else {
                            warn!(ctx, "send_smtp_messages failed: {:#}.", err);
                            timeout = Some(timeout.unwrap_or(30));
                        }
                    } else {
                        timeout = None;
                        let duration_until_can_send = ctx.ratelimit.read().await.until_can_send();
                        if !duration_until_can_send.is_zero() {
                            info!(
                                ctx,
                                "smtp got rate limited, waiting for {} until can send again",
                                duration_to_str(duration_until_can_send)
                            );
                            tokio::time::sleep(duration_until_can_send).await;
                            continue;
                        }
                    }
                    false
                }
            };
            if velta_kicked {
                connection.disconnect();
                info!(ctx, "SMTP send aborted: message bound to another relay.");
                timeout = None;
                continue;
            }

            stats::maybe_update_message_stats(&ctx)
                .await
                .log_err(&ctx)
                .ok();

            // Fake Idle
            info!(ctx, "SMTP fake idle started.");
            match &connection.last_send_error {
                None => connection.connectivity.set_idle(&ctx),
                Some(err) => connection.connectivity.set_err(&ctx, err.clone()),
            }

            // If send_smtp_messages() failed, we set a timeout for the fake-idle so that
            // sending is retried (at the latest) after the timeout. If sending fails
            // again, we increase the timeout exponentially, in order not to do lots of
            // unnecessary retries.
            if let Some(t) = timeout {
                let now = tools::Time::now();
                info!(
                    ctx,
                    "SMTP has messages to retry, planning to retry {t} seconds later."
                );
                let duration = std::time::Duration::from_secs(t);
                if let Ok(Err(async_channel::RecvError)) =
                    tokio::time::timeout(duration, idle_interrupt_receiver.recv()).await
                {
                    break;
                }
                let slept = time_elapsed(&now).as_secs();
                timeout = Some(cmp::max(
                    t,
                    slept.saturating_add(rand::random_range((slept / 2)..=slept)),
                ));
            } else {
                // Queue is drained: send a due keyupdate without delaying real messages.
                let next_check = ctx.next_keyupdate_check.load(Ordering::Relaxed);
                let wait = u64::try_from(next_check.saturating_sub(time())).unwrap_or_default();
                if next_check != 0 && wait == 0 {
                    // Clear first so that an intervening transport change schedules a new check.
                    ctx.next_keyupdate_check.store(0, Ordering::Relaxed);
                    maybe_send_keyupdate_message(&ctx)
                        .await
                        .context("Failed to send keyupdate message")
                        .log_err(&ctx)
                        .ok();
                    continue;
                }

                info!(ctx, "SMTP has no messages to retry, waiting for interrupt.");
                let interrupt = idle_interrupt_receiver.recv();
                if next_check != 0 {
                    if let Ok(Err(async_channel::RecvError)) =
                        tokio::time::timeout(std::time::Duration::from_secs(wait), interrupt).await
                    {
                        break;
                    }
                } else {
                    if let Err(async_channel::RecvError) = interrupt.await {
                        break;
                    }
                }
            };

            info!(ctx, "SMTP fake idle interrupted.")
        }
    };

    stop_token
        .cancelled()
        .map(|_| {
            info!(ctx, "Shutting down SMTP loop.");
        })
        .race(fut)
        .await;
}

impl Scheduler {
    /// Start the scheduler.
    pub async fn start(ctx: &Context) -> Result<Self> {
        let (smtp, smtp_handlers) = SmtpConnectionState::new();

        let (ephemeral_interrupt_send, ephemeral_interrupt_recv) = channel::bounded(1);
        let (location_interrupt_send, location_interrupt_recv) = channel::bounded(1);

        let mut inboxes = Vec::new();

        // Velta patch (#24, #189): paused transports stay down; toggling
        // them updates running inbox loops via a debounced IO restart (#1128).
        let velta_disabled = crate::transport::velta_disabled_transports(ctx).await?;
        for (transport_id, configured_login_param) in ConfiguredLoginParam::load_all(ctx).await? {
            if velta_disabled.contains(&configured_login_param.addr.to_lowercase()) {
                continue;
            }
            let (conn_state, inbox_handlers) =
                ImapConnectionState::new(ctx, transport_id, configured_login_param.clone()).await?;
            let handle = {
                let ctx = ctx.clone();
                task::spawn(inbox_loop(ctx, inbox_handlers))
            };
            let addr = configured_login_param.addr.clone();
            let folder = configured_login_param
                .imap_folder
                .unwrap_or_else(|| "INBOX".to_string());
            let inbox = SchedBox {
                addr: addr.clone(),
                folder,
                conn_state,
                handle,
            };
            inboxes.push(inbox);
        }

        let smtp_handle = {
            let ctx = ctx.clone();
            task::spawn(smtp_loop(ctx, smtp_handlers))
        };

        let ephemeral_handle = {
            let ctx = ctx.clone();
            task::spawn(async move {
                ephemeral::ephemeral_loop(&ctx, ephemeral_interrupt_recv).await;
            })
        };

        let location_handle = {
            let ctx = ctx.clone();
            task::spawn(async move {
                location::location_loop(&ctx, location_interrupt_recv).await;
            })
        };

        let recently_seen_loop = RecentlySeenLoop::new(ctx.clone());

        let res = Self {
            inboxes,
            smtp,
            smtp_handle,
            ephemeral_handle,
            ephemeral_interrupt_send,
            location_handle,
            location_interrupt_send,
            recently_seen_loop,
        };

        info!(ctx, "scheduler is running");
        Ok(res)
    }

    fn boxes(&self) -> impl Iterator<Item = &SchedBox> {
        self.inboxes.iter()
    }

    fn maybe_network_lost(&self) {
        for b in self.boxes() {
            b.conn_state.interrupt();
        }
        self.interrupt_smtp();
    }

    fn interrupt_inbox(&self) {
        for b in &self.inboxes {
            b.conn_state.interrupt();
        }
    }

    fn interrupt_smtp(&self) {
        self.smtp.interrupt();
    }

    fn interrupt_ephemeral_task(&self) {
        self.ephemeral_interrupt_send.try_send(()).ok();
    }

    fn interrupt_location(&self) {
        self.location_interrupt_send.try_send(()).ok();
    }

    fn interrupt_recently_seen(&self, contact_id: ContactId, timestamp: i64) {
        self.recently_seen_loop.try_interrupt(contact_id, timestamp);
    }

    /// Halt the scheduler.
    ///
    /// It consumes the scheduler and never fails to stop it. In the worst case, long-running tasks
    /// are forcefully terminated if they cannot shutdown within the timeout.
    pub(crate) async fn stop(self, context: &Context) {
        // Send stop signals to tasks so they can shutdown cleanly.
        for b in self.boxes() {
            b.conn_state.stop();
        }
        self.smtp.stop();

        // Velta #21 (#176) test hook: simulate IMAP/SMTP tasks that take
        // long to wind down (dead proxy), for tests/core-stall. Unset = no-op.
        if let Some(ms) = std::env::var("VELTA_TEST_STOP_IO_DELAY_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
        {
            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
        }

        // Actually shutdown tasks.
        let timeout_duration = std::time::Duration::from_secs(30);

        let tracker = TaskTracker::new();
        for mut b in self.inboxes {
            let context = context.clone();
            tracker.spawn(async move {
                if tokio::time::timeout(timeout_duration, &mut b.handle)
                    .await
                    .is_err()
                {
                    warn!(context, "IMAP shutdown timed out; aborting task.");
                    b.handle.abort();
                    b.handle.await.ok();
                }
            });
        }
        {
            let context = context.clone();
            tracker.spawn(async move {
                let mut handle = self.smtp_handle;
                if tokio::time::timeout(timeout_duration, &mut handle)
                    .await
                    .is_err()
                {
                    warn!(context, "SMTP shutdown timed out; aborting task.");
                    handle.abort();
                    handle.await.ok();
                }
            });
        }
        tracker.close();
        tracker.wait().await;

        // Abort tasks, then await them to ensure the `Future` is dropped.
        // Just aborting the task may keep resources such as `Context` clone
        // moved into it indefinitely, resulting in database not being
        // closed etc.
        self.ephemeral_handle.abort();
        self.ephemeral_handle.await.ok();
        self.location_handle.abort();
        self.location_handle.await.ok();
        self.recently_seen_loop.abort().await;
    }
}

/// Connection state logic shared between imap and smtp connections.
#[derive(Debug)]
struct ConnectionState {
    /// Cancellation token to interrupt the whole connection.
    stop_token: CancellationToken,
    /// Channel to interrupt idle.
    idle_interrupt_sender: Sender<()>,
    /// Mutex to pass connectivity info between IMAP/SMTP threads and the API
    connectivity: ConnectivityStore,
    /// Velta patch (#79): transport the SMTP loop is bound to (0 = none).
    sending_transport: std::sync::Arc<std::sync::atomic::AtomicU32>,
}

impl ConnectionState {
    /// Shutdown this connection completely.
    fn stop(&self) {
        // Trigger shutdown of the run loop.
        self.stop_token.cancel();
    }

    fn interrupt(&self) {
        // Use try_send to avoid blocking on interrupts.
        self.idle_interrupt_sender.try_send(()).ok();
    }
}

#[derive(Debug)]
pub(crate) struct SmtpConnectionState {
    state: ConnectionState,
}

impl SmtpConnectionState {
    fn new() -> (Self, SmtpConnectionHandlers) {
        let stop_token = CancellationToken::new();
        let (idle_interrupt_sender, idle_interrupt_receiver) = channel::bounded(1);

        let handlers = SmtpConnectionHandlers {
            connection: Smtp::new(),
            stop_token: stop_token.clone(),
            idle_interrupt_receiver,
        };

        // Velta patch (#79): shared handle to the SMTP loop's bound
        // transport, so the connectivity HTML can report actual failover.
        let sending_transport = handlers.connection.sending_transport.clone();

        let state = ConnectionState {
            stop_token,
            idle_interrupt_sender,
            connectivity: handlers.connection.connectivity.clone(),
            sending_transport,
        };

        let conn = SmtpConnectionState { state };

        (conn, handlers)
    }

    /// Transport the SMTP loop is currently bound to (0 = none). Velta #79.
    pub(crate) fn sending_transport(&self) -> u32 {
        self.state
            .sending_transport
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Interrupt any form of idle.
    fn interrupt(&self) {
        self.state.interrupt();
    }

    /// Shutdown this connection completely.
    fn stop(&self) {
        self.state.stop();
    }
}

struct SmtpConnectionHandlers {
    connection: Smtp,
    stop_token: CancellationToken,
    idle_interrupt_receiver: Receiver<()>,
}

#[derive(Debug)]
pub(crate) struct ImapConnectionState {
    state: ConnectionState,
}

impl ImapConnectionState {
    /// Construct a new connection.
    async fn new(
        context: &Context,
        transport_id: u32,
        login_param: ConfiguredLoginParam,
    ) -> Result<(Self, ImapConnectionHandlers)> {
        let stop_token = CancellationToken::new();
        let (idle_interrupt_sender, idle_interrupt_receiver) = channel::bounded(1);

        let handlers = ImapConnectionHandlers {
            connection: Imap::new(context, transport_id, login_param, idle_interrupt_receiver)
                .await?,
            stop_token: stop_token.clone(),
        };

        let state = ConnectionState {
            stop_token,
            idle_interrupt_sender,
            connectivity: handlers.connection.connectivity.clone(),
            sending_transport: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
        };

        let conn = ImapConnectionState { state };

        Ok((conn, handlers))
    }

    /// Interrupt any form of idle.
    fn interrupt(&self) {
        self.state.interrupt();
    }

    /// Shutdown this connection completely.
    fn stop(&self) {
        self.state.stop();
    }
}

#[derive(Debug)]
struct ImapConnectionHandlers {
    connection: Imap,
    stop_token: CancellationToken,
}

// Velta #1128: debounced apply of paused-transport toggles on running IO.
#[cfg(test)]
mod velta_io_apply_tests {
    use crate::context::Context;

    use super::{InnerSchedulerState, Ordering};

    async fn inbox_present(context: &Context, addr: &str) -> bool {
        let inner = context.scheduler.inner.read().await;
        match &*inner {
            InnerSchedulerState::Started(sched) => {
                sched.boxes().any(|b| b.addr.eq_ignore_ascii_case(addr))
            }
            _ => false,
        }
    }

    async fn wait_for_inbox(context: &Context, addr: &str, present: bool) -> bool {
        for _ in 0..200 {
            if inbox_present(context, addr).await == present {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        false
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_transport_toggle_applies_to_running_io() -> anyhow::Result<()> {
        use crate::test_utils::TestContext;
        use crate::transport;

        let t = TestContext::new_alice().await;
        let addr = transport::ConfiguredLoginParam::load_all(&t)
            .await?
            .into_iter()
            .next()
            .map(|(_, lp)| lp.addr)
            .expect("alice has a transport");

        t.start_io().await;
        assert!(t.scheduler.is_running().await);
        assert!(wait_for_inbox(&t, &addr, true).await);

        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        assert!(
            wait_for_inbox(&t, &addr, false).await,
            "paused transport removed from inbox loops"
        );
        assert!(t.scheduler.is_running().await);

        let apply_gen_before = t.scheduler.velta_transport_apply_gen.load(Ordering::SeqCst);
        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        assert_eq!(
            t.scheduler.velta_transport_apply_gen.load(Ordering::SeqCst),
            apply_gen_before,
            "unchanged toggle must not schedule an IO apply"
        );

        transport::velta_set_transport_enabled(&t, &addr, true).await?;
        assert!(
            wait_for_inbox(&t, &addr, true).await,
            "resumed transport back in inbox loops"
        );

        t.stop_io().await;
        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
        assert!(
            !t.scheduler.is_running().await,
            "stopped IO stays stopped after toggle"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_stop_during_debounce_keeps_io_stopped() -> anyhow::Result<()> {
        use crate::test_utils::TestContext;
        use crate::transport;

        let t = TestContext::new_alice().await;
        let addr = transport::ConfiguredLoginParam::load_all(&t)
            .await?
            .into_iter()
            .next()
            .map(|(_, lp)| lp.addr)
            .expect("alice has a transport");

        t.start_io().await;
        assert!(wait_for_inbox(&t, &addr, true).await);

        transport::velta_set_transport_enabled(&t, &addr, false).await?;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        t.stop_io().await;
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        assert!(
            !t.scheduler.is_running().await,
            "stop during debounce window must not be undone by pending restart"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn test_velta_restart_atomic_vs_queued_stop() -> anyhow::Result<()> {
        use crate::test_utils::TestContext;

        let t = TestContext::new_alice().await;
        t.start_io().await;
        assert!(t.scheduler.is_running().await);

        // Queue restart first, then a competing stop, behind a held write guard.
        // Fair RwLock order then puts the stop between restart's stop and start
        // unless restart holds one write guard across the whole restart.
        let guard = t.scheduler.inner.write().await;
        let ctx_a: Context = (*t).clone();
        let r = tokio::spawn(async move {
            ctx_a.scheduler.restart(&ctx_a).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let ctx_b: Context = (*t).clone();
        let s = tokio::spawn(async move {
            ctx_b.scheduler.stop(&ctx_b).await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        drop(guard);
        r.await?;
        s.await?;

        assert!(
            !t.scheduler.is_running().await,
            "stop queued behind restart must win and leave IO stopped"
        );
        t.assert_warns_or_errors(&[
            "No IMAP connection candidates provided",
            "IMAP got rate limited",
        ])
        .await;
        Ok(())
    }
}

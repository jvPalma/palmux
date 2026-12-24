//! Owns one PTY, its child, and the ordered handoff from replay to live events.

use std::{
    collections::{BTreeMap, VecDeque},
    future::pending,
    io::{self, Write},
    os::{fd::OwnedFd, unix::process::ExitStatusExt},
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use rustix::{
    fs::{self, Mode, OFlags},
    io::Errno,
    process::{self, Pid, Signal, WaitId, WaitIdOptions, WaitOptions},
    pty::{self, OpenptFlags},
    termios::{self, Winsize},
};
use thiserror::Error;
use tokio::{
    io::{Interest, unix::AsyncFd},
    process::{Child, Command},
    sync::{OwnedSemaphorePermit, Semaphore, TryAcquireError, mpsc, oneshot, watch},
    time::{Instant, sleep, sleep_until},
};

use crate::scan::Scanner;

const INPUT_BYTES: usize = 8 * 1024 * 1024;
// Charged per queued frame on top of its bytes, so tiny frames cannot grow the queue without bound.
const ENTRY_BYTES: usize = 64;
// Room of their own for replies about the terminal, so what is typed cannot crowd them out. They
// join into one buffer, so only their bytes count, and so few of them fit that the entries they take
// on the way there need no charge.
const REPLY_BYTES: usize = 4 * 1024;
const READ_BYTES: usize = 4096;
const EXIT_DRAIN_READS: usize = 256;
const SEED_CHUNK: usize = 64 * 1024;
const PTY_RETRY_DELAY: Duration = Duration::from_millis(25);
const CHILD_RETRY_DELAY: Duration = Duration::from_millis(100);
const CLOSE_GRACE: Duration = Duration::from_secs(3);
const RESTORE_DELAY: Duration = Duration::from_millis(400);

/// The shell and terminal state to start. Replay bytes are already prepared by the caller.
#[derive(Debug)]
pub struct SpawnOptions {
    pub shell: PathBuf,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub cols: u16,
    pub rows: u16,
    pub restore_ring: Vec<u8>,
    pub ring_capacity: usize,
    /// Typed once, with a carriage return, shortly after the child starts.
    pub restore_command: Option<String>,
}

/// The child identity plus the control handle the inventory must keep until forget.
#[derive(Debug)]
pub struct StartedSession {
    pub pid: u32,
    pub cwd_fallback: bool,
    pub control: SessionControl,
}

#[derive(Debug, Error)]
pub enum SpawnError {
    #[error("terminal dimensions must be positive")]
    InvalidGeometry,
    #[error("could not prepare PTY: {0}")]
    Pty(#[source] io::Error),
    #[error("restore command does not fit in the input queue")]
    RestoreCommandTooLong,
    #[error("could not start shell: {0}")]
    Shell(#[source] io::Error),
}

#[derive(Debug, Error)]
pub enum ControlError {
    #[error("session control is closed")]
    Closed,
    #[error("source not live")]
    NotLive,
    #[error("terminal dimensions must be positive")]
    InvalidGeometry,
    #[error("input dropped: the session is not reading")]
    InputDropped {
        /// True for the first frame dropped since the queue was last empty.
        first: bool,
    },
    #[error("could not resize PTY: {0}")]
    Resize(#[source] io::Error),
}

/// A reaped shell's status, independent of PTY descriptor lifetime.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SessionExit {
    pub code: Option<i32>,
    pub signal: Option<String>,
}

/// Immutable state at one actor turn. Replay chunks share their backing bytes with the ring.
#[derive(Debug)]
pub struct SessionSnapshot {
    pub cols: u16,
    pub rows: u16,
    pub ring: VecDeque<Arc<[u8]>>,
    pub ring_bytes: usize,
    pub trimmed: bool,
    pub modes: Vec<(u16, bool)>,
    pub title: String,
    pub closing: bool,
    pub exit: Option<SessionExit>,
}

/// Events in the order the subscriber must forward them.
#[derive(Debug)]
pub enum SessionEvent {
    Output(Arc<[u8]>),
    Title(String),
    Exit(SessionExit),
    Barrier(u64),
}

/// The connection's synchronous enqueue function and its one-shot rejection callback.
/// Neither callback may block. Replacement or normal retirement does not call `on_rejection`.
/// While `paused` is true the session starts no PTY read; everything else goes on.
pub struct SessionSink {
    enqueue: Box<dyn FnMut(SessionEvent) -> bool + Send>,
    on_rejection: Box<dyn FnOnce() + Send>,
    paused: watch::Receiver<bool>,
}

impl SessionSink {
    /// Return false from `enqueue` if the event could not enter the connection's ordered queue.
    pub fn new(
        enqueue: impl FnMut(SessionEvent) -> bool + Send + 'static,
        on_rejection: impl FnOnce() + Send + 'static,
        paused: watch::Receiver<bool>,
    ) -> Self {
        Self {
            enqueue: Box::new(enqueue),
            on_rejection: Box::new(on_rejection),
            paused,
        }
    }
}

/// Cloneable handle to the mailbox. Dropping every handle closes a live shell.
/// The mailbox is unbounded: input is charged to a byte budget, and every other command has
/// a caller that waits for its reply.
#[derive(Clone, Debug)]
pub struct SessionControl {
    tx: mpsc::UnboundedSender<Control>,
    input_space: Arc<InputSpace>,
}

impl SessionControl {
    /// Queues bytes without ever waiting, for the budget or for the kernel write. A frame that
    /// does not fit in what is left of the 8 MiB budget is dropped whole. A reply about the terminal
    /// has a small budget of its own, and does not wait for the restore command. Closing the PTY
    /// discards any unwritten tail.
    pub fn input(&self, bytes: Vec<u8>) -> Result<(), ControlError> {
        if bytes.is_empty() {
            return Ok(());
        }
        let input = self
            .input_space
            .charge(bytes)
            .map_err(|error| match error {
                TryAcquireError::Closed => ControlError::Closed,
                TryAcquireError::NoPermits => ControlError::InputDropped {
                    first: !self.input_space.dropping.swap(true, Ordering::Relaxed),
                },
            })?;
        self.send(Control::Input(input))
    }

    /// Applies a new size and reports whether the kernel accepted it.
    pub async fn resize(&self, cols: u16, rows: u16) -> Result<(), ControlError> {
        if cols == 0 || rows == 0 {
            return Err(ControlError::InvalidGeometry);
        }
        let (reply, result) = oneshot::channel();
        self.send(Control::Resize(geometry(cols, rows), reply))?;
        result.await.map_err(|_| ControlError::Closed)?
    }

    /// Starts closing, or acknowledges an already closing or exited session.
    pub async fn close(&self) -> Result<(), ControlError> {
        let (reply, result) = oneshot::channel();
        // The session may serve a due restore command or a writable PTY before this request.
        // Closing the budget here stops both at once.
        self.input_space.close();
        self.send(Control::Close(reply))?;
        result.await.map_err(|_| ControlError::Closed)
    }

    /// Captures state and replaces the previous subscriber at the same actor turn.
    /// `None` detaches the old subscriber. An exited session has no live events left.
    pub async fn snapshot(
        &self,
        sink: Option<SessionSink>,
    ) -> Result<SessionSnapshot, ControlError> {
        let (reply, result) = oneshot::channel();
        self.send(Control::Snapshot(sink, reply))?;
        result.await.map_err(|_| ControlError::Closed)
    }

    /// Runs a nonblocking inventory decision when live and not closing. If it returns true,
    /// queues `Barrier(token)` on the same sink as output, before any subsequent session event.
    /// The result is the decision, not a delivery receipt: if enqueue fails, the connection is
    /// notified separately and its next snapshot sees the committed inventory.
    pub async fn barrier(
        &self,
        token: u64,
        commit: impl FnOnce() -> bool + Send + 'static,
    ) -> Result<bool, ControlError> {
        let (reply, result) = oneshot::channel();
        self.send(Control::Barrier {
            token,
            commit: Box::new(commit),
            reply,
        })?;
        result.await.map_err(|_| ControlError::Closed)?
    }

    fn send(&self, command: Control) -> Result<(), ControlError> {
        self.tx.send(command).map_err(|_| ControlError::Closed)
    }
}

/// Starts a login shell synchronously. Call inside a Tokio runtime with I/O and time enabled.
/// For a fresh spawn, the initial sink can queue output before the caller awaits anything.
/// The caller must put its `spawned` response ahead of those queued events.
pub fn start(
    options: SpawnOptions,
    sink: Option<SessionSink>,
) -> Result<StartedSession, SpawnError> {
    if options.cols == 0 || options.rows == 0 {
        return Err(SpawnError::InvalidGeometry);
    }
    let input_space = Arc::new(InputSpace::new());
    // The session types it itself, so no lost connection can drop it or send it twice.
    let restore = options
        .restore_command
        .map(|command| input_space.charge(format!("{command}\r").into_bytes()))
        .transpose()
        .map_err(|_| SpawnError::RestoreCommandTooLong)?;
    let size = geometry(options.cols, options.rows);
    let (master, slave) = open_pty(size).map_err(SpawnError::Pty)?;
    let cwd_fallback = !options.cwd.is_dir();
    let cwd = if cwd_fallback {
        options
            .env
            .get("HOME")
            .map(Path::new)
            .filter(|p| p.is_dir())
            .unwrap_or(Path::new("/"))
    } else {
        &options.cwd
    };
    let (child, pid) = spawn_shell(&master, slave, &options.shell, cwd, &options.env)
        .map_err(SpawnError::Shell)?;
    let (tx, rx) = mpsc::unbounded_channel();
    let control = SessionControl {
        tx,
        input_space: Arc::clone(&input_space),
    };
    let state = State {
        ring: Ring::new(options.ring_capacity, &options.restore_ring),
        scanner: Scanner::new(),
        last_title: String::new(),
        size,
        sink,
        closing: false,
        exit: None,
    };
    let child = OwnedChild::new(child, pid);
    let restore = restore.map(|line| (Instant::now() + RESTORE_DELAY, VecDeque::from([line])));
    tokio::spawn(run(master, child, rx, input_space, state, restore));
    Ok(StartedSession {
        pid: pid.as_raw_pid() as u32,
        cwd_fallback,
        control,
    })
}

fn geometry(cols: u16, rows: u16) -> Winsize {
    Winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

fn open_pty(size: Winsize) -> io::Result<(AsyncFd<OwnedFd>, OwnedFd)> {
    let master = pty::openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC)?;
    pty::grantpt(&master)?;
    pty::unlockpt(&master)?;
    let name = pty::ptsname(&master, Vec::new())?;
    let slave = fs::open(
        name.as_c_str(),
        OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    termios::tcsetwinsize(&slave, size)?;
    fs::fcntl_setfl(&master, fs::fcntl_getfl(&master)? | OFlags::NONBLOCK)?;
    Ok((register_master(master)?, slave))
}

#[expect(
    unsafe_code,
    reason = "Tokio needs a stable descriptor for readiness registration"
)]
fn register_master(master: OwnedFd) -> io::Result<AsyncFd<OwnedFd>> {
    // SAFETY: AsyncFd owns the descriptor for its entire lifetime; nothing closes or replaces it.
    unsafe { AsyncFd::register(master) }.map_err(|error| error.into_parts().1)
}

#[expect(
    unsafe_code,
    reason = "the child must acquire its controlling terminal before exec"
)]
fn set_controlling_terminal(command: &mut Command, slave: OwnedFd) {
    // SAFETY: After fork this closure only calls setsid and TIOCSCTTY on an already-open fd.
    unsafe {
        command.pre_exec(move || {
            process::setsid()?;
            process::ioctl_tiocsctty(&slave)?;
            Ok(())
        });
    }
}

fn spawn_shell(
    master: &AsyncFd<OwnedFd>,
    slave: OwnedFd,
    shell: &Path,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> io::Result<(Child, Pid)> {
    let mut command = Command::new(shell);
    command
        .arg("-l")
        .current_dir(cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave.try_clone()?));
    // The actor closes the child explicitly. Tokio's kill-on-drop could signal a
    // recycled PID if try_wait reported ECHILD without caching an exit status.
    set_controlling_terminal(&mut command, slave);
    // Prepare the fallback reaper before spawning. Tokio can still fail after exec if it
    // cannot register a pidfd; the private PTY lets us identify that unclaimed child.
    let _sigchld = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::child())?;
    let child = command
        .spawn()
        .inspect_err(|_| reap_failed_spawn(master.get_ref()))?;
    let pid = child
        .id()
        .and_then(|id| i32::try_from(id).ok())
        .and_then(Pid::from_raw)
        .ok_or_else(|| io::Error::other("child has no process id"))?;
    Ok((child, pid))
}

// Check only this PID and leave its status for its owner to collect. A waitable
// child pins the PID until reaped; there is no competing waiter for these children.
fn probe_child(pid: Pid) -> rustix::io::Result<Option<process::WaitIdStatus>> {
    #[cfg(test)]
    if let Some(error) = tests::WAITID_ERROR.get() {
        return Err(error);
    }
    process::waitid(
        WaitId::Pid(pid),
        WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT,
    )
}

fn log_process_error(operation: &str, error: &io::Error) {
    let _ = writeln!(
        io::stderr(),
        "palmux-pty-host: {operation}: {:?} (errno {:?})",
        error.kind(),
        error.raw_os_error()
    );
}

fn reap_failed_spawn(master: &OwnedFd) {
    // Tokio returns no Child on a post-exec spawn error. If the shell has already
    // lost its controlling tty, we cannot identify it safely from the private PTY.
    let Ok(pid) = termios::tcgetsid(master) else {
        return;
    };
    // No Child owns the exit status here. This task is the exclusive waiter:
    // waitpid either verifies a live child, reaps it, or leaves it unsignalled.
    tokio::spawn(async move {
        let mut kill_pending = true;
        let mut reported = false;
        loop {
            match process::waitpid(Some(pid), WaitOptions::NOHANG) {
                Ok(Some(_)) | Err(Errno::CHILD) => break,
                Ok(None) if kill_pending => {
                    kill_pending = false;
                    // tcgetsid names the leader of its own process group.
                    if let Err(error) = process::kill_process_group(pid, Signal::KILL) {
                        log_process_error("signal failed-spawn group", &error.into());
                    }
                }
                Ok(None) => {}
                Err(error) if !reported => {
                    log_process_error("reap failed-spawn child", &error.into());
                    reported = true;
                }
                Err(_) => {}
            }
            sleep(CHILD_RETRY_DELAY).await;
        }
    });
}

enum SignalTarget {
    Live,
    Waitable,
    Gone,
    Unknown,
}

struct OwnedChild {
    child: Child,
    pid: Pid,
    lost: bool,
    retry_at: Option<Instant>,
    probe_error_logged: bool,
    signal_probe_error_logged: bool,
}

impl OwnedChild {
    fn new(child: Child, pid: Pid) -> Self {
        Self {
            child,
            pid,
            lost: false,
            retry_at: None,
            probe_error_logged: false,
            signal_probe_error_logged: false,
        }
    }

    async fn wait_ready(&mut self) -> io::Result<ExitStatus> {
        #[cfg(test)]
        if tests::FAIL_WAIT.get() {
            return Err(io::Error::other("injected child wait error"));
        }
        self.child.wait().await
    }

    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        #[cfg(test)]
        if tests::FAIL_TRY_WAIT.replace(false) {
            return Err(Errno::INTR.into());
        }
        let result = self.child.try_wait();
        // Unlike a readiness error, ECHILD from the direct wait means there
        // is no longer an owned waitable child or a status we can recover.
        if matches!(&result, Err(error) if Errno::from_io_error(error) == Some(Errno::CHILD)) {
            self.lost = true;
        }
        result
    }

    async fn wait(&mut self) -> Option<ExitStatus> {
        if self.lost {
            return None;
        }
        let mut at = match self.retry_at {
            Some(at) => at,
            None => {
                match self.wait_ready().await {
                    Ok(status) => return Some(status),
                    Err(error) => log_process_error("wait for session child", &error),
                }
                Instant::now() + CHILD_RETRY_DELAY
            }
        };
        // Tokio's pidfd readiness can fail independently of the child. Bypass
        // readiness after an error and keep the deadline across select! turns.
        loop {
            self.retry_at = Some(at);
            sleep_until(at).await;
            match self.try_wait() {
                Ok(Some(status)) => return Some(status),
                Ok(None) => self.probe_error_logged = false,
                Err(error) if self.lost => {
                    log_process_error("lost session child", &error);
                    return None;
                }
                Err(error) if !self.probe_error_logged => {
                    log_process_error("poll session child", &error);
                    self.probe_error_logged = true;
                }
                Err(_) => {}
            }
            at = Instant::now() + CHILD_RETRY_DELAY;
        }
    }

    fn signal_target(&mut self) -> SignalTarget {
        if self.lost || self.child.id().is_none() {
            return SignalTarget::Gone;
        }
        match probe_child(self.pid) {
            Ok(None) => SignalTarget::Live,
            // A waitable child still pins the group ID. Only a group signal is useful.
            Ok(Some(_)) => SignalTarget::Waitable,
            Err(Errno::CHILD) => {
                self.lost = true;
                log_process_error("lost session child", &Errno::CHILD.into());
                SignalTarget::Gone
            }
            Err(_) => match self.try_wait() {
                Ok(None) => SignalTarget::Live,
                // Tokio cached the real exit status. The PID may now be recycled.
                Ok(Some(_)) => SignalTarget::Gone,
                Err(error) if self.lost => {
                    log_process_error("lost session child", &error);
                    SignalTarget::Gone
                }
                Err(error) => {
                    if !self.signal_probe_error_logged {
                        log_process_error("check session child before signal", &error);
                        self.signal_probe_error_logged = true;
                    }
                    SignalTarget::Unknown
                }
            },
        }
    }

    // Return true only if ownership is uncertain and escalation should try again.
    fn signal_group(&mut self, signal: Signal) -> bool {
        let live = match self.signal_target() {
            SignalTarget::Live => true,
            SignalTarget::Waitable => false,
            SignalTarget::Gone => return false,
            SignalTarget::Unknown => return true,
        };
        let result = match process::kill_process_group(self.pid, signal) {
            // Preserve escalation's direct-child fallback only for a verified live child.
            Err(_) if signal == Signal::KILL && live => process::kill_process(self.pid, signal),
            result => result,
        };
        if let Err(error) = result {
            log_process_error("signal session child", &error.into());
        }
        false
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        // Preserve kill-on-drop for a cancelled actor, but only with a verified live child.
        if matches!(self.signal_target(), SignalTarget::Live)
            && let Err(error) = self.child.start_kill()
        {
            log_process_error("kill cancelled session child", &error);
        }
    }
}

struct Ring {
    chunks: VecDeque<Arc<[u8]>>,
    bytes: usize,
    capacity: usize,
    trimmed: bool,
}

impl Ring {
    fn new(capacity: usize, seed: &[u8]) -> Self {
        let start = seed.len().saturating_sub(capacity);
        let mut ring = Self {
            chunks: VecDeque::new(),
            bytes: 0,
            capacity,
            trimmed: start > 0,
        };
        // The ring drops whole chunks, so one block would be evicted by the next byte.
        for chunk in seed[start..].chunks(SEED_CHUNK) {
            ring.push(Arc::from(chunk));
        }
        ring
    }

    fn push(&mut self, mut chunk: Arc<[u8]>) {
        if chunk.is_empty() {
            return;
        }
        if chunk.len() > self.capacity {
            self.trimmed = true;
            if self.capacity == 0 {
                return;
            }
            chunk = Arc::from(&chunk[chunk.len() - self.capacity..]);
        }
        while self.bytes > self.capacity - chunk.len()
            && let Some(oldest) = self.chunks.pop_front()
        {
            self.bytes -= oldest.len();
            self.trimmed = true;
        }
        self.bytes += chunk.len();
        self.chunks.push_back(chunk);
    }
}

#[derive(Debug)]
struct InputSpace {
    bytes: Arc<Semaphore>,
    replies: Arc<Semaphore>,
    // Set by the first dropped frame and cleared once the queue drains: one report per episode.
    dropping: AtomicBool,
    #[cfg(test)]
    read_eio: tokio::sync::Notify,
}

impl InputSpace {
    fn new() -> Self {
        Self {
            bytes: Arc::new(Semaphore::new(INPUT_BYTES)),
            replies: Arc::new(Semaphore::new(REPLY_BYTES)),
            dropping: AtomicBool::new(false),
            #[cfg(test)]
            read_eio: tokio::sync::Notify::new(),
        }
    }

    /// Takes the room `bytes` needs for as long as the returned input exists.
    fn charge(&self, bytes: Vec<u8>) -> Result<Input, TryAcquireError> {
        let is_reply = is_device_reply(&bytes);
        let (space, cost) = if is_reply {
            (&self.replies, bytes.len())
        } else {
            (&self.bytes, bytes.len().saturating_add(ENTRY_BYTES))
        };
        let cost = u32::try_from(cost).unwrap_or(u32::MAX);
        let charge = Arc::clone(space).try_acquire_many_owned(cost)?;
        Ok(Input {
            bytes: bytes.into(),
            is_reply,
            charge,
        })
    }

    fn close(&self) {
        self.bytes.close();
        self.replies.close();
    }

    fn is_closed(&self) -> bool {
        self.bytes.is_closed()
    }
}

struct Input {
    // What is still to be written.
    bytes: VecDeque<u8>,
    is_reply: bool,
    charge: OwnedSemaphorePermit,
}

/// Queues `next` behind everything else, a reply in the same buffer as the one before it.
fn enqueue(queue: &mut VecDeque<Input>, next: Input) {
    match queue.back_mut() {
        Some(last) if last.is_reply && next.is_reply => {
            last.bytes.extend(next.bytes);
            last.charge.merge(next.charge);
        }
        _ => queue.push_back(next),
    }
}

/// What the terminal says it is (`CSI ? 62 ; 4 c`). No key sends this, and the server passes on no
/// browser's, so a frame that is one answers a program that asked.
fn is_device_reply(bytes: &[u8]) -> bool {
    bytes
        .strip_prefix(b"\x1b[?")
        .and_then(|rest| rest.strip_suffix(b"c"))
        .is_some_and(|attributes| {
            attributes
                .iter()
                .all(|byte| byte.is_ascii_digit() || *byte == b';')
        })
}

enum Control {
    Input(Input),
    Resize(Winsize, oneshot::Sender<Result<(), ControlError>>),
    Close(oneshot::Sender<()>),
    Snapshot(Option<SessionSink>, oneshot::Sender<SessionSnapshot>),
    Barrier {
        token: u64,
        commit: Box<dyn FnOnce() -> bool + Send>,
        reply: oneshot::Sender<Result<bool, ControlError>>,
    },
}

struct State {
    ring: Ring,
    scanner: Scanner,
    last_title: String,
    size: Winsize,
    sink: Option<SessionSink>,
    closing: bool,
    exit: Option<SessionExit>,
}

impl State {
    fn paused(&mut self) -> Option<&mut watch::Receiver<bool>> {
        self.sink.as_mut().map(|sink| &mut sink.paused)
    }

    fn emit(&mut self, event: SessionEvent) {
        if let Some(sink) = &mut self.sink
            && !(sink.enqueue)(event)
            && let Some(sink) = self.sink.take()
        {
            (sink.on_rejection)();
        }
    }

    fn output(&mut self, bytes: &[u8]) {
        self.scanner.feed(bytes);
        let chunk = Arc::<[u8]>::from(bytes);
        self.ring.push(Arc::clone(&chunk));
        self.emit(SessionEvent::Output(chunk));
        if self.scanner.title() != self.last_title {
            self.scanner.title().clone_into(&mut self.last_title);
            self.emit(SessionEvent::Title(self.last_title.clone()));
        }
    }

    fn subscribe(&mut self, sink: Option<SessionSink>, reply: oneshot::Sender<SessionSnapshot>) {
        if reply.is_closed() {
            return;
        }
        let snapshot = SessionSnapshot {
            cols: self.size.ws_col,
            rows: self.size.ws_row,
            ring: self.ring.chunks.clone(),
            ring_bytes: self.ring.bytes,
            trimmed: self.ring.trimmed,
            modes: self.scanner.modes().collect(),
            title: self.last_title.clone(),
            closing: self.closing,
            exit: self.exit.clone(),
        };
        if reply.send(snapshot).is_ok() && self.exit.is_none() {
            self.sink = sink;
        }
    }

    fn refresh_geometry(&mut self, master: &AsyncFd<OwnedFd>) {
        if let Ok(actual) = termios::tcgetwinsize(master.get_ref()) {
            self.size = actual;
        }
    }

    fn close(
        &mut self,
        child: &mut OwnedChild,
        input: &InputSpace,
        pending_input: &mut VecDeque<Input>,
    ) -> Option<Instant> {
        if self.closing {
            return None;
        }
        self.closing = true;
        input.close();
        pending_input.clear();
        child.signal_group(Signal::HUP);
        Some(Instant::now() + CLOSE_GRACE)
    }
}

async fn master_io(
    master: &AsyncFd<OwnedFd>,
    interest: Interest,
    retry_at: &mut Option<Instant>,
    mut op: impl FnMut(&OwnedFd) -> rustix::io::Result<usize>,
) -> io::Result<usize> {
    if let Some(at) = *retry_at {
        sleep_until(at).await;
        *retry_at = None;
    }
    loop {
        let mut guard = master.ready(interest).await?;
        tokio::task::consume_budget().await;
        match op(master.get_ref()) {
            Err(Errno::AGAIN)
                if !guard.ready().is_read_closed() && !guard.ready().is_write_closed() =>
            {
                guard.clear_ready();
            }
            result => return result.map_err(Into::into),
        }
    }
}

async fn read_master(
    master: &AsyncFd<OwnedFd>,
    mut paused: Option<&mut watch::Receiver<bool>>,
    retry_at: &mut Option<Instant>,
    mut read: impl FnMut(&OwnedFd) -> rustix::io::Result<usize>,
) -> io::Result<usize> {
    if let Some(paused) = &mut paused {
        let _ = paused.wait_for(|paused| !paused).await;
    }
    master_io(master, Interest::READABLE, retry_at, |fd| {
        // Checked at the read itself: another session can fill the queue while this one waits
        // for its PTY. An interrupted read sends the session back to wait for the queue.
        if paused.as_ref().is_some_and(|paused| *paused.borrow()) {
            return Err(Errno::INTR);
        }
        read(fd)
    })
    .await
}

async fn write_master(
    master: &AsyncFd<OwnedFd>,
    front: Option<&Input>,
    space: &InputSpace,
    retry_at: &mut Option<Instant>,
) -> io::Result<usize> {
    let Some(front) = front else {
        return pending().await;
    };
    master_io(master, Interest::WRITABLE, retry_at, |fd| {
        // Checked at the write itself: a close can be requested while this waits for the PTY.
        if space.is_closed() {
            return Err(Errno::CANCELED);
        }
        rustix::io::write(fd, front.bytes.as_slices().0)
    })
    .await
}

fn master_retry(master: &mut AsyncFd<OwnedFd>, error: io::Error) -> Option<Instant> {
    match Errno::from_io_error(&error) {
        // Linux reports EIO while the slave has no open descriptors. Keep the master
        // and queued input: the child can still reopen the slave.
        Some(Errno::IO) => {}
        // Tokio never clears the closed bits set by EPOLLHUP. If I/O would block
        // after reopening, refresh the registration so idle I/O can await an edge.
        Some(Errno::AGAIN) => {
            // Keep the current registration if a refresh fails. The timer still
            // makes progress without spinning on its cached hangup.
            if let Ok(refreshed) = master.get_ref().try_clone().and_then(register_master) {
                *master = refreshed;
            }
        }
        _ => return None,
    }
    Some(Instant::now() + PTY_RETRY_DELAY)
}

async fn wait_until(deadline: Option<Instant>) {
    if let Some(deadline) = deadline {
        sleep_until(deadline).await;
    } else {
        pending().await
    }
}

async fn run(
    mut master: AsyncFd<OwnedFd>,
    mut child: OwnedChild,
    mut rx: mpsc::UnboundedReceiver<Control>,
    input_space: Arc<InputSpace>,
    mut state: State,
    // The restore command, when it is due, and what was typed since the start.
    mut restore: Option<(Instant, VecDeque<Input>)>,
) {
    let mut buf = [0; READ_BYTES];
    let mut input: VecDeque<Input> = VecDeque::new();
    let mut readable = true;
    let mut read_retry_at = None;
    let mut write_retry_at = None;
    let mut controls_open = true;
    let mut kill_at = None;
    let status = loop {
        tokio::select! {
            status = child.wait() => break status,
            result = read_master(&master, state.paused(), &mut read_retry_at, |fd| {
                let result = rustix::io::read(fd, &mut buf);
                #[cfg(test)]
                if matches!(result, Err(Errno::IO)) {
                    input_space.read_eio.notify_one();
                }
                result
            }), if readable => match result {
                Ok(n) if n > 0 => state.output(&buf[..n]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
                result => {
                    read_retry_at = result.err().and_then(|error| master_retry(&mut master, error));
                    if read_retry_at.is_none() {
                        readable = false;
                        input_space.close();
                        input.clear();
                    }
                }
            },
            result = write_master(&master, input.front(), &input_space, &mut write_retry_at) => match result {
                Ok(n) if n > 0 => if let Some(front) = input.front_mut() {
                    front.bytes.drain(..n);
                    if front.is_reply {
                        // More replies may join it before it is written to its end.
                        drop(front.charge.split(n));
                    }
                    if front.bytes.is_empty() {
                        input.pop_front();
                        if input.is_empty() && restore.is_none() {
                            input_space.dropping.store(false, Ordering::Relaxed);
                        }
                    }
                },
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
                result => {
                    write_retry_at = result.err().and_then(|error| master_retry(&mut master, error));
                    if write_retry_at.is_none() {
                        input_space.close();
                        input.clear();
                    }
                }
            },
            command = rx.recv(), if controls_open => match command {
                Some(Control::Input(bytes)) => {
                    if !input_space.is_closed() {
                        match &mut restore {
                            // What is typed meanwhile waits for the restore command: in front of it, it
                            // would become part of that line, or run in the login shell and not in what
                            // the command starts. A program that asked what the terminal is waits for
                            // the answer, and would read the command as one.
                            Some((_, held)) if !bytes.is_reply => held.push_back(bytes),
                            _ => enqueue(&mut input, bytes),
                        }
                    }
                }
                Some(Control::Resize(size, reply)) => {
                    let result = termios::tcsetwinsize(master.get_ref(), size)
                        .map(|()| { state.size = size; })
                        .map_err(|err| ControlError::Resize(err.into()));
                    let _ = reply.send(result);
                }
                Some(Control::Close(reply)) => {
                    if let Some(at) = state.close(&mut child, &input_space, &mut input) {
                        kill_at = Some(at);
                    }
                    restore = None;
                    let _ = reply.send(());
                }
                Some(Control::Snapshot(sink, reply)) => {
                    state.refresh_geometry(&master);
                    state.subscribe(sink, reply);
                }
                Some(Control::Barrier { token, commit, reply }) => {
                    let live = if state.closing || child.lost {
                        false
                    } else {
                        match child.try_wait() {
                            Ok(None) => true,
                            Ok(Some(status)) => {
                                let _ = reply.send(Err(ControlError::NotLive));
                                break Some(status);
                            }
                            Err(error) => {
                                log_process_error("check child before rename", &error);
                                false
                            }
                        }
                    };
                    if live {
                        let committed = commit();
                        if committed {
                            state.emit(SessionEvent::Barrier(token));
                        }
                        let _ = reply.send(Ok(committed));
                    } else {
                        let _ = reply.send(Err(ControlError::NotLive));
                    }
                }
                None => {
                    controls_open = false;
                    if let Some(at) = state.close(&mut child, &input_space, &mut input) {
                        kill_at = Some(at);
                    }
                    restore = None;
                }
            },
            () = wait_until(kill_at) => {
                kill_at = child.signal_group(Signal::KILL).then(|| Instant::now() + CHILD_RETRY_DELAY);
            }
            () = wait_until(restore.as_ref().map(|&(at, _)| at)) => {
                // A requested close or a broken PTY has closed the budget, and drops the command.
                if let Some((_, mut held)) = restore.take()
                    && !input_space.is_closed()
                {
                    input.append(&mut held);
                }
            }
        }
    };
    input_space.close();
    drop(input);
    drop(restore);
    // Read without waiting for readiness after wait(): bytes may already be buffered even
    // though the child is gone. The queue does not pause this: the exit must not wait. Bound the work if a descendant still writes to the slave.
    for _ in 0..EXIT_DRAIN_READS {
        match rustix::io::read(master.get_ref(), &mut buf) {
            Ok(n) if n > 0 => state.output(&buf[..n]),
            Err(Errno::INTR) => continue,
            Ok(_) | Err(_) => break,
        }
    }
    state.refresh_geometry(&master);
    drop(master);
    drop(child);
    let exit = match status {
        Some(status) => exit_of(status),
        None => SessionExit {
            code: None,
            signal: None,
        },
    };
    state.exit = Some(exit.clone());
    state.emit(SessionEvent::Exit(exit));
    state.sink = None;
    while let Some(command) = rx.recv().await {
        match command {
            Control::Snapshot(sink, reply) => state.subscribe(sink, reply),
            Control::Close(reply) => {
                let _ = reply.send(());
            }
            Control::Resize(_, reply) => {
                let _ = reply.send(Err(ControlError::NotLive));
            }
            Control::Barrier { reply, .. } => {
                let _ = reply.send(Err(ControlError::NotLive));
            }
            Control::Input(_) => {}
        }
    }
}

fn exit_of(status: ExitStatus) -> SessionExit {
    SessionExit {
        code: status.code(),
        signal: status.signal().map(signal_name),
    }
}

fn signal_name(number: i32) -> String {
    let Some(signal) = Signal::from_named_raw(number) else {
        return format!("SIG{number}");
    };
    let name = match signal {
        Signal::HUP => "SIGHUP",
        Signal::INT => "SIGINT",
        Signal::QUIT => "SIGQUIT",
        Signal::ILL => "SIGILL",
        Signal::TRAP => "SIGTRAP",
        Signal::ABORT => "SIGABRT",
        Signal::BUS => "SIGBUS",
        Signal::FPE => "SIGFPE",
        Signal::KILL => "SIGKILL",
        Signal::USR1 => "SIGUSR1",
        Signal::SEGV => "SIGSEGV",
        Signal::USR2 => "SIGUSR2",
        Signal::PIPE => "SIGPIPE",
        Signal::ALARM => "SIGALRM",
        Signal::TERM => "SIGTERM",
        Signal::STKFLT => "SIGSTKFLT",
        Signal::CHILD => "SIGCHLD",
        Signal::CONT => "SIGCONT",
        Signal::STOP => "SIGSTOP",
        Signal::TSTP => "SIGTSTP",
        Signal::TTIN => "SIGTTIN",
        Signal::TTOU => "SIGTTOU",
        Signal::URG => "SIGURG",
        Signal::XCPU => "SIGXCPU",
        Signal::XFSZ => "SIGXFSZ",
        Signal::VTALARM => "SIGVTALRM",
        Signal::PROF => "SIGPROF",
        Signal::WINCH => "SIGWINCH",
        Signal::IO => "SIGIO",
        Signal::POWER => "SIGPWR",
        Signal::SYS => "SIGSYS",
        _ => return format!("SIG{number}"),
    };
    name.to_owned()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::{
        cell::Cell,
        fs,
        sync::atomic::{AtomicU64, Ordering},
    };
    use tokio::time::{advance, timeout};

    // These tests and their session actors share one runtime thread per test.
    thread_local! {
        pub(super) static FAIL_WAIT: Cell<bool> = const { Cell::new(false) };
        pub(super) static FAIL_TRY_WAIT: Cell<bool> = const { Cell::new(false) };
        pub(super) static WAITID_ERROR: Cell<Option<Errno>> = const { Cell::new(None) };
    }

    // Another process writes the file: a writable descriptor here would be copied into a child
    // that a parallel test forks, and until that child execs, running the script fails with
    // "text file busy".
    pub(crate) fn write_script(path: &std::path::Path, script: &str) {
        let mut writer = std::process::Command::new("/bin/sh")
            .args(["-c", "umask 077 && cat >\"$1\" && chmod 700 \"$1\"", "sh"])
            .arg(path)
            .stdin(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        std::io::Write::write_all(&mut writer.stdin.take().unwrap(), script.as_bytes()).unwrap();
        assert!(writer.wait().unwrap().success());
    }

    /// Waits in real time for what a child process does. It only yields, so a paused clock
    /// stands still meanwhile.
    pub(crate) async fn until(what: &str, mut check: impl FnMut() -> bool) {
        let limit = std::time::Instant::now() + Duration::from_secs(30);
        while !check() {
            assert!(std::time::Instant::now() < limit, "no {what}");
            tokio::task::yield_now().await;
        }
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(script: &str) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let path = std::env::temp_dir().join(format!(
                "palmux-session-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            let fixture = Self(path);
            write_script(
                &fixture.0.join("shell"),
                &format!("#!/bin/sh\n[ \"$#\" = 1 ] && [ \"$1\" = -l ] || exit 99\n{script}\n"),
            );
            fixture
        }

        fn options(&self) -> SpawnOptions {
            SpawnOptions {
                shell: self.0.join("shell"),
                cwd: self.0.clone(),
                env: BTreeMap::new(),
                cols: 123,
                rows: 47,
                restore_ring: Vec::new(),
                ring_capacity: 1024 * 1024,
                restore_command: None,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn receiver() -> (
        SessionSink,
        mpsc::Receiver<SessionEvent>,
        oneshot::Receiver<()>,
    ) {
        receiver_paused_by(watch::channel(false).1)
    }

    fn receiver_paused_by(
        paused: watch::Receiver<bool>,
    ) -> (
        SessionSink,
        mpsc::Receiver<SessionEvent>,
        oneshot::Receiver<()>,
    ) {
        let (tx, rx) = mpsc::channel(256);
        let (rejected, rejection) = oneshot::channel();
        (
            SessionSink::new(
                move |event| tx.try_send(event).is_ok(),
                move || {
                    let _ = rejected.send(());
                },
                paused,
            ),
            rx,
            rejection,
        )
    }

    async fn next(rx: &mut mpsc::Receiver<SessionEvent>) -> SessionEvent {
        timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap()
    }

    async fn output_until(rx: &mut mpsc::Receiver<SessionEvent>, needle: &[u8]) -> Vec<u8> {
        let mut bytes = Vec::new();
        loop {
            match next(rx).await {
                SessionEvent::Output(chunk) => bytes.extend_from_slice(&chunk),
                event => panic!("expected output, got {event:?}"),
            }
            if bytes.windows(needle.len()).any(|window| window == needle) {
                return bytes;
            }
        }
    }

    async fn collect_exit(rx: &mut mpsc::Receiver<SessionEvent>) -> (Vec<u8>, SessionExit) {
        let mut bytes = Vec::new();
        loop {
            match next(rx).await {
                SessionEvent::Output(chunk) => bytes.extend_from_slice(&chunk),
                SessionEvent::Exit(status) => return (bytes, status),
                event => panic!("unexpected event: {event:?}"),
            }
        }
    }

    fn replay(snapshot: &SessionSnapshot) -> Vec<u8> {
        snapshot
            .ring
            .iter()
            .flat_map(|chunk| chunk.iter().copied())
            .collect()
    }

    #[tokio::test]
    async fn child_sees_initial_geometry_and_exit_remains_in_snapshots() {
        let fixture = Fixture::new("/usr/bin/stty size; exit 23");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        assert!(session.pid > 0);
        assert!(!session.cwd_fallback);
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(bytes, b"47 123\r\n");
        assert_eq!(
            exit,
            SessionExit {
                code: Some(23),
                signal: None
            }
        );
        for _ in 0..2 {
            let snapshot = session.control.snapshot(None).await.unwrap();
            assert_eq!(snapshot.exit.as_ref(), Some(&exit));
            assert_eq!(replay(&snapshot), bytes);
        }
    }

    #[tokio::test]
    async fn a_restore_command_that_cannot_be_queued_fails_at_start() {
        let fixture = Fixture::new("exit 0");
        let mut options = fixture.options();
        options.restore_command = Some("x".repeat(INPUT_BYTES - ENTRY_BYTES));
        assert!(matches!(
            start(options, None),
            Err(SpawnError::RestoreCommandTooLong)
        ));
    }

    #[tokio::test]
    async fn queued_input_is_not_written_once_a_close_was_requested() {
        let (master, slave) = open_pty(geometry(80, 24)).unwrap();
        let space = InputSpace::new();
        let line = space.charge(b"queued\n".to_vec()).unwrap();
        space.close();
        assert!(
            write_master(&master, Some(&line), &space, &mut None)
                .await
                .is_err()
        );
        assert_eq!(rustix::io::ioctl_fionread(&slave).unwrap(), 0);
    }

    #[tokio::test]
    async fn invalid_shell_fails_at_start() {
        let fixture = Fixture::new("exit 0");
        let mut options = fixture.options();
        options.shell = fixture.0.join("missing");
        assert!(
            matches!(start(options, None), Err(SpawnError::Shell(err)) if err.kind() == io::ErrorKind::NotFound)
        );
    }

    #[tokio::test]
    async fn missing_cwd_uses_supplied_home_then_root() {
        let fixture = Fixture::new("pwd -P");
        for home in [&fixture.0, &fixture.0.join("missing-home")] {
            let mut options = fixture.options();
            options.cwd = fixture.0.join("shell");
            options
                .env
                .insert("HOME".to_owned(), home.display().to_string());
            let (sink, mut rx, _rejected) = receiver();
            let session = start(options, Some(sink)).unwrap();
            let (bytes, _) = collect_exit(&mut rx).await;
            let expected = if home.is_dir() {
                home.as_path()
            } else {
                Path::new("/")
            };
            assert!(session.cwd_fallback);
            assert_eq!(bytes, format!("{}\r\n", expected.display()).as_bytes());
        }
    }

    #[tokio::test]
    async fn takes_over_without_a_gap_or_duplicate_and_orders_barrier() {
        let fixture = Fixture::new(
            "/usr/bin/stty -echo; printf 'first\\n'; read -r line; printf '%s\\n' \"$line\"; exit 0",
        );
        let mut options = fixture.options();
        options.restore_ring = b"\x1b]2;not live\x07\x1b[?1000h".to_vec();
        let seed = options.restore_ring.clone();
        let (sink, mut old, rejection) = receiver();
        let session = start(options, Some(sink)).unwrap();
        assert_eq!(output_until(&mut old, b"first\r\n").await, b"first\r\n");
        assert!(matches!(
            session.control.resize(0, 5).await,
            Err(ControlError::InvalidGeometry)
        ));
        session.control.resize(81, 26).await.unwrap();
        let (sink, mut live, _rejected) = receiver();
        let snapshot = session.control.snapshot(Some(sink)).await.unwrap();
        assert_eq!(replay(&snapshot), [seed.as_slice(), b"first\r\n"].concat());
        assert!(snapshot.title.is_empty());
        assert!(snapshot.modes.is_empty());
        assert_eq!((snapshot.cols, snapshot.rows), (81, 26));
        assert!(old.recv().await.is_none());
        assert!(rejection.await.is_err());
        assert!(session.control.barrier(12, || true).await.unwrap());
        assert!(matches!(next(&mut live).await, SessionEvent::Barrier(12)));
        session.control.input(b"second\n".to_vec()).unwrap();
        let (bytes, exit) = collect_exit(&mut live).await;
        assert_eq!(bytes, b"second\r\n");
        assert_eq!(exit.code, Some(0));
        assert!(matches!(
            session
                .control
                .barrier(13, || panic!("exited sessions must not commit"))
                .await,
            Err(ControlError::NotLive)
        ));
    }

    #[tokio::test]
    async fn failed_wait_keeps_live_io_and_falls_back_to_real_exit_status() {
        let fixture = Fixture::new(
            "/usr/bin/stty -echo; printf 'ready\\n'; read -r line; printf 'got %s\\n' \"$line\"; exit 23",
        );
        let (sink, mut rx, _rejected) = receiver();
        // Keep readiness broken through the real exit, and fail the first fallback poll.
        FAIL_WAIT.set(true);
        FAIL_TRY_WAIT.set(true);
        let session = start(fixture.options(), Some(sink)).unwrap();
        assert_eq!(output_until(&mut rx, b"ready\r\n").await, b"ready\r\n");
        session.control.resize(81, 26).await.unwrap();
        session.control.input(b"hello\n".to_vec()).unwrap();
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(bytes, b"got hello\r\n");
        assert_eq!(exit.code, Some(23));
    }

    #[tokio::test]
    async fn failed_rename_liveness_check_refuses_only_that_barrier() {
        let fixture = Fixture::new(
            "/usr/bin/stty -echo; printf 'ready\\n'; read -r line; printf 'tail\\n'; exit 24",
        );
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"ready\r\n").await;
        FAIL_TRY_WAIT.set(true);
        assert!(matches!(
            session
                .control
                .barrier(12, || panic!("uncertain liveness must not commit"))
                .await,
            Err(ControlError::NotLive)
        ));
        assert!(session.control.barrier(13, || true).await.unwrap());
        assert!(matches!(next(&mut rx).await, SessionEvent::Barrier(13)));
        session.control.input(b"go\n".to_vec()).unwrap();
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(bytes, b"tail\r\n");
        assert_eq!(exit.code, Some(24));
    }

    #[tokio::test]
    async fn scans_changed_titles_and_modes_from_live_bytes() {
        let fixture = Fixture::new(
            "/usr/bin/stty -echo; printf '\\033]2;title\\007\\033[?1006h'; read -r line; printf '\\033]2;title\\007'",
        );
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        assert_eq!(
            output_until(&mut rx, b"\x07").await[..10],
            *b"\x1b]2;title\x07"
        );
        assert!(matches!(next(&mut rx).await, SessionEvent::Title(title) if title == "title"));
        session.control.input(b"go\n".to_vec()).unwrap();
        let (bytes, _) = collect_exit(&mut rx).await;
        assert!(bytes.ends_with(b"\x1b]2;title\x07"));
        let snapshot = session.control.snapshot(None).await.unwrap();
        assert_eq!(snapshot.title, "title");
        assert_eq!(snapshot.modes, vec![(1006, true)]);
    }

    #[tokio::test]
    async fn full_sink_reports_rejection_but_actor_keeps_draining() {
        let fixture =
            Fixture::new("/usr/bin/stty -echo; printf 'ready\\n'; read -r line; printf 'tail\\n'");
        let (rejected, rejection) = oneshot::channel();
        let sink = SessionSink::new(
            |_| false,
            move || {
                let _ = rejected.send(());
            },
            watch::channel(false).1,
        );
        let session = start(fixture.options(), Some(sink)).unwrap();
        timeout(Duration::from_secs(5), rejection)
            .await
            .unwrap()
            .unwrap();
        session.control.input(b"go\n".to_vec()).unwrap();
        let (sink, mut rx, _rejected) = receiver();
        let snapshot = session.control.snapshot(Some(sink)).await.unwrap();
        let mut bytes = replay(&snapshot);
        if snapshot.exit.is_none() {
            bytes.extend(collect_exit(&mut rx).await.0);
        }
        assert_eq!(bytes, b"ready\r\ntail\r\n");
    }

    /// Enough turns for a session to read what its PTY already holds.
    async fn settle() {
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn a_paused_session_serves_every_request_without_reading() {
        let fixture = Fixture::new(
            r#"/usr/bin/stty -echo; printf READY; read -r line; printf 'got:%s' "$line"; /usr/bin/stty size >size; : >printed; read -r line"#,
        );
        let (pause, paused) = watch::channel(false);
        let (sink, mut held, _rejected) = receiver_paused_by(paused);
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut held, b"READY").await;
        pause.send_replace(true);
        session.control.resize(81, 26).await.unwrap();
        session.control.input(b"typed\n".to_vec()).unwrap();
        until("answer to the input", || fixture.0.join("printed").exists()).await;
        settle().await;
        assert_eq!(
            fs::read_to_string(fixture.0.join("size")).unwrap(),
            "26 81\n"
        );
        assert!(session.control.barrier(7, || true).await.unwrap());
        assert!(matches!(next(&mut held).await, SessionEvent::Barrier(7)));
        assert!(held.try_recv().is_err(), "a paused session read its PTY");
        // The next connection is served although the paused one never resumed.
        let (sink, mut live, _rejected) = receiver();
        let snapshot = session.control.snapshot(Some(sink)).await.unwrap();
        assert_eq!(replay(&snapshot), b"READY");
        assert_eq!(output_until(&mut live, b"typed").await, b"got:typed");
    }

    #[tokio::test]
    async fn a_session_already_waiting_for_its_pty_stays_paused_until_released() {
        let fixture = Fixture::new(
            "printf READY; while [ ! -e go ]; do /usr/bin/sleep 0.01; done; printf LATE; : >printed; read -r line",
        );
        let (pause, paused) = watch::channel(false);
        let (sink, mut rx, _rejected) = receiver_paused_by(paused);
        let _session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        settle().await;
        // Another session filled the queue while this one waits for its PTY.
        pause.send_replace(true);
        fs::write(fixture.0.join("go"), []).unwrap();
        until("late output", || fixture.0.join("printed").exists()).await;
        settle().await;
        assert!(rx.try_recv().is_err(), "a paused session read its PTY");
        pause.send_replace(false);
        assert_eq!(output_until(&mut rx, b"LATE").await, b"LATE");
    }

    #[tokio::test]
    async fn a_shell_that_exits_while_paused_delivers_its_output_before_the_exit() {
        // More than one read, and no more than the kernel holds for a program nobody reads.
        const TAIL: usize = 8000;
        let fixture = Fixture::new(&format!(
            "printf READY; while [ ! -e go ]; do /usr/bin/sleep 0.01; done; /usr/bin/head -c {TAIL} /dev/zero; exit 23",
        ));
        let (pause, paused) = watch::channel(false);
        let (sink, mut rx, _rejected) = receiver_paused_by(paused);
        let _session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        pause.send_replace(true);
        fs::write(fixture.0.join("go"), []).unwrap();
        // All of it is still in the PTY when the shell ends: the session reads it only then.
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(bytes, [0; TAIL]);
        assert_eq!(exit.code, Some(23));
        assert!(*pause.borrow());
    }

    #[tokio::test(start_paused = true)]
    async fn a_paused_session_is_hung_up_and_killed_on_time() {
        let fixture = Fixture::new(
            "trap 'printf HUP; : >hup' HUP; printf READY; while :; do read -r line; done",
        );
        let (pause, paused) = watch::channel(false);
        let (sink, mut rx, _rejected) = receiver_paused_by(paused);
        let _clock = hold_clock();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        pause.send_replace(true);
        session.control.close().await.unwrap();
        until("hangup", || fixture.0.join("hup").exists()).await;
        advance(CLOSE_GRACE - Duration::from_millis(1)).await;
        settle().await;
        assert!(rx.try_recv().is_err(), "a paused session read its PTY");
        advance(Duration::from_millis(1)).await;
        let deadline = Instant::now();
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(Instant::now(), deadline, "exit required extra virtual time");
        assert_eq!(bytes, b"HUP");
        assert_eq!(exit.signal.as_deref(), Some("SIGKILL"));
    }

    #[tokio::test]
    async fn large_inputs_round_trip_in_order_under_pty_pressure() {
        let fixture =
            Fixture::new("/usr/bin/stty raw -echo; printf READY; exec /usr/bin/head -c 524288");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        assert_eq!(output_until(&mut rx, b"READY").await, b"READY");
        let first = vec![b'a'; 262_144];
        let second = vec![b'b'; 262_144];
        session.control.input(first.clone()).unwrap();
        session.control.input(second.clone()).unwrap();
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(exit.code, Some(0));
        assert_eq!(bytes, [first, second].concat());
    }

    #[tokio::test]
    async fn a_live_shell_can_close_and_reopen_all_its_slave_descriptors() {
        let fixture = Fixture::new(
            r#"tty=$(/usr/bin/tty) || exit 1
/usr/bin/stty -echo
exec 0<&- 1>&- 2>&-
read -r go <gate || exit 1
exec 0<>"$tty" 1>&0 2>&0
read -r first
printf 'first=%s\n' "$first"
read -r second
printf 'second=%s\n' "$second""#,
        );
        let gate = fixture.0.join("gate");
        rustix::fs::mkfifoat(rustix::fs::CWD, &gate, Mode::RUSR | Mode::WUSR).unwrap();
        let session = start(fixture.options(), None).unwrap();
        let limit = Duration::from_secs(5);
        // A nonblocking writer can open only once the shell has closed all three fds.
        let writer = timeout(limit, async {
            loop {
                match rustix::fs::open(&gate, OFlags::WRONLY | OFlags::NONBLOCK, Mode::empty()) {
                    Err(Errno::NXIO) => tokio::task::yield_now().await,
                    result => break result.unwrap(),
                }
            }
        })
        .await
        .unwrap();
        timeout(limit, session.control.input_space.read_eio.notified())
            .await
            .expect("PTY master read did not return EIO");
        let (sink, mut live, _rejected) = receiver();
        let snapshot = timeout(limit, async {
            session
                .control
                .input(b"one\n".to_vec())
                .expect("input closed after EIO");
            // The snapshot reply confirms that the actor dequeued the input.
            session.control.snapshot(Some(sink)).await.unwrap()
        })
        .await
        .unwrap();
        assert!(snapshot.exit.is_none());
        rustix::io::write(&writer, b"go\n").unwrap();
        // Require live output before the second input lets the shell exit.
        assert_eq!(output_until(&mut live, b"one\r\n").await, b"first=one\r\n");
        session.control.input(b"two\n".to_vec()).unwrap();
        let (bytes, exit) = collect_exit(&mut live).await;
        assert_eq!(bytes, b"second=two\r\n");
        assert_eq!(exit.code, Some(0));
    }

    // A pending blocking task keeps virtual time from advancing on its own while a real child
    // is between kernel events. Dropping the sender releases it.
    fn hold_clock() -> std::sync::mpsc::Sender<()> {
        let (release, held) = std::sync::mpsc::channel::<()>();
        tokio::task::spawn_blocking(move || {
            let _ = held.recv_timeout(Duration::from_secs(5));
        });
        release
    }

    #[tokio::test(start_paused = true)]
    async fn a_restore_command_is_typed_once_400_ms_after_the_start_in_front_of_any_input() {
        let fixture = Fixture::new(
            r#"/usr/bin/stty -echo; printf READY; while read -r line; do printf 'got:%s\n' "$line"; done"#,
        );
        let mut options = fixture.options();
        options.restore_command = Some("tmux attach".into());
        let (sink, mut rx, _rejected) = receiver();
        let _clock = hold_clock();
        let session = start(options, Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        // Half a line would become the start of the command.
        session.control.input(b"ear".to_vec()).unwrap();
        session.control.input(b"ly\n".to_vec()).unwrap();
        let queued = session.control.input_space.bytes.available_permits();
        advance(Duration::from_millis(399)).await;
        settle().await;
        let still_queued = session.control.input_space.bytes.available_permits();
        assert_eq!(still_queued, queued, "input was written before the command");
        advance(Duration::from_millis(1)).await;
        assert_eq!(
            output_until(&mut rx, b"got:early\r\n").await,
            b"got:tmux attach\r\ngot:early\r\n"
        );
        advance(Duration::from_secs(1)).await;
        session.control.input(b"last\n".to_vec()).unwrap();
        assert_eq!(output_until(&mut rx, b"\n").await, b"got:last\r\n");
    }

    const DEVICE_REPLY: &[u8] = b"\x1b[?62;4;9;22c";
    /// Reads exactly one device reply, and then lines.
    const ASKS: &str = r#"/usr/bin/stty -echo -icanon; printf READY; printf 'reply:%s\n' "$(/usr/bin/head -c 13 | /usr/bin/tail -c 12)"; while read -r line; do printf 'got:%s\n' "$line"; done"#;

    // What the shell starts by itself may ask what the terminal is, and wait for the answer.
    #[tokio::test(start_paused = true)]
    async fn a_device_reply_waits_neither_for_the_restore_command_nor_behind_typed_input() {
        let fixture = Fixture::new(ASKS);
        let mut options = fixture.options();
        options.restore_command = Some("tmux attach".into());
        let (sink, mut rx, _rejected) = receiver();
        let _clock = hold_clock();
        let started = Instant::now();
        let session = start(options, Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        session.control.input(b"early\n".to_vec()).unwrap();
        session.control.input(DEVICE_REPLY.to_vec()).unwrap();
        assert_eq!(
            output_until(&mut rx, b"\n").await,
            b"reply:[?62;4;9;22c\r\n"
        );
        assert_eq!(Instant::now(), started);
        advance(RESTORE_DELAY).await;
        assert_eq!(
            output_until(&mut rx, b"got:early\r\n").await,
            b"got:tmux attach\r\ngot:early\r\n"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_device_reply_is_written_however_much_input_is_held() {
        const LINE: &str = "tmux attach";
        let fixture = Fixture::new(ASKS);
        let mut options = fixture.options();
        options.restore_command = Some(LINE.into());
        let (sink, mut rx, _rejected) = receiver();
        let _clock = hold_clock();
        let session = start(options, Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        let room = INPUT_BYTES - (LINE.len() + 1 + ENTRY_BYTES);
        session
            .control
            .input(vec![b'x'; room - ENTRY_BYTES])
            .unwrap();
        assert!(matches!(
            session.control.input(vec![b'y']),
            Err(ControlError::InputDropped { first: true })
        ));
        session.control.input(DEVICE_REPLY.to_vec()).unwrap();
        assert_eq!(
            output_until(&mut rx, b"\n").await,
            b"reply:[?62;4;9;22c\r\n"
        );
        // The reply went out, and the input it passed is still queued: the same episode.
        assert!(matches!(
            session.control.input(vec![b'y']),
            Err(ControlError::InputDropped { first: false })
        ));
    }

    // One read of the host's socket can bring the answers to many queries, all of them before the
    // session runs again. What fits their room arrives, and the next burst finds the room free.
    #[tokio::test]
    async fn a_burst_of_device_replies_reaches_a_program_that_reads() {
        const EACH: usize = REPLY_BYTES / DEVICE_REPLY.len() / 2;
        let burst = [DEVICE_REPLY.repeat(EACH), b"typed".to_vec()].concat();
        let burst = [burst.as_slice(), &DEVICE_REPLY.repeat(EACH)].concat();
        let fixture = Fixture::new(&format!(
            "/usr/bin/stty raw -echo; printf READY; for n in 1 2; do /usr/bin/head -c {} >got$n; printf DONE; done",
            burst.len(),
        ));
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        for n in 1..=2 {
            for input in [DEVICE_REPLY; EACH]
                .into_iter()
                .chain([b"typed".as_slice()])
                .chain([DEVICE_REPLY; EACH])
            {
                session.control.input(input.to_vec()).unwrap();
            }
            output_until(&mut rx, b"DONE").await;
            assert!(fs::read(fixture.0.join(format!("got{n}"))).unwrap() == burst);
        }
    }

    #[tokio::test]
    async fn device_replies_are_held_to_a_room_of_their_own() {
        let fixture = Fixture::new("/usr/bin/stty raw -echo; printf READY; while :; do :; done");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        // More than the kernel buffers, so every reply stays behind it.
        session.control.input(vec![b'x'; 1024 * 1024]).unwrap();
        for _ in 0..200 {
            session.control.input(DEVICE_REPLY.to_vec()).unwrap();
        }
        // Answered once the session has taken those in: they count until they are written.
        session.control.resize(80, 24).await.unwrap();
        let more = (0..REPLY_BYTES)
            .take_while(|_| session.control.input(DEVICE_REPLY.to_vec()).is_ok())
            .count();
        // 4 KiB of them, whatever they are joined into.
        assert_eq!(200 + more, 315);
        assert!(matches!(
            session.control.input(DEVICE_REPLY.to_vec()),
            Err(ControlError::InputDropped { .. })
        ));
        session.control.input(b"typed".to_vec()).unwrap();
        session.control.close().await.unwrap();
        assert!(matches!(
            session.control.input(DEVICE_REPLY.to_vec()),
            Err(ControlError::Closed)
        ));
    }

    // Replies join the buffer that is being written, so it may never be written to its end.
    #[tokio::test]
    async fn device_replies_leave_their_room_as_they_are_written() {
        const TYPED: usize = 1024 * 1024;
        const READ: usize = 100;
        let fixture = Fixture::new(&format!(
            "/usr/bin/stty raw -echo; printf READY; /usr/bin/head -c {} >/dev/null; printf DONE; while :; do :; done",
            TYPED + READ * DEVICE_REPLY.len(),
        ));
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        session.control.input(vec![b'x'; TYPED]).unwrap();
        let fill = || {
            (0..REPLY_BYTES)
                .take_while(|_| session.control.input(DEVICE_REPLY.to_vec()).is_ok())
                .count()
        };
        assert_eq!(fill(), REPLY_BYTES / DEVICE_REPLY.len());
        output_until(&mut rx, b"DONE").await;
        assert!(fill() >= READ);
    }

    #[tokio::test(start_paused = true)]
    async fn input_does_not_wait_where_there_is_no_restore_command() {
        let fixture = Fixture::new(
            r#"/usr/bin/stty -echo; printf READY; read -r line; printf 'got:%s\n' "$line""#,
        );
        let (sink, mut rx, _rejected) = receiver();
        let _clock = hold_clock();
        let started = Instant::now();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        session.control.input(b"now\n".to_vec()).unwrap();
        assert_eq!(output_until(&mut rx, b"\n").await, b"got:now\r\n");
        assert_eq!(Instant::now(), started);
    }

    #[tokio::test(start_paused = true)]
    async fn a_restore_command_and_the_input_behind_it_are_dropped_by_close() {
        // The tty echoes what is written to it, whether or not the program reads.
        let fixture = Fixture::new("trap '' HUP; printf READY; while read -r line; do :; done");
        let mut options = fixture.options();
        options.restore_command = Some("never-typed".into());
        let (sink, mut rx, _rejected) = receiver();
        let _clock = hold_clock();
        let session = start(options, Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        session.control.input(b"held\n".to_vec()).unwrap();
        session.control.close().await.unwrap();
        advance(Duration::from_millis(400)).await;
        // One more actor turn, so a command wrongly queued at the deadline is written.
        session.control.snapshot(None).await.unwrap();
        let (sink, mut after, _rejected) = receiver();
        session.control.snapshot(Some(sink)).await.unwrap();
        advance(CLOSE_GRACE).await;
        let (bytes, _) = collect_exit(&mut after).await;
        let ring = replay(&session.control.snapshot(None).await.unwrap());
        for seen in [bytes, ring] {
            for dropped in [b"never-typed".as_slice(), b"held"] {
                assert!(!seen.windows(dropped.len()).any(|window| window == dropped));
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_close_requested_as_the_restore_command_falls_due_still_drops_it() {
        // The session picks among its ready events at random, so one round proves little.
        for _ in 0..32 {
            let fixture = Fixture::new("trap '' HUP; printf READY; while read -r line; do :; done");
            let mut options = fixture.options();
            options.restore_command = Some("never-typed".into());
            let (sink, mut rx, _rejected) = receiver();
            let _clock = hold_clock();
            let session = start(options, Some(sink)).unwrap();
            output_until(&mut rx, b"READY").await;
            session.control.input(b"held\n".to_vec()).unwrap();
            // This task runs before the session it wakes, so the session finds both.
            advance(RESTORE_DELAY).await;
            session.control.close().await.unwrap();
            session.control.snapshot(None).await.unwrap();
            advance(CLOSE_GRACE).await;
            while session.control.snapshot(None).await.unwrap().exit.is_none() {
                tokio::task::yield_now().await;
            }
            let ring = replay(&session.control.snapshot(None).await.unwrap());
            assert_eq!(ring, b"READY");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_restore_command_and_the_input_behind_it_are_charged_until_written_or_dropped() {
        const LINE: &str = "tmux attach";
        const HELD: &str = "held\n";
        let fixture = Fixture::new(
            r#"/usr/bin/stty -echo; printf READY; while read -r line; do printf 'got:%s\n' "$line"; done"#,
        );
        let free = |session: &StartedSession| session.control.input_space.bytes.available_permits();
        let charged = INPUT_BYTES - (LINE.len() + 1 + ENTRY_BYTES);
        for ending in ["written", "closed", "exited"] {
            let mut options = fixture.options();
            options.restore_command = Some(LINE.into());
            let (sink, mut rx, _rejected) = receiver();
            let _clock = hold_clock();
            let session = start(options, Some(sink)).unwrap();
            assert_eq!(free(&session), charged, "{ending}");
            output_until(&mut rx, b"READY").await;
            session.control.input(HELD.into()).unwrap();
            let behind = HELD.len() + ENTRY_BYTES;
            assert_eq!(free(&session), charged - behind, "{ending}");
            match ending {
                "written" => {
                    advance(RESTORE_DELAY).await;
                    assert_eq!(
                        output_until(&mut rx, b"got:held\r\n").await,
                        b"got:tmux attach\r\ngot:held\r\n"
                    );
                }
                "closed" => session.control.close().await.unwrap(),
                _ => {
                    let shell = Pid::from_raw(session.pid as i32).unwrap();
                    process::kill_process(shell, Signal::KILL).unwrap();
                    assert!(collect_exit(&mut rx).await.0.is_empty());
                }
            }
            assert_eq!(free(&session), INPUT_BYTES, "{ending}");
        }
    }

    #[tokio::test]
    async fn input_past_a_stuck_sessions_budget_is_dropped_whole_without_waiting() {
        let fixture = Fixture::new(
            "/usr/bin/stty raw -echo; trap 'printf HUP; exit 0' HUP; printf READY; while :; do :; done",
        );
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        // More than the kernel buffers, so it stays at the head of the queue.
        let head = 1024 * 1024;
        session.control.input(vec![b'x'; head]).unwrap();
        for _ in 0..10_000 {
            session.control.input(vec![b'y']).unwrap();
        }
        // Each frame costs its length plus the entry charge.
        let room = INPUT_BYTES - (head + ENTRY_BYTES) - 10_000 * (1 + ENTRY_BYTES);
        assert!(matches!(
            session.control.input(vec![b'z'; room - ENTRY_BYTES + 1]),
            Err(ControlError::InputDropped { first: true })
        ));
        session
            .control
            .input(vec![b'z'; room - ENTRY_BYTES])
            .unwrap();
        assert!(matches!(
            session.control.input(vec![b'z']),
            Err(ControlError::InputDropped { first: false })
        ));
        timeout(Duration::from_secs(1), session.control.close())
            .await
            .expect("close waited behind input")
            .unwrap();
        assert!(matches!(
            session.control.input(vec![b'q']),
            Err(ControlError::Closed)
        ));
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert!(bytes.ends_with(b"HUP"));
        assert_eq!(exit.code, Some(0));
    }

    #[tokio::test]
    async fn a_drop_after_the_shell_caught_up_starts_a_new_episode() {
        const HELD: usize = 1024 * 1024;
        let fixture = Fixture::new(&format!(
            "/usr/bin/stty raw -echo; printf READY; while [ ! -e go ]; do /usr/bin/sleep 0.01; done; /usr/bin/head -c {HELD} >/dev/null; printf DRAINED; while :; do /usr/bin/sleep 1; done",
        ));
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        session.control.input(vec![b'x'; HELD]).unwrap();
        for first in [true, false] {
            assert!(matches!(
                session.control.input(vec![b'y'; INPUT_BYTES - HELD]),
                Err(ControlError::InputDropped { first: actual }) if actual == first
            ));
        }
        fs::write(fixture.0.join("go"), []).unwrap();
        output_until(&mut rx, b"DRAINED").await;
        // This frame never fits, so the queue's state alone decides the flag.
        assert!(matches!(
            session.control.input(vec![b'y'; INPUT_BYTES]),
            Err(ControlError::InputDropped { first: true })
        ));
    }

    #[tokio::test]
    async fn failed_spawn_cleanup_reaps_only_its_own_child() {
        let fixture = Fixture::new("while :; do read -r line; done");
        let (master, slave) = open_pty(geometry(80, 24)).unwrap();
        let mut command = Command::new(fixture.0.join("shell"));
        command
            .arg("-l")
            .stdin(Stdio::from(slave.try_clone().unwrap()));
        set_controlling_terminal(&mut command, slave);
        let mut child = command.as_std_mut().spawn().unwrap();
        let pid = termios::tcgetsid(master.get_ref()).unwrap();
        assert_eq!(pid.as_raw_pid() as u32, child.id());
        WAITID_ERROR.set(Some(Errno::PERM));
        reap_failed_spawn(master.get_ref());
        let observe = || {
            process::waitid(
                process::WaitId::Pid(pid),
                process::WaitIdOptions::EXITED
                    | process::WaitIdOptions::NOHANG
                    | process::WaitIdOptions::NOWAIT,
            )
        };
        // The current-thread runtime has not polled the cleanup task yet.
        assert!(observe().is_ok(), "failed spawn waited synchronously");
        let result = timeout(Duration::from_secs(2), async {
            let mut tick = tokio::time::interval(Duration::from_millis(10));
            loop {
                match observe() {
                    Err(Errno::CHILD) => break,
                    Ok(_) => {
                        tick.tick().await;
                    }
                    Err(error) => panic!("could not observe failed-spawn child: {error}"),
                }
            }
        })
        .await;
        // No other waiter runs between this check and the cleanup signal.
        if result.is_err() && matches!(observe(), Ok(None)) {
            child.kill().unwrap();
        }
        timeout(Duration::from_secs(5), async {
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Err(error) if Errno::from_io_error(&error) == Some(Errno::CHILD) => break,
                    Ok(None) => sleep(CHILD_RETRY_DELAY).await,
                    Err(error) => panic!("fixture cleanup failed: {error}"),
                }
            }
        })
        .await
        .unwrap();
        result.expect("failed-spawn child was not reaped");
    }

    #[tokio::test]
    async fn signal_40_reports_numeric_name() {
        let fixture = Fixture::new("kill -40 \"$$\"");
        let (sink, mut rx, _rejected) = receiver();
        let _session = start(fixture.options(), Some(sink)).unwrap();
        let (_, exit) = collect_exit(&mut rx).await;
        assert_eq!(
            exit,
            SessionExit {
                code: None,
                signal: Some("SIG40".to_owned())
            }
        );
    }

    #[tokio::test]
    async fn dropping_last_control_handle_hangs_up_child() {
        let fixture =
            Fixture::new("trap 'exit 37' HUP; printf READY; while :; do read -r line; done");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        let keep = session.control.clone();
        drop(session);
        assert!(!keep.snapshot(None).await.unwrap().closing);
        let (sink, mut rx2, _rejected) = receiver();
        keep.snapshot(Some(sink)).await.unwrap();
        drop(keep);
        assert_eq!(collect_exit(&mut rx2).await.1.code, Some(37));
    }

    #[tokio::test(start_paused = true)]
    async fn close_sends_hup_and_escalates_once_at_original_deadline() {
        let fixture =
            Fixture::new("trap 'printf HUP' HUP; printf READY; while :; do read -r line; done");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        // Keep virtual time fixed while the real child is between kernel events.
        let (_clock_guard, hold_clock) = std::sync::mpsc::channel::<()>();
        tokio::task::spawn_blocking(move || {
            let _ = hold_clock.recv_timeout(Duration::from_secs(5));
        });
        output_until(&mut rx, b"READY").await;
        session.control.close().await.unwrap();
        output_until(&mut rx, b"HUP").await;
        advance(Duration::from_secs(2)).await;
        session.control.close().await.unwrap();
        let snapshot = session.control.snapshot(None).await.unwrap();
        assert!(snapshot.closing && snapshot.exit.is_none());
        assert!(matches!(
            session
                .control
                .barrier(12, || panic!("closing sessions must not commit"))
                .await,
            Err(ControlError::NotLive)
        ));
        advance(Duration::from_millis(999)).await;
        assert!(session.control.snapshot(None).await.unwrap().exit.is_none());
        let (sink, mut after, _rejected) = receiver();
        session.control.snapshot(Some(sink)).await.unwrap();
        advance(Duration::from_millis(2)).await;
        let deadline = Instant::now();
        let (bytes, exit) = collect_exit(&mut after).await;
        assert_eq!(Instant::now(), deadline, "exit required extra virtual time");
        assert!(bytes.is_empty());
        assert_eq!(
            exit,
            SessionExit {
                code: None,
                signal: Some("SIGKILL".to_owned())
            }
        );
        assert_eq!(
            session.control.snapshot(None).await.unwrap().exit,
            Some(exit)
        );
    }

    #[rstest::rstest]
    #[case::live(false)]
    #[case::interrupted(true)]
    #[tokio::test]
    async fn escalation_survives_waitid_failure(#[case] interrupted: bool) {
        let fixture =
            Fixture::new("trap 'printf HUP' HUP; printf READY; while :; do read -r line; done");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        let closing = Instant::now();
        session.control.close().await.unwrap();
        output_until(&mut rx, b"HUP").await;
        WAITID_ERROR.set(Some(Errno::PERM));
        FAIL_TRY_WAIT.set(interrupted);
        let event = timeout(CLOSE_GRACE + Duration::from_secs(2), rx.recv()).await;
        let elapsed = closing.elapsed();
        WAITID_ERROR.set(None);
        if event.is_err() {
            // Clean up even when this regression leaves the shell running. The
            // actor cannot reap between these syscalls on the current thread.
            let pid = Pid::from_raw(session.pid as i32).unwrap();
            if matches!(probe_child(pid), Ok(None)) {
                process::kill_process(pid, Signal::KILL).unwrap();
            }
            collect_exit(&mut rx).await;
        }
        assert!(matches!(
            event.expect("escalation did not end the session"),
            Some(SessionEvent::Exit(SessionExit { code: None, signal: Some(signal) }))
                if signal == "SIGKILL"
        ));
        assert!(!FAIL_TRY_WAIT.get());
        let retry = if interrupted {
            CHILD_RETRY_DELAY
        } else {
            Duration::ZERO
        };
        assert!(elapsed >= CLOSE_GRACE + retry);
    }

    #[rstest::rstest]
    #[case::reaped_by_fallback(Errno::PERM, Some(23))]
    #[case::lost(Errno::CHILD, None)]
    #[tokio::test]
    async fn escalation_does_not_signal_a_reused_id(
        #[case] error: Errno,
        #[case] code: Option<i32>,
    ) {
        let fixture = Fixture::new("exit 23");
        let options = fixture.options();
        let (master, slave) = open_pty(geometry(80, 24)).unwrap();
        let (child, pid) =
            spawn_shell(&master, slave, &options.shell, &options.cwd, &options.env).unwrap();
        let mut child = OwnedChild::new(child, pid);
        timeout(Duration::from_secs(5), async {
            while probe_child(pid).unwrap().is_none() {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();

        let sentinel = Fixture::new("printf READY; read -r line; exit 42");
        let (sink, mut rx, _rejected) = receiver();
        let session = start(sentinel.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        // Substitute a second, owned fixture for the numeric ID. Any signal sent
        // after losing ownership or reaping would reach that fixture instead.
        child.pid = Pid::from_raw(session.pid as i32).unwrap();
        WAITID_ERROR.set(Some(error));
        let retry = child.signal_group(Signal::KILL);
        WAITID_ERROR.set(None);
        child.pid = pid;
        let status = child.wait().await;
        if error == Errno::CHILD {
            // The injected error did not actually reap the original fixture.
            child.child.wait().await.unwrap();
        }
        session.control.input(b"go\n".to_vec()).unwrap();
        assert_eq!(collect_exit(&mut rx).await.1.code, Some(42));
        assert_eq!(status.and_then(|status| status.code()), code);
        assert!(!retry);
    }

    #[test]
    fn a_restore_seed_is_dropped_in_chunks_not_as_one_block() {
        const CHUNK: usize = 64 * 1024;
        let seed: Vec<u8> = (0..8 * CHUNK).map(|n| (n / CHUNK) as u8).collect();
        let mut ring = Ring::new(seed.len(), &seed);
        assert!(!ring.trimmed);
        assert!(ring.chunks.iter().all(|chunk| chunk.len() <= CHUNK));
        ring.push(Arc::from(&b"!"[..]));
        assert_eq!(ring.bytes, 7 * CHUNK + 1);
        assert!(ring.trimmed);
        let kept: Vec<u8> = ring.chunks.iter().flat_map(|c| c.iter().copied()).collect();
        assert_eq!(kept, [&seed[CHUNK..], b"!"].concat());
    }

    #[test]
    fn ring_drops_whole_reads_and_bounds_a_single_oversized_read() {
        let mut ring = Ring::new(5, b"seed");
        ring.push(Arc::from(&b""[..]));
        ring.push(Arc::from(&b"ab"[..]));
        assert!(ring.trimmed);
        assert_eq!(ring.bytes, 2);
        assert_eq!(ring.chunks[0].as_ref(), b"ab");
        ring.push(Arc::from(&b"01234567"[..]));
        assert_eq!(ring.bytes, 5);
        assert_eq!(ring.chunks.len(), 1);
        assert_eq!(ring.chunks[0].as_ref(), b"34567");
        let zero = Ring::new(0, b"seed");
        assert!(zero.trimmed && zero.chunks.is_empty());
    }
}

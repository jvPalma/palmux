//! Owns one PTY, its child, and the ordered handoff from replay to live events.

use std::{
    collections::{BTreeMap, VecDeque},
    future::pending,
    io,
    os::{fd::OwnedFd, unix::process::ExitStatusExt},
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    sync::Arc,
    time::Duration,
};

use rustix::{
    fs::{self, Mode, OFlags},
    io::Errno,
    process::{self, Pid, Signal, WaitOptions},
    pty::{self, OpenptFlags},
    termios::{self, Winsize},
};
use thiserror::Error;
use tokio::{
    io::{Interest, unix::AsyncFd},
    process::{Child, Command},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
    time::{Instant, sleep_until},
};

use crate::scan::Scanner;

const CONTROL_SLOTS: usize = 32;
const INPUT_BYTES: usize = 8 * 1024 * 1024;
const INPUT_SLOTS: usize = 32;
const READ_BYTES: usize = 4096;
const EXIT_DRAIN_READS: usize = 256;
const CLOSE_GRACE: Duration = Duration::from_secs(3);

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
    #[error("input exceeds the per-session byte budget")]
    InputTooLarge,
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
pub struct SessionSink {
    enqueue: Box<dyn FnMut(SessionEvent) -> bool + Send>,
    on_rejection: Box<dyn FnOnce() + Send>,
}

impl SessionSink {
    /// Return false from `enqueue` if the event could not enter the connection's ordered queue.
    pub fn new(
        enqueue: impl FnMut(SessionEvent) -> bool + Send + 'static,
        on_rejection: impl FnOnce() + Send + 'static,
    ) -> Self {
        Self {
            enqueue: Box::new(enqueue),
            on_rejection: Box::new(on_rejection),
        }
    }
}

/// Cloneable handle to the bounded mailbox. Dropping every handle closes a live shell.
#[derive(Clone, Debug)]
pub struct SessionControl {
    tx: mpsc::Sender<Control>,
    input_space: Arc<InputSpace>,
}

impl SessionControl {
    /// Queues bytes, waiting for byte budget and mailbox space, not for the kernel write.
    /// An individual input must be at most 8 MiB. Closing the PTY discards any unwritten tail.
    pub async fn input(&self, bytes: Vec<u8>) -> Result<(), ControlError> {
        if bytes.is_empty() {
            return Ok(());
        }
        if bytes.len() > INPUT_BYTES {
            return Err(ControlError::InputTooLarge);
        }
        let slots = self
            .input_space
            .slots
            .clone()
            .acquire_owned()
            .await
            .map_err(|_| ControlError::Closed)?;
        let bytes_permit = self
            .input_space
            .bytes
            .clone()
            .acquire_many_owned(bytes.len() as u32)
            .await
            .map_err(|_| ControlError::Closed)?;
        self.send(Control::Input(Input {
            bytes: bytes.into_boxed_slice(),
            offset: 0,
            _slot: slots,
            _bytes: bytes_permit,
        }))
        .await
    }

    /// Applies a new size and reports whether the kernel accepted it.
    pub async fn resize(&self, cols: u16, rows: u16) -> Result<(), ControlError> {
        if cols == 0 || rows == 0 {
            return Err(ControlError::InvalidGeometry);
        }
        let (reply, result) = oneshot::channel();
        self.send(Control::Resize(geometry(cols, rows), reply))
            .await?;
        result.await.map_err(|_| ControlError::Closed)?
    }

    /// Starts closing, or acknowledges an already closing or exited session.
    pub async fn close(&self) -> Result<(), ControlError> {
        let (reply, result) = oneshot::channel();
        self.send(Control::Close(reply)).await?;
        result.await.map_err(|_| ControlError::Closed)
    }

    /// Captures state and replaces the previous subscriber at the same actor turn.
    /// `None` detaches the old subscriber. An exited session has no live events left.
    pub async fn snapshot(
        &self,
        sink: Option<SessionSink>,
    ) -> Result<SessionSnapshot, ControlError> {
        let (reply, result) = oneshot::channel();
        self.send(Control::Snapshot(sink, reply)).await?;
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
        })
        .await?;
        result.await.map_err(|_| ControlError::Closed)?
    }

    async fn send(&self, command: Control) -> Result<(), ControlError> {
        self.tx
            .send(command)
            .await
            .map_err(|_| ControlError::Closed)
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
    let (tx, rx) = mpsc::channel(CONTROL_SLOTS);
    let input_space = Arc::new(InputSpace {
        bytes: Arc::new(Semaphore::new(INPUT_BYTES)),
        slots: Arc::new(Semaphore::new(INPUT_SLOTS)),
    });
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
    tokio::spawn(run(master, child, pid, rx, input_space, state));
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
        .stderr(Stdio::from(slave.try_clone()?))
        .kill_on_drop(true);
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

fn reap_failed_spawn(master: &OwnedFd) {
    if let Ok(pid) = termios::tcgetsid(master)
        && matches!(process::waitpid(Some(pid), WaitOptions::NOHANG), Ok(None))
    {
        let _ = process::kill_process_group(pid, Signal::KILL);
        while matches!(
            process::waitpid(Some(pid), WaitOptions::empty()),
            Err(Errno::INTR)
        ) {}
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
        if start < seed.len() {
            ring.push(Arc::from(&seed[start..]));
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

// Limit the count as well as payload bytes: tiny writes still cost a queue entry.
#[derive(Debug)]
struct InputSpace {
    bytes: Arc<Semaphore>,
    slots: Arc<Semaphore>,
}

impl InputSpace {
    fn close(&self) {
        self.bytes.close();
        self.slots.close();
    }

    fn is_closed(&self) -> bool {
        self.bytes.is_closed()
    }
}

struct Input {
    bytes: Box<[u8]>,
    offset: usize,
    _slot: OwnedSemaphorePermit,
    _bytes: OwnedSemaphorePermit,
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
        pid: Pid,
        input: &InputSpace,
        pending_input: &mut VecDeque<Input>,
    ) -> Option<Instant> {
        if self.closing {
            return None;
        }
        self.closing = true;
        input.close();
        pending_input.clear();
        let _ = process::kill_process_group(pid, Signal::HUP);
        Some(Instant::now() + CLOSE_GRACE)
    }
}

async fn read_master(master: &AsyncFd<OwnedFd>, buf: &mut [u8]) -> io::Result<usize> {
    master
        .async_io(Interest::READABLE, |fd| {
            rustix::io::read(fd, &mut *buf).map_err(Into::into)
        })
        .await
}

async fn write_master(master: &AsyncFd<OwnedFd>, front: Option<&Input>) -> io::Result<usize> {
    let Some(front) = front else {
        return pending().await;
    };
    master
        .async_io(Interest::WRITABLE, |fd| {
            rustix::io::write(fd, &front.bytes[front.offset..]).map_err(Into::into)
        })
        .await
}

async fn wait_until(deadline: Option<Instant>) {
    if let Some(deadline) = deadline {
        sleep_until(deadline).await;
    } else {
        pending().await
    }
}

async fn run(
    master: AsyncFd<OwnedFd>,
    mut child: Child,
    pid: Pid,
    mut rx: mpsc::Receiver<Control>,
    input_space: Arc<InputSpace>,
    mut state: State,
) {
    let mut buf = [0; READ_BYTES];
    let mut input: VecDeque<Input> = VecDeque::new();
    let mut readable = true;
    let mut controls_open = true;
    let mut kill_at = None;
    let status = loop {
        tokio::select! {
            status = child.wait() => break status,
            result = read_master(&master, &mut buf), if readable => match result {
                Ok(n) if n > 0 => state.output(&buf[..n]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
                Ok(_) | Err(_) => {
                    readable = false;
                    input_space.close();
                    input.clear();
                }
            },
            result = write_master(&master, input.front()) => match result {
                Ok(n) if n > 0 => if let Some(front) = input.front_mut() {
                    front.offset += n;
                    if front.offset == front.bytes.len() {
                        input.pop_front();
                    }
                },
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {},
                Ok(_) | Err(_) => {
                    input_space.close();
                    input.clear();
                }
            },
            command = rx.recv(), if controls_open => match command {
                Some(Control::Input(bytes)) => {
                    if !input_space.is_closed() {
                        input.push_back(bytes);
                    }
                }
                Some(Control::Resize(size, reply)) => {
                    let result = termios::tcsetwinsize(master.get_ref(), size)
                        .map(|()| { state.size = size; })
                        .map_err(|err| ControlError::Resize(err.into()));
                    let _ = reply.send(result);
                }
                Some(Control::Close(reply)) => {
                    if let Some(at) = state.close(pid, &input_space, &mut input) {
                        kill_at = Some(at);
                    }
                    let _ = reply.send(());
                }
                Some(Control::Snapshot(sink, reply)) => {
                    state.refresh_geometry(&master);
                    state.subscribe(sink, reply);
                }
                Some(Control::Barrier { token, commit, reply }) => {
                    let live = if state.closing {
                        false
                    } else {
                        match child.try_wait() {
                            Ok(None) => true,
                            Ok(Some(status)) => {
                                let _ = reply.send(Err(ControlError::NotLive));
                                break Ok(status);
                            }
                            Err(error) => {
                                let _ = reply.send(Err(ControlError::NotLive));
                                break Err(error);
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
                    if let Some(at) = state.close(pid, &input_space, &mut input) {
                        kill_at = Some(at);
                    }
                }
            },
            () = wait_until(kill_at) => {
                kill_at = None;
                if process::kill_process_group(pid, Signal::KILL).is_err() {
                    let _ = child.start_kill();
                }
            }
        }
    };
    input_space.close();
    drop(input);
    // Read without waiting for readiness after wait(): bytes may already be buffered even
    // though the child is gone. Bound the work if a descendant still writes to the slave.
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
        Ok(status) => exit_of(status),
        Err(_) => SessionExit {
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
mod tests {
    use super::*;
    use std::{
        fs,
        os::unix::fs::PermissionsExt,
        sync::atomic::{AtomicU64, Ordering},
    };
    use tokio::time::{advance, timeout};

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
            let shell = fixture.0.join("shell");
            fs::write(
                &shell,
                format!("#!/bin/sh\n[ \"$#\" = 1 ] && [ \"$1\" = -l ] || exit 99\n{script}\n"),
            )
            .unwrap();
            fs::set_permissions(shell, fs::Permissions::from_mode(0o700)).unwrap();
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
        let (tx, rx) = mpsc::channel(256);
        let (rejected, rejection) = oneshot::channel();
        (
            SessionSink::new(
                move |event| tx.try_send(event).is_ok(),
                move || {
                    let _ = rejected.send(());
                },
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
        session.control.input(b"second\n".to_vec()).await.unwrap();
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
        session.control.input(b"go\n".to_vec()).await.unwrap();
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
        );
        let session = start(fixture.options(), Some(sink)).unwrap();
        timeout(Duration::from_secs(5), rejection)
            .await
            .unwrap()
            .unwrap();
        session.control.input(b"go\n".to_vec()).await.unwrap();
        let (sink, mut rx, _rejected) = receiver();
        let snapshot = session.control.snapshot(Some(sink)).await.unwrap();
        let mut bytes = replay(&snapshot);
        if snapshot.exit.is_none() {
            bytes.extend(collect_exit(&mut rx).await.0);
        }
        assert_eq!(bytes, b"ready\r\ntail\r\n");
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
        session.control.input(first.clone()).await.unwrap();
        session.control.input(second.clone()).await.unwrap();
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert_eq!(exit.code, Some(0));
        assert_eq!(bytes, [first, second].concat());
    }

    #[tokio::test]
    async fn stalled_input_does_not_block_control_or_pty_output() {
        let fixture = Fixture::new(
            "/usr/bin/stty -echo; trap 'printf HUP; exit 0' HUP; printf READY; while :; do :; done",
        );
        let (sink, mut rx, _rejected) = receiver();
        let session = start(fixture.options(), Some(sink)).unwrap();
        output_until(&mut rx, b"READY").await;
        session
            .control
            .input(vec![b'x'; INPUT_BYTES])
            .await
            .unwrap();
        let mut blocked = Box::pin(session.control.input(vec![b'y']));
        assert!(matches!(
            std::future::poll_fn(|cx| {
                use std::{future::Future, task::Poll};
                Poll::Ready(blocked.as_mut().poll(cx))
            })
            .await,
            std::task::Poll::Pending
        ));
        session.control.close().await.unwrap();
        assert!(matches!(blocked.await, Err(ControlError::Closed)));
        let (bytes, exit) = collect_exit(&mut rx).await;
        assert!(bytes.ends_with(b"HUP"));
        assert_eq!(exit.code, Some(0));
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
        assert_eq!(
            termios::tcgetsid(master.get_ref()).unwrap().as_raw_pid() as u32,
            child.id()
        );
        reap_failed_spawn(master.get_ref());
        assert_eq!(
            child.try_wait().unwrap_err().raw_os_error(),
            Some(Errno::CHILD.raw_os_error())
        );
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

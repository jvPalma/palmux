//! Coordinates the authenticated peer, PTY inventory, and host lifetime.

mod connection;
mod run_files;
mod session;

use std::{
    collections::{HashMap, VecDeque},
    env, fmt, future,
    io::{self, Write},
    mem,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use anyhow::{Context, Result, bail};
use palmux_pty_host::{proto, scan};
use tokio::{
    net::{UnixListener, UnixStream},
    signal::unix::{Signal, SignalKind, signal},
    sync::Notify,
    task::JoinSet,
    time::{Instant, sleep_until, timeout},
};

use connection::{FrameReader, FrameWriter, Outbox};
use proto::{
    ExitStatus, Frame, FrameError, FrameKind, Gen, HostMsg, HostSession, MAX_RING_CHUNK, Owner,
    PTY_HOST_PROTOCOL, RenameFailure, ServerMsg, SessionId, SessionKey,
};
use run_files::RunFiles;
use session::{ControlError, SessionControl, SessionEvent, SessionExit, SessionSink, SpawnOptions};

const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const HELLO_TIMEOUT: Duration = Duration::from_secs(2);
const ACCEPT_RETRY: Duration = Duration::from_millis(100);
const MAX_PRE_AUTH: usize = 8;
// Includes the active writer and any superseded writers finishing their final frame.
const MAX_WRITERS: usize = 8;
const MAX_RESTORE_PAIRS: usize = 256;
const MIN_RESTORE_BUDGET: usize = 64 * 1024 * 1024;
const RENAME_BARRIER: u64 = 0;

struct Args {
    port: u16,
    config_dir: PathBuf,
    scrollback_bytes: usize,
    protocol: u32,
}

impl Args {
    fn parse() -> Result<Self> {
        let mut args = env::args_os().skip(1);
        let mut port = None;
        let mut config_dir = None;
        let mut scrollback_bytes = None;
        #[cfg(feature = "test-hooks")]
        let mut protocol_override = None;
        while let Some(flag) = args.next() {
            let value = args.next().context("missing argument value")?;
            match flag.to_str() {
                Some("--port") if port.is_none() => {
                    port = value.to_str().and_then(|v| v.parse::<u16>().ok());
                    if port.is_none() || port == Some(0) {
                        bail!("--port must be a nonzero u16");
                    }
                }
                Some("--config-dir") if config_dir.is_none() => {
                    let path = PathBuf::from(value);
                    if !path.is_absolute() {
                        bail!("--config-dir must be absolute");
                    }
                    config_dir = Some(path);
                }
                Some("--scrollback-bytes") if scrollback_bytes.is_none() => {
                    scrollback_bytes = value.to_str().and_then(|v| v.parse::<usize>().ok());
                    if scrollback_bytes.is_none() {
                        bail!("--scrollback-bytes must be a nonnegative byte count");
                    }
                }
                #[cfg(feature = "test-hooks")]
                Some("--protocol-override") if protocol_override.is_none() => {
                    protocol_override = value.to_str().and_then(|v| v.parse::<u32>().ok());
                    if protocol_override.is_none() {
                        bail!("--protocol-override must be a u32");
                    }
                }
                _ => bail!("unknown or duplicate argument"),
            }
        }
        #[cfg(feature = "test-hooks")]
        let protocol = protocol_override.unwrap_or(PTY_HOST_PROTOCOL);
        #[cfg(not(feature = "test-hooks"))]
        let protocol = PTY_HOST_PROTOCOL;
        Ok(Self {
            port: port.context("missing --port")?,
            config_dir: config_dir.context("missing --config-dir")?,
            scrollback_bytes: scrollback_bytes.context("missing --scrollback-bytes")?,
            protocol,
        })
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = Args::parse()?;
    let mut sigterm = signal(SignalKind::terminate()).context("listen for SIGTERM")?;
    let (listener, run_files) = RunFiles::bind(&args.config_dir, args.port)?;
    let mut host = Host::new(args.protocol, args.scrollback_bytes);
    let (result, shutdown_peer) = host.serve(&listener, run_files.token(), &mut sigterm).await;
    drop(listener);
    host.close_sessions().await;
    // Do not deliberately give the shutdown requester EOF while the old host
    // still owns the public run files.
    drop(run_files);
    drop(shutdown_peer);
    drop(host);
    result
}

#[derive(Default)]
struct Idle {
    deadline: Option<Instant>,
}

impl Idle {
    fn update(&mut self, busy: bool) {
        if busy {
            self.deadline = None;
        } else {
            self.deadline
                .get_or_insert_with(|| Instant::now() + IDLE_TIMEOUT);
        }
    }

    async fn expired(&self) {
        at(self.deadline).await;
    }
}

#[derive(Default)]
struct Liveness {
    live: AtomicUsize,
    changed: Notify,
}

impl Liveness {
    fn any(&self) -> bool {
        self.live.load(Ordering::Relaxed) != 0
    }
}

struct InventoryEntry {
    generation: Gen,
    pid: u32,
    control: SessionControl,
    exited: Arc<AtomicBool>,
    // Only the coordinator can request a barrier. The actor fills this slot
    // at a successful rename decision and its ordered sink spends it immediately.
    rename: Arc<Mutex<Option<SessionId>>>,
}

async fn at(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => future::pending().await,
    }
}

async fn accept(listener: &UnixListener) -> io::Result<UnixStream> {
    let (stream, _) = listener.accept().await?;
    #[cfg(test)]
    if coordinator_tests::FAIL_ACCEPT.replace(false) {
        return Err(rustix::io::Errno::MFILE.into());
    }
    Ok(stream)
}

impl InventoryEntry {
    fn sink(&self, key: SessionKey, outbox: Outbox, life: &Arc<Liveness>) -> SessionSink {
        make_sink(key, outbox, life, &self.exited, &self.rename)
    }
}

fn make_sink(
    mut key: SessionKey,
    outbox: Outbox,
    life: &Arc<Liveness>,
    exited: &Arc<AtomicBool>,
    rename: &Arc<Mutex<Option<SessionId>>>,
) -> SessionSink {
    let paused = outbox.paused();
    let mut route = Some(outbox);
    let life = Arc::clone(life);
    let exited = Arc::clone(exited);
    let rename = Arc::clone(rename);
    // This sink also observes exit when there is no peer. On delivery failure
    // retire only the outbound route; keep observing until the actor exits.
    SessionSink::new(
        move |event| {
            match event {
                SessionEvent::Output(bytes) => forward(&mut route, || {
                    proto::encode_data(FrameKind::Live, &key, &bytes)
                }),
                SessionEvent::Title(title) => forward(&mut route, || {
                    proto::encode_host(&HostMsg::Title {
                        key: key.clone(),
                        title,
                    })
                }),
                SessionEvent::Exit(status) => {
                    exited.store(true, Ordering::Relaxed);
                    life.live.fetch_sub(1, Ordering::Relaxed);
                    life.changed.notify_one();
                    forward(&mut route, || {
                        proto::encode_host(&HostMsg::Exit {
                            key: key.clone(),
                            status: exit_status(status),
                        })
                    });
                }
                SessionEvent::Barrier(token) => {
                    debug_assert_eq!(token, RENAME_BARRIER);
                    let new_id = rename
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner)
                        .take();
                    if let Some(new_id) = new_id {
                        forward(&mut route, || {
                            proto::encode_host(&HostMsg::Renamed {
                                key: key.clone(),
                                new_id: new_id.clone(),
                            })
                        });
                        key.id = new_id;
                    }
                }
            }
            true
        },
        || {},
        paused,
    )
}

fn forward(route: &mut Option<Outbox>, encode: impl FnOnce() -> Result<Vec<u8>, FrameError>) {
    if let Some(outbox) = route
        && !enqueue(outbox, encode())
    {
        *route = None;
    }
}

fn enqueue(outbox: &Outbox, wire: Result<Vec<u8>, FrameError>) -> bool {
    match wire {
        Ok(wire) => outbox.try_enqueue(wire).is_ok(),
        Err(_) => {
            outbox.close();
            false
        }
    }
}

fn report(message: fmt::Arguments<'_>) {
    let _ = writeln!(io::stderr(), "palmux-pty-host: {message}");
}

fn exit_status(status: SessionExit) -> ExitStatus {
    // The actor reports neither field only if waiting for the child failed.
    // Report failure rather than emitting an exit object the peer cannot decode.
    if let Some(code) = status.code {
        ExitStatus::from_code(code)
    } else {
        status
            .signal
            .and_then(|signal| ExitStatus::from_signal(signal).ok())
            .unwrap_or_else(|| ExitStatus::from_code(1))
    }
}

struct Candidate {
    reader: FrameReader,
    writer: FrameWriter,
    outbox: Outbox,
    compatible: bool,
    owner: Option<Owner>,
    reconnect: bool,
}

impl Candidate {
    async fn authenticate(stream: UnixStream, token: Arc<str>, protocol: u32) -> Option<Self> {
        let (mut reader, writer, outbox) = connection::split(stream);
        let frame = timeout(HELLO_TIMEOUT, reader.next_frame())
            .await
            .ok()?
            .ok()??;
        if frame.kind != FrameKind::Control {
            return None;
        }
        let ServerMsg::Hello {
            token: supplied,
            protocol: offered,
            owner,
            reconnect,
        } = proto::decode_server(&frame.payload).ok()?
        else {
            return None;
        };
        if supplied != *token {
            return None;
        }
        Some(Self {
            reader,
            writer,
            outbox,
            compatible: offered.as_f64() == Some(f64::from(protocol)),
            owner,
            reconnect: reconnect == Some(true),
        })
    }
}

struct Active {
    reader: FrameReader,
    outbox: Outbox,
    compatible: bool,
    restore: RestoreStaging,
}

impl Active {
    /// `None` once the peer is gone.
    async fn next_frame(&mut self) -> Option<Frame> {
        tokio::select! {
            biased;
            () = self.outbox.cancelled() => None,
            frame = self.reader.next_frame() => frame.ok().flatten(),
        }
    }

    fn send(&self, msg: HostMsg) {
        enqueue(&self.outbox, proto::encode_host(&msg));
    }
}

async fn peer_frame(active: &mut Option<Active>) -> Option<Frame> {
    match active {
        Some(active) => active.next_frame().await,
        None => future::pending().await,
    }
}

struct RestoreStaging {
    pairs: HashMap<SessionKey, Vec<u8>>,
    allocated: usize,
    budget: usize,
}

impl RestoreStaging {
    fn new(scrollback_bytes: usize) -> Self {
        Self {
            pairs: HashMap::new(),
            allocated: 0,
            budget: MIN_RESTORE_BUDGET.max(scrollback_bytes.saturating_mul(4)),
        }
    }

    fn push(&mut self, key: SessionKey, raw: &[u8]) -> bool {
        if raw.is_empty() {
            return true;
        }
        if self.pairs.len() == MAX_RESTORE_PAIRS && !self.pairs.contains_key(&key) {
            return false;
        }
        let bytes = self.pairs.entry(key).or_default();
        let needed = bytes.len().saturating_add(raw.len());
        let available = self.budget - self.allocated + bytes.capacity();
        if needed > available {
            return false;
        }
        if needed > bytes.capacity() {
            let old = bytes.capacity();
            let target = needed.max(old.saturating_mul(2)).min(available);
            if bytes.try_reserve_exact(target - bytes.len()).is_err() {
                return false;
            }
            self.allocated += bytes.capacity() - old;
            if self.allocated > self.budget {
                return false;
            }
        }
        bytes.extend_from_slice(raw);
        true
    }

    fn take(&mut self, key: &SessionKey) -> Vec<u8> {
        let bytes = self.pairs.remove(key).unwrap_or_default();
        self.allocated -= bytes.capacity();
        bytes
    }
}

type Ring = VecDeque<Arc<[u8]>>;

struct Replay {
    welcome: HostMsg,
    rings: Vec<(SessionKey, Ring)>,
    compatible: bool,
}

impl Replay {
    fn frames(self) -> impl Iterator<Item = Result<Vec<u8>, FrameError>> {
        std::iter::once_with(move || proto::encode_host(&self.welcome))
            .chain(
                self.rings
                    .into_iter()
                    .flat_map(|(key, ring)| ring_frames(key, ring)),
            )
            .chain(
                self.compatible
                    .then_some(HostMsg::Ready)
                    .into_iter()
                    .map(|msg| proto::encode_host(&msg)),
            )
    }
}

fn ring_frames(
    key: SessionKey,
    mut ring: Ring,
) -> impl Iterator<Item = Result<Vec<u8>, FrameError>> {
    let mut offset = 0;
    let mut end_sent = false;
    std::iter::from_fn(move || {
        if let Some(chunk) = ring.front() {
            let end = offset + (chunk.len() - offset).min(MAX_RING_CHUNK);
            let wire = proto::encode_data(FrameKind::Ring, &key, &chunk[offset..end]);
            if end == chunk.len() {
                ring.pop_front();
                offset = 0;
            } else {
                offset = end;
            }
            Some(wire)
        } else if !std::mem::replace(&mut end_sent, true) {
            Some(proto::encode_host(&HostMsg::RingEnd { key: key.clone() }))
        } else {
            None
        }
    })
}

struct Host {
    inventory: HashMap<SessionId, InventoryEntry>,
    life: Arc<Liveness>,
    protocol: u32,
    scrollback_bytes: usize,
    /// The server that last got the connection; it outlives the connection itself.
    /// `None` until a first server takes the host, `Some(None)` for one that named no owner.
    owner: Option<Option<Owner>>,
    writers: JoinSet<()>,
}

impl Host {
    fn new(protocol: u32, scrollback_bytes: usize) -> Self {
        Self {
            inventory: HashMap::new(),
            life: Arc::default(),
            protocol,
            scrollback_bytes,
            owner: None,
            writers: JoinSet::new(),
        }
    }

    async fn serve(
        &mut self,
        listener: &UnixListener,
        token: &str,
        sigterm: &mut Signal,
    ) -> (Result<()>, Option<FrameReader>) {
        let token: Arc<str> = token.into();
        let mut authenticating = JoinSet::new();
        let mut active = None;
        let mut idle = Idle::default();
        let mut accept_retry = None;
        let mut accept_failing = false;
        let result = loop {
            // An unacknowledged exit counts: its shell would otherwise come back from the
            // server's tab list when it ended while no server was there.
            idle.update(active.is_some() || !self.inventory.is_empty());
            tokio::select! {
                _ = sigterm.recv() => break Ok(()),
                () = idle.expired() => break Ok(()),
                _ = self.writers.join_next(), if !self.writers.is_empty() => {},
                candidate = authenticating.join_next(),
                    if !authenticating.is_empty() && self.writers.len() < MAX_WRITERS =>
                {
                    if let Some(Ok(Some(candidate))) = candidate {
                        if self.displaced(&candidate) {
                            self.refuse(candidate);
                        } else {
                            self.owner = Some(candidate.owner.clone());
                            if let Some(old) = active.take() {
                                // Access to the old reader/staging is revoked here, before
                                // awaiting snapshots. Drop leaves supersede to the writer.
                                old.outbox.supersede();
                            }
                            active = tokio::select! {
                                _ = sigterm.recv() => break Ok(()),
                                peer = self.activate(candidate) => peer,
                            };
                        }
                    }
                }
                stream = accept(listener),
                    if accept_retry.is_none() && authenticating.len() < MAX_PRE_AUTH =>
                {
                    match stream {
                        Ok(stream) => {
                            accept_failing = false;
                            authenticating.spawn(Candidate::authenticate(stream, Arc::clone(&token), self.protocol));
                        }
                        // The shells outlive any failure to take a peer: try again later.
                        Err(error) => {
                            if !mem::replace(&mut accept_failing, true) {
                                report(format_args!("accept PTY host peer: {error}"));
                            }
                            accept_retry = Some(Instant::now() + ACCEPT_RETRY);
                        }
                    }
                }
                () = at(accept_retry) => accept_retry = None,
                frame = peer_frame(&mut active) => {
                    if let (Some(frame), Some(peer)) = (frame, &mut active) {
                        if self.dispatch(peer, frame).await {
                            break Ok(());
                        }
                    } else {
                        active = None;
                    }
                }
            }
        };
        // Preserve the requesting socket through shell escalation and run-file
        // cleanup. Its reader is no longer polled, so no more requests can run.
        (result, active.map(|peer| peer.reader))
    }

    /// A server that reconnects after another one got the host.
    fn displaced(&self, candidate: &Candidate) -> bool {
        candidate.reconnect
            && candidate.owner.is_some()
            && self
                .owner
                .as_ref()
                .is_some_and(|owner| *owner != candidate.owner)
    }

    fn refuse(&mut self, candidate: Candidate) {
        let Candidate { writer, outbox, .. } = candidate;
        outbox.supersede();
        self.writers.spawn(async move {
            let _ = writer.run(std::iter::empty()).await;
        });
    }

    async fn activate(&mut self, candidate: Candidate) -> Option<Active> {
        let Candidate {
            reader,
            writer,
            outbox,
            compatible,
            ..
        } = candidate;
        let mut sessions = Vec::new();
        let mut rings = Vec::new();
        if compatible {
            for (id, entry) in &self.inventory {
                let key = SessionKey {
                    id: id.clone(),
                    generation: entry.generation.clone(),
                };
                let sink = entry.sink(key.clone(), outbox.clone(), &self.life);
                let state = entry.control.snapshot(Some(sink)).await.ok()?;
                sessions.push(HostSession {
                    key: key.clone(),
                    pid: entry.pid,
                    cols: state.cols,
                    rows: state.rows,
                    ring_bytes: state.ring_bytes,
                    trimmed: state.trimmed,
                    modes: state.modes,
                    title: state.title,
                    closing: state.closing,
                    exit: state.exit.map(exit_status),
                });
                rings.push((key, state.ring));
            }
        }
        let replay = Replay {
            welcome: HostMsg::Welcome {
                protocol: self.protocol.into(),
                scrollback_bytes: Some(self.scrollback_bytes),
                sessions,
            },
            rings,
            compatible,
        };
        self.writers.spawn(async move {
            let _ = writer.run(replay.frames()).await;
        });
        Some(Active {
            reader,
            outbox,
            compatible,
            restore: RestoreStaging::new(self.scrollback_bytes),
        })
    }

    fn entry(&self, key: &SessionKey) -> Option<&InventoryEntry> {
        self.inventory
            .get(&key.id)
            .filter(|entry| entry.generation == key.generation)
    }

    /// Returns true only for an authenticated shutdown request.
    async fn dispatch(&mut self, peer: &mut Active, frame: Frame) -> bool {
        if frame.kind != FrameKind::Control {
            if peer.compatible && self.data(peer, &frame).is_err() {
                peer.outbox.close();
            }
            return false;
        }
        let msg = match proto::decode_server(&frame.payload) {
            Ok(msg) => msg,
            Err(error) => {
                match &error {
                    // The pair is known, so this fails one spawn and not the connection that
                    // every terminal shares. Its chunks are spent, as for any refused spawn.
                    FrameError::ControlInRestoreCommand(key) => {
                        if peer.compatible {
                            peer.restore.take(key);
                            peer.send(HostMsg::SpawnFailed {
                                key: key.clone(),
                                error: error.to_string(),
                            });
                        }
                    }
                    _ => peer.outbox.close(),
                }
                return false;
            }
        };
        if matches!(msg, ServerMsg::Shutdown) {
            return true;
        }
        if !peer.compatible {
            return false;
        }
        match msg {
            ServerMsg::Hello { .. } => peer.outbox.close(),
            ServerMsg::Spawn {
                key,
                shell,
                cwd,
                env,
                cols,
                rows,
                restore_ring_bytes,
                restore_command,
            } => {
                let restore_ring = peer.restore.take(&key);
                let result = if restore_ring.len() != restore_ring_bytes {
                    Err("restore ring byte count mismatch".into())
                } else {
                    self.spawn(
                        peer,
                        &key,
                        SpawnOptions {
                            shell: shell.into(),
                            cwd: cwd.into(),
                            env,
                            cols,
                            rows,
                            restore_ring,
                            ring_capacity: self.scrollback_bytes,
                            restore_command,
                        },
                    )
                };
                peer.send(match result {
                    Ok((pid, cwd_fallback)) => HostMsg::Spawned {
                        key,
                        pid,
                        cwd_fallback,
                    },
                    Err(error) => HostMsg::SpawnFailed { key, error },
                });
            }
            ServerMsg::Resize { key, cols, rows } => {
                if let Some(entry) = self.entry(&key) {
                    let _ = entry.control.resize(cols, rows).await;
                }
            }
            ServerMsg::Close { key } => {
                if let Some(entry) = self.entry(&key) {
                    let _ = entry.control.close().await;
                }
            }
            ServerMsg::Forget { key } => {
                if self
                    .entry(&key)
                    .is_some_and(|entry| entry.exited.load(Ordering::Relaxed))
                {
                    self.inventory.remove(&key.id);
                }
            }
            ServerMsg::Rename { key, new_id } => {
                if let Err(error) = self.rename(&key, &new_id).await {
                    peer.send(HostMsg::RenameFailed { key, new_id, error });
                }
            }
            ServerMsg::Shutdown => return true,
        }
        false
    }

    fn data(&self, peer: &mut Active, frame: &Frame) -> Result<(), FrameError> {
        let (key, raw) = proto::decode_data(frame.kind, &frame.payload)?;
        match frame.kind {
            FrameKind::Ring => {
                if !peer.restore.push(key, raw) {
                    peer.outbox.close();
                }
            }
            FrameKind::Live => {
                if let Some(entry) = self.entry(&key)
                    && let Err(ControlError::InputDropped { first: true }) =
                        entry.control.input(raw.to_vec())
                {
                    report(format_args!(
                        "input dropped: session {} is not reading",
                        key.id.as_str()
                    ));
                }
            }
            FrameKind::Control => return Err(FrameError::NotData),
        }
        Ok(())
    }

    fn spawn(
        &mut self,
        peer: &Active,
        key: &SessionKey,
        options: SpawnOptions,
    ) -> Result<(u32, bool), String> {
        if self.inventory.contains_key(&key.id) {
            return Err("id in use".into());
        }
        let exited = Arc::new(AtomicBool::new(false));
        let rename = Arc::new(Mutex::new(None));
        let sink = make_sink(
            key.clone(),
            peer.outbox.clone(),
            &self.life,
            &exited,
            &rename,
        );
        // Start does not yield. On this runtime, the InventoryEntry and the
        // spawned reply are both installed before the actor can emit output.
        let started = session::start(options, Some(sink)).map_err(|error| error.to_string())?;
        self.life.live.fetch_add(1, Ordering::Relaxed);
        self.inventory.insert(
            key.id.clone(),
            InventoryEntry {
                generation: key.generation.clone(),
                pid: started.pid,
                control: started.control,
                exited,
                rename,
            },
        );
        Ok((started.pid, started.cwd_fallback))
    }

    async fn rename(&mut self, key: &SessionKey, new_id: &SessionId) -> Result<(), RenameFailure> {
        let entry = self.entry(key).ok_or(RenameFailure::SourceNotLive)?;
        // This is only a tentative reservation. The actor checks its liveness
        // before it calls the decision. No other inventory work can interleave.
        let reserved = (!self.inventory.contains_key(new_id)).then(|| new_id.clone());
        let rename = Arc::clone(&entry.rename);
        let committed = entry
            .control
            .barrier(RENAME_BARRIER, move || {
                let Some(new_id) = reserved else { return false };
                *rename
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(new_id);
                true
            })
            .await
            .map_err(|_| RenameFailure::SourceNotLive)?;
        if !committed {
            return Err(RenameFailure::IdInUse);
        }
        // The actor has re-keyed its sink, irrespective of socket delivery.
        // Move the registry entry before the coordinator polls any other peer.
        if let Some(entry) = self.inventory.remove(&key.id) {
            self.inventory.insert(new_id.clone(), entry);
        }
        Ok(())
    }

    async fn close_sessions(&self) {
        for entry in self.inventory.values() {
            if !entry.exited.load(Ordering::Relaxed) {
                let _ = entry.control.close().await;
            }
        }
        while self.life.any() {
            self.life.changed.notified().await;
        }
    }
}

#[cfg(test)]
mod coordinator_tests {
    use super::*;
    use std::{
        cell::Cell,
        fs::{self, DirBuilder},
        os::unix::fs::DirBuilderExt,
        path::Path,
    };

    use connection::{OUTPUT_HIGH_WATER, OUTPUT_STALL_MS, PEAK_CHARGE};
    use proto::FrameDecoder;
    use session::tests::{until, write_script};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        time::sleep,
    };

    // These tests and the host they drive share one runtime thread per test.
    thread_local! {
        pub(super) static FAIL_ACCEPT: Cell<bool> = const { Cell::new(false) };
    }

    const TOKEN: &str = "fixture";
    const MIB: usize = 1024 * 1024;
    /// The most one read adds to a queue: its bytes, the frame header and the session's key.
    const ONE_READ: usize = 4096 + 64;

    /// A listener for a host serving in this process, so the test owns its clock.
    struct Served {
        dir: PathBuf,
        path: PathBuf,
        listener: UnixListener,
    }

    impl Served {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = PathBuf::from(format!(
                "/tmp/pmx-serve-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            DirBuilder::new().mode(0o700).create(&dir).unwrap();
            let path = dir.join("socket");
            let listener = UnixListener::bind(&path).unwrap();
            Self {
                dir,
                path,
                listener,
            }
        }

        /// A shell that runs `body` in the fixture's directory.
        fn script(&self, name: &str, body: &str) -> String {
            let path = self.dir.join(name);
            write_script(
                &path,
                &format!("#!/bin/sh\ncd {} || exit 99\n{body}\n", self.dir.display()),
            );
            path.to_str().unwrap().to_owned()
        }
    }

    impl Drop for Served {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    struct Client {
        stream: UnixStream,
        decoder: FrameDecoder,
        frames: VecDeque<Frame>,
    }

    impl Client {
        async fn hello(path: &Path, reconnect: bool) -> Self {
            let mut client = Self {
                stream: UnixStream::connect(path).await.unwrap(),
                decoder: FrameDecoder::default(),
                frames: VecDeque::new(),
            };
            let hello = ServerMsg::Hello {
                token: TOKEN.into(),
                protocol: PTY_HOST_PROTOCOL.into(),
                owner: Some(Owner::new("0123456789abcdef").unwrap()),
                reconnect: Some(reconnect),
            };
            // A host that already dropped the connection shows as EOF on the next read.
            let _ = client
                .stream
                .write_all(&proto::encode_server(&hello).unwrap())
                .await;
            client
        }

        /// A child that another test forks holds a copy of the descriptor until it execs, so
        /// dropping the stream alone may not reach the host while the clock is paused.
        async fn hang_up(mut self) {
            self.stream.shutdown().await.unwrap();
        }

        async fn send(&mut self, msg: &ServerMsg) {
            let wire = proto::encode_server(msg).unwrap();
            self.stream.write_all(&wire).await.unwrap();
        }

        async fn input(&mut self, key: &SessionKey, raw: &[u8]) {
            let wire = proto::encode_data(FrameKind::Live, key, raw).unwrap();
            self.stream.write_all(&wire).await.unwrap();
        }

        /// The next control message, skipping terminal data; `None` once the host hung up.
        async fn next(&mut self) -> Option<HostMsg> {
            loop {
                let frame = self.frame().await?;
                if frame.kind == FrameKind::Control {
                    return Some(proto::decode_host(&frame.payload).unwrap());
                }
            }
        }

        /// The next frame of any kind; `None` once the host hung up.
        async fn frame(&mut self) -> Option<Frame> {
            let mut buf = [0; 8192];
            loop {
                if let Some(frame) = self.frames.pop_front() {
                    return Some(frame);
                }
                match self.stream.read(&mut buf).await {
                    Ok(0) | Err(_) => return None,
                    Ok(n) => self.frames.extend(self.decoder.push(&buf[..n]).unwrap()),
                }
            }
        }

        async fn welcome(&mut self) -> Vec<HostSession> {
            let Some(HostMsg::Welcome { sessions, .. }) = self.next().await else {
                panic!("expected welcome");
            };
            loop {
                match self.next().await {
                    Some(HostMsg::RingEnd { .. }) => {}
                    Some(HostMsg::Ready) => return sessions,
                    other => panic!("unexpected replay frame: {other:?}"),
                }
            }
        }

        async fn spawn(&mut self, key: &SessionKey, shell: &str) {
            self.send(&ServerMsg::Spawn {
                key: key.clone(),
                shell: shell.into(),
                cwd: "/".into(),
                env: Default::default(),
                cols: 80,
                rows: 24,
                restore_ring_bytes: 0,
                restore_command: None,
            })
            .await;
            assert!(matches!(self.next().await, Some(HostMsg::Spawned { .. })));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn an_unacknowledged_exit_keeps_the_host_until_it_is_forgotten() {
        let run = Served::new();
        let mut host = Host::new(PTY_HOST_PROTOCOL, 1024);
        // A signal nothing sends, in place of SIGTERM.
        let mut quiet = signal(SignalKind::user_defined2()).unwrap();
        let serve = host.serve(&run.listener, TOKEN, &mut quiet);
        tokio::pin!(serve);
        let last_shell_ends_while_the_server_is_down = async {
            let session = key("1", "0000000a");
            let mut client = Client::hello(&run.path, false).await;
            client.welcome().await;
            client.spawn(&session, "/bin/true").await;
            assert!(matches!(client.next().await, Some(HostMsg::Exit { .. })));
            client.hang_up().await;
            sleep(2 * IDLE_TIMEOUT).await;
            let mut client = Client::hello(&run.path, true).await;
            assert_eq!(client.welcome().await.len(), 1);
            client.send(&ServerMsg::Forget { key: session }).await;
            client.hang_up().await;
        };
        tokio::select! {
            _ = &mut serve => panic!("the host left with an exit unacknowledged"),
            () = last_shell_ends_while_the_server_is_down => {}
        }
        let forgotten = Instant::now();
        let (result, _) = timeout(2 * IDLE_TIMEOUT, serve).await.expect("host stayed");
        result.unwrap();
        assert_eq!(Instant::now() - forgotten, IDLE_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_accept_ends_no_session_and_a_later_connection_is_served() {
        let run = Served::new();
        let mut host = Host::new(PTY_HOST_PROTOCOL, 1024);
        let mut quiet = signal(SignalKind::user_defined2()).unwrap();
        {
            let serve = host.serve(&run.listener, TOKEN, &mut quiet);
            tokio::pin!(serve);
            let scenario = async {
                let mut first = Client::hello(&run.path, false).await;
                first.welcome().await;
                first.spawn(&key("1", "0000000a"), "/bin/sh").await;
                FAIL_ACCEPT.set(true);
                let failed = Instant::now();
                let mut refused = Client::hello(&run.path, true).await;
                assert_eq!(refused.next().await, None);
                let mut second = Client::hello(&run.path, true).await;
                let sessions = second.welcome().await;
                assert_eq!(Instant::now() - failed, Duration::from_millis(100));
                assert!(!sessions[0].closing && sessions[0].exit.is_none());
            };
            tokio::select! {
                _ = &mut serve => panic!("a failed accept ended the host"),
                () = scenario => {}
            }
        }
        host.close_sessions().await;
    }

    /// Lines of 16 bytes, no two the same.
    fn numbered(bytes: usize) -> Vec<u8> {
        let mut text = Vec::with_capacity(bytes);
        for n in 0..bytes / 16 {
            writeln!(text, "{n:015}").unwrap();
        }
        text
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_reader_gets_every_byte_while_another_session_keeps_answering() {
        let run = Served::new();
        let output = numbered(64 * MIB);
        fs::write(run.dir.join("output"), &output).unwrap();
        let flood_shell = run.script("flood", "/usr/bin/stty raw -echo; exec /bin/cat output");
        let echo_shell = run.script(
            "echo",
            r#"/usr/bin/stty -echo; while read -r line; do printf '<%s>' "$line"; done"#,
        );
        let mut host = Host::new(PTY_HOST_PROTOCOL, 1024);
        let mut quiet = signal(SignalKind::user_defined2()).unwrap();
        {
            let serve = host.serve(&run.listener, TOKEN, &mut quiet);
            tokio::pin!(serve);
            let scenario = async {
                let (flood, echo) = (key("flood", "0000000a"), key("echo", "0000000b"));
                let mut client = Client::hello(&run.path, false).await;
                client.welcome().await;
                client.spawn(&echo, &echo_shell).await;
                client.spawn(&flood, &flood_shell).await;
                client.input(&echo, b"ping\n").await;
                let (mut received, mut rested, mut answers) = (0, 0, 0);
                loop {
                    let frame = client.frame().await.expect("a slow reader was cut off");
                    if frame.kind == FrameKind::Control {
                        break;
                    }
                    let (from, bytes) = proto::decode_data(frame.kind, &frame.payload).unwrap();
                    if from == echo {
                        if bytes.contains(&b'>') {
                            answers += 1;
                            client.input(&echo, b"ping\n").await;
                        }
                        continue;
                    }
                    assert!(
                        output[received..].starts_with(bytes),
                        "bytes lost or out of order after {received}"
                    );
                    received += bytes.len();
                    if received - rested >= MIB {
                        rested = received;
                        sleep(Duration::from_millis(OUTPUT_STALL_MS - 1000)).await;
                    }
                }
                assert_eq!(received, output.len());
                assert!(
                    answers >= 2,
                    "the other session was answered {answers} times"
                );
                let peak = PEAK_CHARGE.get();
                assert!(
                    (OUTPUT_HIGH_WATER + 1..=OUTPUT_HIGH_WATER + ONE_READ).contains(&peak),
                    "{peak}"
                );
                client.input(&echo, b"last\n").await;
                loop {
                    let frame = client.frame().await.unwrap();
                    let (_, bytes) = proto::decode_data(frame.kind, &frame.payload).unwrap();
                    if bytes.windows(6).any(|window| window == b"<last>") {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = &mut serve => panic!("the host left"),
                () = scenario => {}
            }
        }
        host.close_sessions().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_reader_that_stops_is_cut_off_and_its_session_prints_on_into_the_ring() {
        let run = Served::new();
        let output = numbered(6 * MIB);
        fs::write(run.dir.join("output"), &output).unwrap();
        let shell = run.script(
            "flood",
            "/usr/bin/stty raw -echo; /bin/cat output; : >printed; read -r line",
        );
        let printed = || run.dir.join("printed").exists();
        let mut host = Host::new(PTY_HOST_PROTOCOL, 8 * MIB);
        let mut quiet = signal(SignalKind::user_defined2()).unwrap();
        {
            let serve = host.serve(&run.listener, TOKEN, &mut quiet);
            tokio::pin!(serve);
            let scenario = async {
                let session = key("1", "0000000a");
                let mut stopped = Client::hello(&run.path, false).await;
                stopped.welcome().await;
                stopped.spawn(&session, &shell).await;
                until("queue over the mark", || {
                    PEAK_CHARGE.get() > OUTPUT_HIGH_WATER
                })
                .await;
                sleep(Duration::from_millis(OUTPUT_STALL_MS - 1)).await;
                assert!(!printed(), "a session printed past a full queue");
                sleep(Duration::from_millis(2)).await;
                until("rest of the output", printed).await;
                // Idle time passes at once here, so a connection left open fails this.
                timeout(Duration::from_secs(1), async {
                    while stopped.frame().await.is_some() {}
                })
                .await
                .expect("the stopped reader kept its connection");

                let mut resumed = Client::hello(&run.path, true).await;
                let Some(HostMsg::Welcome { sessions, .. }) = resumed.next().await else {
                    panic!("expected welcome");
                };
                assert_eq!(sessions.len(), 1);
                assert!(sessions[0].exit.is_none() && !sessions[0].trimmed);
                let mut ring = Vec::new();
                while ring.len() < output.len() {
                    let frame = resumed.frame().await.unwrap();
                    if frame.kind != FrameKind::Control {
                        let (_, bytes) = proto::decode_data(frame.kind, &frame.payload).unwrap();
                        ring.extend_from_slice(bytes);
                    }
                }
                assert!(ring == output, "the ring lost output");
            };
            tokio::select! {
                _ = &mut serve => panic!("the host left"),
                () = scenario => {}
            }
        }
        host.close_sessions().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_welcome_larger_than_the_high_mark_completes_while_every_session_prints() {
        const SESSIONS: usize = 12;
        const RING: usize = MIB / 2;
        let run = Served::new();
        let shell = run.script("flood", "exec /usr/bin/yes");
        let mut host = Host::new(PTY_HOST_PROTOCOL, RING);
        let mut quiet = signal(SignalKind::user_defined2()).unwrap();
        {
            let serve = host.serve(&run.listener, TOKEN, &mut quiet);
            tokio::pin!(serve);
            let scenario = async {
                let mut first = Client::hello(&run.path, false).await;
                first.welcome().await;
                for n in 0..SESSIONS {
                    first.spawn(&key(&n.to_string(), "0000000a"), &shell).await;
                }
                let mut printed: HashMap<SessionKey, usize> = HashMap::new();
                while printed.values().filter(|bytes| **bytes > RING).count() < SESSIONS {
                    let frame = first.frame().await.unwrap();
                    let (key, bytes) = proto::decode_data(frame.kind, &frame.payload).unwrap();
                    *printed.entry(key).or_default() += bytes.len();
                }
                // Once the host hung up, nothing more is charged to the first connection.
                first.stream.shutdown().await.unwrap();
                while first.frame().await.is_some() {}
                PEAK_CHARGE.set(0);

                let mut second = Client::hello(&run.path, true).await;
                let Some(HostMsg::Welcome { sessions, .. }) = second.next().await else {
                    panic!("expected welcome");
                };
                let advertised: usize = sessions.iter().map(|session| session.ring_bytes).sum();
                assert!(advertised > OUTPUT_HIGH_WATER, "{advertised}");
                // The unread welcome fills the socket, and live output the queue behind it.
                until("full queue", || PEAK_CHARGE.get() > OUTPUT_HIGH_WATER).await;
                let (mut replayed, mut ended) = (0, 0);
                loop {
                    let frame = second.frame().await.expect("the welcome was cut off");
                    match frame.kind {
                        FrameKind::Ring => {
                            let (_, bytes) =
                                proto::decode_data(frame.kind, &frame.payload).unwrap();
                            replayed += bytes.len();
                        }
                        FrameKind::Control => match proto::decode_host(&frame.payload).unwrap() {
                            HostMsg::RingEnd { .. } => ended += 1,
                            HostMsg::Ready => break,
                            other => panic!("unexpected replay frame: {other:?}"),
                        },
                        FrameKind::Live => panic!("live output before the end of the welcome"),
                    }
                }
                assert_eq!((replayed, ended), (advertised, SESSIONS));
                // More than the queue held, so these sessions read again.
                let mut printed: HashMap<SessionKey, usize> = HashMap::new();
                while printed.len() < SESSIONS
                    || printed.values().sum::<usize>() < 2 * OUTPUT_HIGH_WATER
                {
                    let frame = second.frame().await.expect("the connection was cut off");
                    let (key, bytes) = proto::decode_data(frame.kind, &frame.payload).unwrap();
                    *printed.entry(key).or_default() += bytes.len();
                }
                assert!(PEAK_CHARGE.get() <= OUTPUT_HIGH_WATER + ONE_READ);
            };
            tokio::select! {
                _ = &mut serve => panic!("the host left"),
                () = scenario => {}
            }
        }
        host.close_sessions().await;
    }

    fn key(id: &str, generation: &str) -> SessionKey {
        SessionKey {
            id: SessionId::new(id).unwrap(),
            generation: Gen::new(generation).unwrap(),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn idle_deadline_survives_idle_events_but_resets_after_activity() {
        let mut idle = Idle::default();
        let minute = Duration::from_secs(60);
        let second = Duration::from_secs(1);
        idle.update(false);
        let start = Instant::now();
        assert!(timeout(minute - second, idle.expired()).await.is_err());
        idle.update(false);
        assert!(timeout(2 * second, idle.expired()).await.is_ok());
        assert_eq!(Instant::now() - start, minute);

        let mut idle = Idle::default();
        idle.update(false);
        assert!(timeout(minute - second, idle.expired()).await.is_err());
        idle.update(true);
        // The original deadline passes while the host is busy.
        assert!(timeout(2 * second, idle.expired()).await.is_err());
        idle.update(false);
        let restart = Instant::now();
        assert!(timeout(minute - second, idle.expired()).await.is_err());
        assert!(timeout(2 * second, idle.expired()).await.is_ok());
        assert_eq!(Instant::now() - restart, minute);
    }

    #[tokio::test(start_paused = true)]
    async fn incomplete_hello_times_out_and_closes_the_socket() {
        use tokio::io::AsyncReadExt;

        let (mut client, stream) = UnixStream::pair().unwrap();
        let start = Instant::now();
        assert!(
            Candidate::authenticate(stream, "fixture".into(), PTY_HOST_PROTOCOL)
                .await
                .is_none()
        );
        assert_eq!(Instant::now() - start, HELLO_TIMEOUT);
        assert_eq!(client.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn an_outbound_failure_disconnects_a_peer_with_frames_waiting() {
        use tokio::io::AsyncWriteExt;

        let (mut client, stream) = UnixStream::pair().unwrap();
        let (reader, _writer, outbox) = connection::split(stream);
        let mut peer = Active {
            reader,
            outbox,
            compatible: true,
            restore: RestoreStaging::new(0),
        };
        let shutdown = proto::encode_server(&ServerMsg::Shutdown).unwrap();
        client.write_all(&shutdown).await.unwrap();
        client.write_all(&shutdown).await.unwrap();
        assert!(peer.next_frame().await.is_some());
        peer.outbox.close();
        assert!(peer.next_frame().await.is_none());
    }

    #[test]
    fn staging_bounds_all_generations_and_releases_budget_by_pair() {
        let mut staged = RestoreStaging::new(0);
        staged.budget = 8;
        let a = key("same", "0000000a");
        let b = key("same", "0000000b");
        assert!(staged.push(a.clone(), b"a_"));
        assert!(staged.push(b.clone(), b"bbbb"));
        assert!(staged.push(a.clone(), b"aa"));
        assert!(!staged.push(b.clone(), b"!"));
        assert_eq!(staged.take(&a), b"a_aa");
        assert!(staged.take(&a).is_empty());
        assert!(staged.push(b.clone(), b"!"));
        assert_eq!(staged.take(&b), b"bbbb!");
        assert_eq!(staged.allocated, 0);
    }

    #[test]
    fn staging_limits_the_number_of_pending_pairs() {
        let mut staged = RestoreStaging::new(0);
        for n in 0..MAX_RESTORE_PAIRS {
            assert!(staged.push(key("same", &format!("{n:08x}")), b"one"));
        }
        let first = key("same", "00000000");
        let overflow = key("other", "00000000");
        assert!(staged.push(first.clone(), b" two"));
        assert!(!staged.push(overflow.clone(), b"three"));
        assert_eq!(staged.take(&first), b"one two");
        assert!(staged.push(overflow, b"three"));
    }
}

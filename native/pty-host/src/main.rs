//! Coordinates the authenticated peer, PTY inventory, and host lifetime.

mod connection;
mod run_files;
mod session;

use std::{
    collections::{HashMap, VecDeque},
    env, future,
    path::PathBuf,
    pin::Pin,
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
    ExitStatus, Frame, FrameError, FrameKind, Gen, HostMsg, HostSession, MAX_RING_CHUNK,
    PTY_HOST_PROTOCOL, RenameFailure, ServerMsg, SessionId, SessionKey,
};
use run_files::RunFiles;
use session::{SessionControl, SessionEvent, SessionExit, SessionSink, SpawnOptions};

const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
const HELLO_TIMEOUT: Duration = Duration::from_secs(2);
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
    let result = host.serve(&listener, run_files.token(), &mut sigterm).await;
    drop(listener);
    host.close_sessions().await;
    // Do not deliberately give the shutdown requester EOF while the old host
    // still owns the public run files.
    drop(run_files);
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
        if let Some(deadline) = self.deadline {
            sleep_until(deadline).await;
        } else {
            future::pending::<()>().await;
        }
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

impl InventoryEntry {
    fn sink(&self, key: SessionKey, outbox: Outbox, life: &Arc<Liveness>) -> SessionSink {
        let mut key = key;
        let mut outbox = Some(outbox);
        let life = Arc::clone(life);
        let exited = Arc::clone(&self.exited);
        let rename = Arc::clone(&self.rename);
        // This is also the host's exit observer, even when there is no peer.
        // On failed delivery retire only the outbound route, not the observer.
        SessionSink::new(
            move |event| {
                match event {
                    SessionEvent::Output(bytes) => forward(
                        &mut outbox,
                        |_, key| proto::encode_data(FrameKind::Live, key, &bytes),
                        &key,
                    ),
                    SessionEvent::Title(title) => forward(
                        &mut outbox,
                        |_, key| {
                            proto::encode_host(&HostMsg::Title {
                                key: key.clone(),
                                title,
                            })
                        },
                        &key,
                    ),
                    SessionEvent::Exit(status) => {
                        exited.store(true, Ordering::Relaxed);
                        life.live.fetch_sub(1, Ordering::Relaxed);
                        life.changed.notify_one();
                        forward(
                            &mut outbox,
                            |_, key| {
                                proto::encode_host(&HostMsg::Exit {
                                    key: key.clone(),
                                    status: exit_status(status),
                                })
                            },
                            &key,
                        );
                    }
                    SessionEvent::Barrier(_) => {
                        let new_id = rename
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .take();
                        if let Some(new_id) = new_id {
                            forward(
                                &mut outbox,
                                |_, key| {
                                    proto::encode_host(&HostMsg::Renamed {
                                        key: key.clone(),
                                        new_id: new_id.clone(),
                                    })
                                },
                                &key,
                            );
                            key.id = new_id;
                        }
                    }
                }
                true
            },
            || {},
        )
    }
}

fn forward(
    route: &mut Option<Outbox>,
    encode: impl FnOnce(&Outbox, &SessionKey) -> Result<Vec<u8>, FrameError>,
    key: &SessionKey,
) {
    if let Some(outbox) = route
        && !enqueue(outbox, encode(outbox, key))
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
        })
    }
}

type PendingInput = Pin<Box<dyn Future<Output = ()>>>;

struct Active {
    reader: FrameReader,
    outbox: Outbox,
    compatible: bool,
    restore: RestoreStaging,
    input: Option<PendingInput>,
    deferred: Option<Frame>,
}

enum PeerEvent {
    Frame(Frame),
    Shutdown,
    Disconnected,
}

impl Active {
    async fn next_event(&mut self) -> PeerEvent {
        loop {
            if self.input.is_none()
                && let Some(frame) = self.deferred.take()
            {
                return PeerEvent::Frame(frame);
            }
            tokio::select! {
                biased;
                () = self.outbox.cancelled() => return PeerEvent::Disconnected,
                () = poll_input(&mut self.input), if self.input.is_some() => {
                    self.input = None;
                }
                frame = self.reader.next_frame(), if self.deferred.is_none() => {
                    let Ok(Some(frame)) = frame else { return PeerEvent::Disconnected };
                    if self.input.is_none() {
                        return PeerEvent::Frame(frame);
                    }
                    // Read at most one frame ahead of blocked input. Shutdown can
                    // bypass it; other operations retain order and socket backpressure.
                    if frame.kind == FrameKind::Control
                        && matches!(proto::decode_server(&frame.payload), Ok(ServerMsg::Shutdown))
                    {
                        return PeerEvent::Shutdown;
                    }
                    self.deferred = Some(frame);
                }
            }
        }
    }

    fn send(&self, msg: HostMsg) {
        enqueue(&self.outbox, proto::encode_host(&msg));
    }
}

async fn poll_input(input: &mut Option<PendingInput>) {
    if let Some(input) = input {
        input.await;
    }
}

async fn peer_event(active: &mut Option<Active>) -> PeerEvent {
    match active {
        Some(active) => active.next_event().await,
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
    writers: JoinSet<()>,
}

impl Host {
    fn new(protocol: u32, scrollback_bytes: usize) -> Self {
        Self {
            inventory: HashMap::new(),
            life: Arc::default(),
            protocol,
            scrollback_bytes,
            writers: JoinSet::new(),
        }
    }

    async fn serve(
        &mut self,
        listener: &UnixListener,
        token: &str,
        sigterm: &mut Signal,
    ) -> Result<()> {
        let token: Arc<str> = token.into();
        let mut authenticating = JoinSet::new();
        let mut active = None;
        let mut idle = Idle::default();
        let result = loop {
            idle.update(active.is_some() || self.life.any());
            tokio::select! {
                _ = sigterm.recv() => break Ok(()),
                () = idle.expired() => break Ok(()),
                () = self.life.changed.notified() => {},
                _ = self.writers.join_next(), if !self.writers.is_empty() => {},
                candidate = authenticating.join_next(),
                    if !authenticating.is_empty() && self.writers.len() < MAX_WRITERS =>
                {
                    if let Some(Ok(Some(candidate))) = candidate {
                        if let Some(old) = active.take() {
                            // Access to the old reader/staging is revoked here, before
                            // awaiting snapshots. Drop leaves supersede to the writer.
                            old.outbox.supersede();
                        }
                        active = self.activate(candidate).await;
                    }
                }
                stream = listener.accept(), if authenticating.len() < MAX_PRE_AUTH => {
                    match stream {
                        Ok((stream, _)) => {
                            authenticating.spawn(Candidate::authenticate(stream, Arc::clone(&token), self.protocol));
                        }
                        Err(error) => break Err(error).context("accept PTY host peer"),
                    }
                }
                event = peer_event(&mut active) => {
                    match event {
                        PeerEvent::Disconnected => { active = None; }
                        PeerEvent::Shutdown => break Ok(()),
                        PeerEvent::Frame(frame) => {
                            if let Some(peer) = &mut active
                                && self.dispatch(peer, frame).await
                            {
                                break Ok(());
                            }
                        }
                    }
                }
            }
        };
        // Preserve the requesting socket through shell escalation and run-file
        // cleanup. Its reader is no longer polled, so no more requests can run.
        self.shutdown_peer = active.map(|peer| peer.reader);
        result
    }

    async fn activate(&mut self, candidate: Candidate) -> Option<Active> {
        let Candidate {
            reader,
            writer,
            outbox,
            compatible,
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
            input: None,
            deferred: None,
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
        let Ok(msg) = proto::decode_server(&frame.payload) else {
            peer.outbox.close();
            return false;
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
                if let Some(entry) = self.entry(&key) {
                    let control = entry.control.clone();
                    let bytes = raw.to_vec();
                    peer.input = Some(Box::pin(async move {
                        let _ = control.input(bytes).await;
                    }));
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

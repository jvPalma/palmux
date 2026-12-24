//! Black-box D1 tests against a child host and its private Unix socket.

#![allow(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "Integration harness helpers fail the test when fixture setup or assertions fail"
)]

use std::{
    collections::{HashMap, VecDeque},
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read, Write},
    net::Shutdown,
    os::unix::{
        fs::{DirBuilderExt, OpenOptionsExt},
        net::UnixStream,
    },
    path::{Path, PathBuf},
    process::{self, Child, Command, Stdio},
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use palmux_pty_host::proto::{
    ExitStatus, Frame, FrameDecoder, FrameKind, Gen, HostMsg, HostSession, MAX_RING_CHUNK, Owner,
    PTY_HOST_PROTOCOL, RenameFailure, ServerMsg, SessionId, SessionKey, decode_data, decode_host,
    encode_data, encode_frame, encode_server,
};

const PORT: u16 = 45000; // Only a filename discriminator inside each private directory.
const OWNER: &str = "0123456789abcdef";
const OTHER_OWNER: &str = "fedcba9876543210";
const MIB: usize = 1024 * 1024;
const SCROLLBACK: usize = 12 * MIB;
const TIMEOUT: Duration = Duration::from_secs(8);
/// How long the host keeps a connection that takes nothing while output waits for it.
const STALL: Duration = Duration::from_secs(5);
const POLL: Duration = Duration::from_millis(10);

fn deadline() -> Instant {
    Instant::now() + TIMEOUT
}

fn until(end: Instant, what: &str, mut check: impl FnMut() -> bool) {
    while !check() {
        assert!(Instant::now() < end, "timed out waiting for {what}");
        thread::sleep(POLL);
    }
}

struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = PathBuf::from(format!(
            "/tmp/pmx-host-{}-{nonce}-{}",
            process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Host {
    child: Child,
    dir: Scratch,
    socket: PathBuf,
    token: String,
}

impl Host {
    fn start() -> Self {
        let dir = Scratch::new();
        let child = Command::new(env!("CARGO_BIN_EXE_palmux-pty-host"))
            .args(["--port", &PORT.to_string(), "--config-dir"])
            .arg(&dir.0)
            .args(["--scrollback-bytes", &SCROLLBACK.to_string()])
            .current_dir(&dir.0)
            .env_clear()
            .env("HOME", &dir.0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(File::create(dir.0.join("stderr")).unwrap())
            .spawn()
            .expect("start fixture host");
        let run = dir.0.join("run");
        let mut host = Self {
            child,
            dir,
            socket: run.join(format!("pty-host-{PORT}.sock")),
            token: String::new(),
        };
        let token_path = run.join(format!("pty-host-{PORT}.token"));
        // Construct the guard before waiting, so even a failed startup is reaped.
        let end = deadline();
        until(end, "fixture listener and token", || {
            assert_eq!(
                host.child.try_wait().unwrap(),
                None,
                "host exited during startup"
            );
            if host.token.is_empty() {
                let Ok(token) = fs::read_to_string(&token_path) else {
                    return false;
                };
                let token = token.trim();
                if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return false;
                }
                host.token = token.to_owned();
            }
            // bind publishes the pathname before listen. A successful probe is
            // dropped without authenticating, so it cannot change the active peer.
            match Peer::connect(&host.socket, end) {
                Ok(_) => true,
                Err(err)
                    if matches!(
                        err.kind(),
                        io::ErrorKind::NotFound
                            | io::ErrorKind::ConnectionRefused
                            | io::ErrorKind::WouldBlock
                            | io::ErrorKind::Interrupted
                    ) =>
                {
                    false
                }
                Err(err) => panic!("connect to fixture listener during startup: {err}"),
            }
        });
        host
    }

    fn connect(&self) -> Peer {
        Peer::connect(&self.socket, deadline()).expect("connect to fixture socket")
    }

    fn hello(&self) -> Peer {
        let mut peer = self.connect();
        peer.control(&hello(&self.token, PTY_HOST_PROTOCOL));
        peer
    }

    fn attach(&self) -> (Peer, Inventory) {
        let mut peer = self.hello();
        let inventory = peer.welcome();
        (peer, inventory)
    }

    fn attach_as(&self, owner: &str, reconnect: bool) -> (Peer, Inventory) {
        let mut peer = self.connect();
        peer.control(&hello_as(&self.token, PTY_HOST_PROTOCOL, owner, reconnect));
        let inventory = peer.welcome();
        (peer, inventory)
    }

    /// A reconnect from an owner the host has replaced: told so, and closed.
    fn refused(&self, protocol: u32, owner: &str) {
        let mut stale = self.connect();
        stale.control(&hello_as(&self.token, protocol, owner, true));
        assert_eq!(stale.next_control(deadline()), HostMsg::Superseded);
        stale.eof();
    }

    /// Everything the host has written to its standard error.
    fn log(&self) -> String {
        fs::read_to_string(self.path("stderr")).unwrap()
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.0.join(name)
    }

    fn touch(&self, name: &str) {
        fs::write(self.path(name), []).unwrap();
    }

    fn wait_file(&self, name: &str) {
        until(deadline(), name, || self.path(name).exists());
    }

    fn shell(&self, name: &str, body: &str) -> PathBuf {
        // The script ignores the host's -l argument, and /bin/sh runs it without login files.
        let path = self.path(name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o700)
            .open(&path)
            .unwrap();
        writeln!(file, "#!/bin/sh\n{body}").unwrap();
        path
    }

    fn spawn(&self, peer: &mut Peer, key: &SessionKey, shell: &Path, len: usize) {
        peer.control(&self.spawn_msg(key, shell, len, None));
    }

    fn spawn_msg(
        &self,
        key: &SessionKey,
        shell: &Path,
        len: usize,
        restore_command: Option<&str>,
    ) -> ServerMsg {
        let home = self.dir.0.to_str().unwrap().to_owned();
        ServerMsg::Spawn {
            key: key.clone(),
            shell: shell.to_str().unwrap().to_owned(),
            cwd: home.clone(),
            env: [
                ("HOME".to_owned(), home),
                ("PATH".to_owned(), "/usr/bin:/bin".to_owned()),
            ]
            .into(),
            cols: 80,
            rows: 24,
            restore_ring_bytes: len,
            restore_command: restore_command.map(str::to_owned),
        }
    }

    fn wait_success(&mut self) {
        until(deadline(), "fixture host exit", || {
            self.child.try_wait().unwrap().is_some_and(|status| {
                assert!(status.success(), "fixture host exited with {status}");
                true
            })
        });
    }

    fn request_cleanup(&self, end: Instant) -> io::Result<()> {
        if self.token.is_empty() {
            return Err(io::Error::other("fixture token not available"));
        }
        let mut peer = Peer::connect(&self.socket, end)?;
        // An authenticated mismatch still accepts shutdown, without replaying rings in Drop.
        peer.write(
            &encode_server(&hello(&self.token, PTY_HOST_PROTOCOL + 1)).unwrap(),
            end,
        )?;
        let Some(frame) = peer.read(end)? else {
            return Err(io::Error::other("fixture closed before cleanup handshake"));
        };
        if frame.kind != FrameKind::Control
            || !matches!(decode_host(&frame.payload), Ok(HostMsg::Welcome { .. }))
        {
            return Err(io::Error::other(
                "fixture did not welcome cleanup connection",
            ));
        }
        peer.write(&encode_server(&ServerMsg::Shutdown).unwrap(), end)?;
        // Retain the socket while the host consumes the request.
        while peer.read(end)?.is_some() {}
        Ok(())
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if matches!(self.child.try_wait(), Ok(Some(_))) {
            return;
        }
        let end = Instant::now() + Duration::from_secs(5);
        if self.request_cleanup(end).is_ok() {
            while Instant::now() < end {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    return;
                }
                thread::sleep(POLL);
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn hello(token: &str, protocol: u32) -> ServerMsg {
    hello_as(token, protocol, OWNER, false)
}

fn hello_as(token: &str, protocol: u32, owner: &str, reconnect: bool) -> ServerMsg {
    ServerMsg::Hello {
        token: token.to_owned(),
        protocol: protocol.into(),
        owner: Some(Owner::new(owner).unwrap()),
        reconnect: Some(reconnect),
    }
}

fn key(id: &str, generation: &str) -> SessionKey {
    SessionKey {
        id: SessionId::new(id).unwrap(),
        generation: Gen::new(generation).unwrap(),
    }
}

struct Peer {
    socket: UnixStream,
    decoder: FrameDecoder,
    queued: VecDeque<Frame>,
}

fn remaining(end: Instant) -> io::Result<Duration> {
    end.checked_duration_since(Instant::now())
        .filter(|time| !time.is_zero())
        .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "fixture socket deadline"))
}

impl Peer {
    fn connect(path: &Path, end: Instant) -> io::Result<Self> {
        // A blocking Unix connect can wait on a full listen backlog.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .enable_time()
            .build()?;
        let socket = runtime.block_on(async {
            tokio::time::timeout(remaining(end)?, tokio::net::UnixStream::connect(path)).await?
        })?;
        let socket = socket.into_std()?;
        socket.set_nonblocking(false)?;
        Ok(Self {
            socket,
            decoder: FrameDecoder::default(),
            queued: VecDeque::new(),
        })
    }

    fn write(&mut self, mut bytes: &[u8], end: Instant) -> io::Result<()> {
        while !bytes.is_empty() {
            self.socket.set_write_timeout(Some(remaining(end)?))?;
            match self.socket.write(bytes) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(err) if err.kind() == io::ErrorKind::Interrupted => (),
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    fn read(&mut self, end: Instant) -> io::Result<Option<Frame>> {
        let mut buf = [0; 32 * 1024];
        loop {
            if let Some(frame) = self.queued.pop_front() {
                return Ok(Some(frame));
            }
            self.socket.set_read_timeout(Some(remaining(end)?))?;
            match self.socket.read(&mut buf) {
                Ok(0) => {
                    self.decoder.finish().map_err(io::Error::other)?;
                    return Ok(None);
                }
                Ok(n) => self
                    .queued
                    .extend(self.decoder.push(&buf[..n]).map_err(io::Error::other)?),
                Err(err) if err.kind() == io::ErrorKind::Interrupted => (),
                Err(err) => return Err(err),
            }
        }
    }

    fn control(&mut self, msg: &ServerMsg) {
        self.write(&encode_server(msg).unwrap(), deadline())
            .expect("send control frame");
    }

    fn data(&mut self, kind: FrameKind, key: &SessionKey, raw: &[u8]) {
        self.write(&encode_data(kind, key, raw).unwrap(), deadline())
            .expect("send data frame");
    }

    fn input(&mut self, key: &SessionKey, raw: &[u8]) {
        self.data(FrameKind::Live, key, raw);
    }

    fn frame(&mut self, end: Instant) -> Frame {
        self.read(end)
            .expect("read host frame")
            .expect("unexpected host EOF")
    }

    fn next_control(&mut self, end: Instant) -> HostMsg {
        let frame = self.frame(end);
        assert_eq!(frame.kind, FrameKind::Control);
        decode_host(&frame.payload).unwrap()
    }

    fn eof(&mut self) {
        assert!(
            self.read(deadline())
                .expect("read through host close")
                .is_none(),
            "unexpected frame before EOF"
        );
    }

    fn eof_after_cancelled_write(&mut self) {
        // A hard close may interrupt a frame mid-write. Check transport EOF
        // without requiring the discarded live stream to end on a frame boundary.
        let end = deadline();
        let mut buf = [0; 32 * 1024];
        loop {
            self.socket
                .set_read_timeout(Some(remaining(end).unwrap()))
                .unwrap();
            match self.socket.read(&mut buf) {
                Ok(0) => return,
                Ok(_) => (),
                Err(err) if err.kind() == io::ErrorKind::Interrupted => (),
                Err(err) => panic!("expected EOF from stalled peer: {err}"),
            }
        }
    }

    fn quiet(&mut self) {
        let err = self
            .read(Instant::now() + Duration::from_millis(150))
            .expect_err("expected neither a frame nor EOF");
        assert!(
            matches!(
                err.kind(),
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
            ),
            "{err}"
        );
        self.decoder.finish().expect("unexpected partial frame");
    }

    fn welcome(&mut self) -> Inventory {
        let end = deadline();
        let sessions = self.welcome_metadata(end);
        self.replay(sessions, end)
    }

    fn welcome_metadata(&mut self, end: Instant) -> Vec<HostSession> {
        let HostMsg::Welcome {
            protocol,
            scrollback_bytes,
            sessions,
        } = self.next_control(end)
        else {
            panic!("expected welcome before any replay");
        };
        assert_eq!(protocol.as_f64(), Some(f64::from(PTY_HOST_PROTOCOL)));
        assert_eq!(scrollback_bytes, Some(SCROLLBACK));
        sessions
    }

    fn replay(&mut self, sessions: Vec<HostSession>, end: Instant) -> Inventory {
        let mut inventory = HashMap::new();
        for meta in sessions {
            assert!(
                !inventory
                    .keys()
                    .any(|key: &SessionKey| key.id == meta.key.id),
                "duplicate advertised id"
            );
            inventory.insert(
                meta.key.clone(),
                Replay {
                    meta,
                    bytes: Vec::new(),
                    chunk_sizes: Vec::new(),
                    ended: false,
                },
            );
        }
        loop {
            let frame = self.frame(end);
            match frame.kind {
                FrameKind::Ring => {
                    let (key, raw) = decode_data(frame.kind, &frame.payload).unwrap();
                    let ring = inventory
                        .get_mut(&key)
                        .expect("chunk for unadvertised pair");
                    assert!(!ring.ended, "ring chunk after ringEnd for {key:?}");
                    assert!(!raw.is_empty() && raw.len() <= MAX_RING_CHUNK);
                    ring.chunk_sizes.push(raw.len());
                    ring.bytes.extend_from_slice(raw);
                    assert!(ring.bytes.len() <= ring.meta.ring_bytes);
                }
                FrameKind::Control => match decode_host(&frame.payload).unwrap() {
                    HostMsg::RingEnd { key } => {
                        let ring = inventory
                            .get_mut(&key)
                            .expect("ringEnd for unadvertised pair");
                        assert!(!ring.ended, "duplicate ringEnd for {key:?}");
                        assert_eq!(ring.bytes.len(), ring.meta.ring_bytes);
                        ring.ended = true;
                    }
                    HostMsg::Ready => {
                        assert!(
                            inventory.values().all(|ring| ring.ended),
                            "ready before complete replay"
                        );
                        return inventory;
                    }
                    msg => panic!("control frame before ready: {msg:?}"),
                },
                FrameKind::Live => panic!("live output before complete welcome"),
            }
        }
    }

    fn spawned(&mut self, key: &SessionKey) -> u32 {
        let HostMsg::Spawned {
            key: actual,
            pid,
            cwd_fallback,
        } = self.next_control(deadline())
        else {
            panic!("expected spawned for {key:?}");
        };
        assert_eq!(&actual, key);
        assert!(pid > 0);
        assert!(!cwd_fallback);
        pid
    }

    fn spawn_failed(&mut self, key: &SessionKey) -> String {
        let HostMsg::SpawnFailed { key: actual, error } = self.next_control(deadline()) else {
            panic!("expected spawnFailed for {key:?}");
        };
        assert_eq!(&actual, key);
        error
    }

    fn rename(&mut self, key: &SessionKey, to: &SessionKey) {
        self.control(&rename(key, to));
    }

    fn renamed(&mut self, key: &SessionKey, to: &SessionKey) {
        assert_eq!(
            self.next_control(deadline()),
            HostMsg::Renamed {
                key: key.clone(),
                new_id: to.id.clone()
            }
        );
    }

    fn refuse_rename(&mut self, key: &SessionKey, to: &SessionKey, error: RenameFailure) {
        self.rename(key, to);
        assert_eq!(
            self.next_control(deadline()),
            HostMsg::RenameFailed {
                key: key.clone(),
                new_id: to.id.clone(),
                error
            }
        );
    }

    fn forget(&mut self, key: &SessionKey) {
        self.control(&ServerMsg::Forget { key: key.clone() });
    }

    fn close(&mut self, key: &SessionKey) {
        self.control(&ServerMsg::Close { key: key.clone() });
    }

    fn exit(&mut self, key: &SessionKey, end: Instant) -> ExitStatus {
        let HostMsg::Exit {
            key: actual,
            status,
        } = self.next_control(end)
        else {
            panic!("expected exit for {key:?}");
        };
        assert_eq!(&actual, key);
        status
    }

    fn output(&mut self, key: &SessionKey, marker: &[u8], title: Option<&str>) {
        let end = deadline();
        let mut out = Vec::new();
        let mut title_seen = title.is_none();
        while !title_seen || !out.windows(marker.len()).any(|bytes| bytes == marker) {
            let frame = self.frame(end);
            match frame.kind {
                FrameKind::Live => {
                    let (actual, raw) = decode_data(frame.kind, &frame.payload).unwrap();
                    assert_eq!(&actual, key);
                    out.extend_from_slice(raw);
                    assert!(
                        !out.windows(b"<stale-input>".len())
                            .any(|bytes| bytes == b"<stale-input>")
                    );
                }
                FrameKind::Control => {
                    let HostMsg::Title {
                        key: actual,
                        title: value,
                    } = decode_host(&frame.payload).unwrap()
                    else {
                        panic!("unexpected control frame waiting for output from {key:?}");
                    };
                    assert_eq!(&actual, key);
                    assert_eq!(Some(value.as_str()), title);
                    title_seen = true;
                }
                FrameKind::Ring => panic!("unexpected replay after ready"),
            }
        }
    }
}

fn rename(key: &SessionKey, to: &SessionKey) -> ServerMsg {
    ServerMsg::Rename {
        key: key.clone(),
        new_id: to.id.clone(),
    }
}

struct Replay {
    meta: HostSession,
    bytes: Vec<u8>,
    chunk_sizes: Vec<usize>,
    ended: bool,
}

type Inventory = HashMap<SessionKey, Replay>;

const QUIET_SHELL: &str = "exec /bin/sleep 45";
const COMMAND_SHELL: &str = r#"
/bin/stty -echo || exit 99
printf '<fixture-ready>'
while IFS= read -r command; do
    case "$command" in
        before)
            /bin/cat ./rename-block || exit 98
            printf '<old-output>\033]2;old-title\007'
            /bin/cat ./rename-block || exit 98
            : > ./before-written ;;
        after)
            printf '<new-output>\033]2;new-title\007'
            : > ./after-written ;;
        stale) printf '<stale-input>'; : > ./stale-seen ;;
        probe) printf '<probe-output>' ;;
        committed) : > ./rename-committed ;;
    esac
done
"#;

#[test]
fn bad_token_does_not_displace_peer_but_authenticated_hello_does() {
    let host = Host::start();
    let (mut first, inventory) = host.attach();
    assert!(inventory.is_empty());
    let shell = host.shell("commands", COMMAND_SHELL);
    let session = key("owned", "a0000001");
    host.spawn(&mut first, &session, &shell, 0);
    let pid = first.spawned(&session);
    first.output(&session, b"<fixture-ready>", None);

    let mut stray = host.connect();
    let wrong = if host.token.starts_with('0') {
        "1"
    } else {
        "0"
    }
    .repeat(64);
    stray.control(&hello(&wrong, PTY_HOST_PROTOCOL));
    stray.eof();
    first.input(&session, b"probe\n");
    first.output(&session, b"<probe-output>", None);

    let mut second = host.hello();
    assert_eq!(first.next_control(deadline()), HostMsg::Superseded);
    first.eof();
    let inventory = second.welcome();
    assert_eq!(inventory.len(), 1);
    assert_eq!(inventory[&session].meta.pid, pid);
    assert_eq!(inventory[&session].bytes, b"<fixture-ready><probe-output>");
    second.input(&session, b"probe\n");
    second.output(&session, b"<probe-output>", None);
}

#[test]
fn reconnect_replays_large_and_empty_rings_before_live_output_without_gaps() {
    let host = Host::start();
    let (mut first, inventory) = host.attach();
    assert!(inventory.is_empty());
    let quiet = host.shell("quiet", QUIET_SHELL);
    let writer = host.shell(
        "writer",
        r#"
printf '%s' "$$" > ./writer-pid
printf '<writer-start>'
while [ ! -f ./write-now ]; do /bin/sleep 0.01; done
i=0
while [ "$i" -lt 16384 ]; do
    printf '[%05d]' "$i"
    i=$((i + 1))
done
: > ./writer-done
while [ ! -f ./exit-now ]; do /bin/sleep 0.01; done
exit 17
"#,
    );
    let large = key("seeded", "a0000001");
    let writing = key("writer", "a0000002");
    let empty = key("empty", "a0000003");
    let mut seed = Vec::new();
    for i in 0..8u8 {
        seed.extend(std::iter::repeat_n(0x80 + i, MAX_RING_CHUNK));
    }
    seed.extend_from_slice(b"\x00\xffrestore-tail");
    for chunk in seed.chunks(MAX_RING_CHUNK) {
        first.data(FrameKind::Ring, &large, chunk);
    }
    host.spawn(&mut first, &large, &quiet, seed.len());
    let large_pid = first.spawned(&large);
    host.spawn(&mut first, &empty, &quiet, 0);
    let empty_pid = first.spawned(&empty);
    host.spawn(&mut first, &writing, &writer, 0);
    let writer_pid = first.spawned(&writing);
    first.output(&writing, b"<writer-start>", None);
    drop(first);

    let mut second = host.hello();
    let metadata = second.welcome_metadata(deadline());
    assert_eq!(metadata.len(), 3);
    // Leave >8 MiB unread so the welcome cannot finish while the writer runs.
    // The writer's output exceeds PTY buffering and must be drained by the host.
    host.touch("write-now");
    host.wait_file("writer-done");
    let inventory = second.replay(metadata, deadline());
    let seeded = &inventory[&large];
    assert_eq!(seeded.meta.pid, large_pid);
    assert!(!seeded.meta.trimmed);
    assert_eq!(seeded.meta.ring_bytes, seed.len());
    assert!(
        seeded.bytes == seed,
        "large restore ring was not replayed byte for byte"
    );
    // The wire caps raw bytes per chunk; it does not prescribe packing smaller chunks.
    assert_eq!(seeded.chunk_sizes.iter().sum::<usize>(), seed.len());
    assert!(seeded.chunk_sizes.len() >= 9);
    let empty_ring = &inventory[&empty];
    assert_eq!(empty_ring.meta.pid, empty_pid);
    assert!(empty_ring.chunk_sizes.is_empty());
    assert_eq!(empty_ring.meta.ring_bytes, 0);
    assert!(empty_ring.ended);
    let writer = &inventory[&writing];
    assert_eq!(writer.meta.pid, writer_pid);
    assert_eq!(
        fs::read_to_string(host.path("writer-pid")).unwrap(),
        writer_pid.to_string()
    );
    assert!(writer.meta.exit.is_none());
    assert_eq!(writer.bytes, b"<writer-start>");

    let mut expected = String::from("<writer-start>");
    use std::fmt::Write as _;
    for i in 0..16384 {
        write!(expected, "[{i:05}]").unwrap();
    }
    let end = deadline();
    let mut actual = writer.bytes.clone();
    // Once the last bytes have been observed, allow exit as an ordered event
    // to check for duplicate bytes after the expected output too.
    while actual.len() < expected.len() {
        let frame = second.frame(end);
        assert_eq!(frame.kind, FrameKind::Live);
        let (actual_key, bytes) = decode_data(frame.kind, &frame.payload).unwrap();
        assert_eq!(actual_key, writing);
        actual.extend_from_slice(bytes);
    }
    assert!(
        actual == expected.as_bytes(),
        "ring + live bytes differed from shell output ({} vs {} bytes)",
        actual.len(),
        expected.len()
    );
    host.touch("exit-now");
    assert_eq!(second.exit(&writing, deadline()), ExitStatus::from_code(17));
}

#[test]
fn stalled_live_peer_is_closed_and_same_shell_replays_its_trimmed_ring() {
    let host = Host::start();
    let (mut stalled, inventory) = host.attach();
    assert!(inventory.is_empty());
    let writer = host.shell(
        "live-writer",
        &format!(
            r#"
/bin/stty -echo || exit 99
printf '<fixture-ready>'
while [ ! -f ./burst-now ]; do /bin/sleep 0.01; done
/bin/head -c {} /dev/zero || exit 98
printf '<last-eight-mib>'
/bin/head -c {} /dev/zero || exit 98
: > ./burst-done
IFS= read -r command && [ "$command" = tail ] || exit 97
printf '<after-close:%s>' "$$"
while IFS= read -r command; do :; done
"#,
            16 * MIB,
            8 * MIB,
        ),
    );
    let session = key("live-writer", "a0000001");
    host.spawn(&mut stalled, &session, &writer, 0);
    let pid = stalled.spawned(&session);
    stalled.output(&session, b"<fixture-ready>", None);

    // Stall only live delivery: the peer is already ready, and no replay is in flight.
    // The shell writes far more than the queue takes, so it can only finish once the host
    // has given up on this unread connection. No takeover can cause this EOF.
    let burst = Instant::now();
    host.touch("burst-now");
    until(deadline() + STALL, "burst-done", || {
        host.path("burst-done").exists()
    });
    assert!(burst.elapsed() >= STALL, "{:?}", burst.elapsed());
    stalled.eof_after_cancelled_write();

    let mut resumed = host.hello();
    let end = deadline();
    let metadata = resumed.welcome_metadata(end);
    assert_eq!(metadata.len(), 1);
    let meta = &metadata[0];
    assert_eq!(meta.key, session);
    assert_eq!(meta.pid, pid);
    assert!(meta.exit.is_none());
    assert!(meta.trimmed);
    // Whole PTY reads can be evicted, so the ring need not land exactly at capacity.
    assert!((SCROLLBACK - MIB..=SCROLLBACK).contains(&meta.ring_bytes));
    let ring = resumed.replay(metadata, end).remove(&session).unwrap();
    assert_eq!(ring.bytes.len(), ring.meta.ring_bytes);

    let mut actual = ring.bytes;
    let marker = b"<last-eight-mib>";
    let marker_start = actual
        .iter()
        .position(|&b| b != 0)
        .expect("replay lost burst marker");
    assert!(
        actual[marker_start..].starts_with(marker),
        "invalid replay prefix or burst marker"
    );
    let zeros_start = marker_start + marker.len();
    let burst_end = zeros_start + 8 * MIB;
    assert!(actual.len() <= burst_end, "replay exceeded the burst");

    // The marker is already in the ring, but the last PTY read may arrive live.
    let tail = format!("<after-close:{pid}>");
    let expected_len = burst_end + tail.len();
    resumed.input(&session, b"tail\n");
    while actual.len() < expected_len {
        let frame = resumed.frame(end);
        assert_eq!(frame.kind, FrameKind::Live);
        let (actual_key, bytes) = decode_data(frame.kind, &frame.payload).unwrap();
        assert_eq!(actual_key, session);
        assert!(
            bytes.len() <= expected_len - actual.len(),
            "extra live output"
        );
        actual.extend_from_slice(bytes);
    }
    assert!(
        actual[zeros_start..burst_end].iter().all(|&b| b == 0),
        "replay and live output did not preserve the eight MiB after the marker"
    );
    assert_eq!(&actual[burst_end..], tail.as_bytes());
}

#[test]
fn close_reaches_a_pty_with_blocked_input() {
    let host = Host::start();
    let (mut peer, _) = host.attach();
    let non_reader = host.shell(
        "non-reader",
        "/bin/stty raw -echo || exit 99\nprintf '<fixture-ready>'\nexec /bin/sleep 20",
    );
    let session = key("non-reader", "a0000001");
    host.spawn(&mut peer, &session, &non_reader, 0);
    peer.spawned(&session);
    peer.output(&session, b"<fixture-ready>", None);

    // The fixture never reads stdin, so the first frame stays queued and the second does not
    // fit beside it. Neither may delay the close.
    let chunk = vec![b'x'; 4 * MIB];
    peer.input(&session, &chunk);
    peer.input(&session, &chunk);
    peer.input(&session, b"x");
    peer.close(&session);
    assert_eq!(
        peer.exit(&session, deadline()),
        ExitStatus::from_signal("SIGHUP".into()).unwrap()
    );
}

#[test]
fn restore_staging_is_spent_per_pair_and_discarded_on_connection_changes() {
    let host = Host::start();
    let quiet = host.shell("quiet", QUIET_SHELL);
    let (mut first, _) = host.attach();
    let occupied = key("reuse", "a0000000");
    let refused = key("reuse", "a0000001");
    let kept = key("reuse", "a0000002");
    let saved = key("saved", "a0000002");
    host.spawn(&mut first, &occupied, &quiet, 0);
    first.spawned(&occupied);
    first.data(FrameKind::Ring, &kept, b"\x00keep-");
    first.data(FrameKind::Ring, &refused, b"do-");
    first.data(FrameKind::Ring, &kept, b"me\xff");
    first.data(FrameKind::Ring, &refused, b"not-keep");
    host.spawn(&mut first, &refused, &quiet, b"do-not-keep".len());
    assert_eq!(first.spawn_failed(&refused), "id in use");
    first.close(&occupied);
    first.exit(&occupied, deadline());
    first.forget(&occupied);
    let restored = b"\x00keep-me\xff";
    host.spawn(&mut first, &kept, &quiet, restored.len());
    let kept_pid = first.spawned(&kept);
    first.rename(&kept, &saved);
    first.renamed(&kept, &saved);
    host.spawn(&mut first, &refused, &quiet, 0);
    first.spawned(&refused);

    let mismatch = key("length", "a0000003");
    first.data(FrameKind::Ring, &mismatch, b"three");
    host.spawn(&mut first, &mismatch, &quiet, 3);
    first.spawn_failed(&mismatch);
    host.spawn(&mut first, &mismatch, &quiet, 0);
    first.spawned(&mismatch);

    let disconnected = key("disconnect", "a0000004");
    first.data(FrameKind::Ring, &disconnected, b"old");
    // A reply later on the same stream fences the preceding unacknowledged chunks.
    first.refuse_rename(&disconnected, &saved, RenameFailure::SourceNotLive);
    // Observe the host close in response to peer EOF before connecting again.
    first.socket.shutdown(Shutdown::Write).unwrap();
    first.eof();
    drop(first);
    let (mut second, inventory) = host.attach();
    assert_eq!(inventory.len(), 3);
    assert_eq!(inventory[&saved].meta.pid, kept_pid);
    assert_eq!(inventory[&saved].bytes, restored);
    assert!(inventory[&refused].bytes.is_empty());
    assert!(inventory[&mismatch].bytes.is_empty());
    host.spawn(&mut second, &disconnected, &quiet, 3);
    second.spawn_failed(&disconnected);
    host.spawn(&mut second, &disconnected, &quiet, 0);
    second.spawned(&disconnected);

    let superseded = key("takeover", "a0000005");
    second.data(FrameKind::Ring, &superseded, b"old");
    second.refuse_rename(&superseded, &saved, RenameFailure::SourceNotLive);
    let (mut third, inventory) = host.attach();
    assert_eq!(inventory.len(), 4);
    assert!(inventory[&disconnected].bytes.is_empty());
    assert_eq!(second.next_control(deadline()), HostMsg::Superseded);
    second.eof();
    host.spawn(&mut third, &superseded, &quiet, 3);
    third.spawn_failed(&superseded);
    host.spawn(&mut third, &superseded, &quiet, 0);
    third.spawned(&superseded);
}

#[test]
fn rename_validates_both_pairs_and_orders_output_and_events() {
    let host = Host::start();
    let (mut peer, _) = host.attach();
    let commands = host.shell("commands", COMMAND_SHELL);
    let quiet = host.shell("quiet", QUIET_SHELL);
    let closing_shell = host.shell(
        "closing",
        "trap '' HUP\nprintf '<ignoring-hup>'\nexec /bin/sleep 15",
    );
    let old = key("old", "a0000001");
    let new = key("new", "a0000001");
    let occupied = key("occupied", "a0000002");
    let dead = key("dead", "a0000003");
    let closing = key("closing", "a0000004");
    let recycled = key("old", "a0000005");
    host.spawn(&mut peer, &old, &commands, 0);
    let pid = peer.spawned(&old);
    peer.output(&old, b"<fixture-ready>", None);
    host.spawn(&mut peer, &occupied, &quiet, 0);
    let occupied_pid = peer.spawned(&occupied);
    host.spawn(&mut peer, &dead, &quiet, 0);
    let dead_pid = peer.spawned(&dead);
    peer.close(&dead);
    let dead_status = peer.exit(&dead, deadline());
    host.spawn(&mut peer, &closing, &closing_shell, 0);
    let closing_pid = peer.spawned(&closing);
    peer.output(&closing, b"<ignoring-hup>", None);
    peer.close(&closing);

    let taken = key("occupied", "a0000001");
    peer.refuse_rename(&recycled, &taken, RenameFailure::SourceNotLive);
    peer.refuse_rename(&dead, &new, RenameFailure::SourceNotLive);
    peer.refuse_rename(&closing, &new, RenameFailure::SourceNotLive);
    peer.refuse_rename(&old, &taken, RenameFailure::IdInUse);
    peer.refuse_rename(&old, &dead, RenameFailure::IdInUse);
    peer.refuse_rename(&old, &closing, RenameFailure::IdInUse);
    // Take a fresh inventory while the HUP-ignoring shell is still closing.
    drop(peer);
    let (mut peer, inventory) = host.attach();
    assert_eq!(inventory.len(), 4);
    assert_eq!(inventory[&old].meta.pid, pid);
    assert_eq!(inventory[&occupied].meta.pid, occupied_pid);
    assert_eq!(inventory[&dead].meta.pid, dead_pid);
    assert_eq!(inventory[&dead].meta.exit.as_ref(), Some(&dead_status));
    assert_eq!(inventory[&closing].meta.pid, closing_pid);
    assert!(inventory[&closing].meta.closing);
    assert!(inventory[&closing].meta.exit.is_none());
    // Consume this session's exit so it cannot interleave with the rename checks.
    let _ = peer.exit(&closing, deadline());

    let block = vec![b'x'; MIB];
    fs::write(host.path("rename-block"), &block).unwrap();
    peer.input(&old, b"before\n");
    // The shell cannot finish the second block until the host has read and
    // queued the preceding old marker and title. The first block fills the
    // socket while this peer leaves the entire burst unread.
    host.wait_file("before-written");
    let unread = rustix::io::ioctl_fionread(&peer.socket).unwrap();
    assert!(
        unread < block.len() as u64,
        "old marker already reached the socket"
    );
    peer.rename(&old, &new);
    peer.input(&new, b"after\n");
    host.wait_file("after-written");

    let end = deadline();
    let mut before_ack = Vec::new();
    let mut old_title_seen = false;
    loop {
        let frame = peer.frame(end);
        match frame.kind {
            FrameKind::Live => {
                let (actual, raw) = decode_data(frame.kind, &frame.payload).unwrap();
                assert_eq!(actual, old, "new-key output before renamed");
                before_ack.extend_from_slice(raw);
            }
            FrameKind::Control => match decode_host(&frame.payload).unwrap() {
                HostMsg::Title { key, title } => {
                    assert_eq!(key, old);
                    assert_eq!(title, "old-title");
                    assert!(!old_title_seen, "duplicate old title");
                    old_title_seen = true;
                }
                HostMsg::Renamed { key, new_id } => {
                    assert_eq!(key, old);
                    assert_eq!(new_id, new.id);
                    break;
                }
                msg => panic!("unexpected control before renamed: {msg:?}"),
            },
            FrameKind::Ring => panic!("unexpected replay after ready"),
        }
    }
    assert!(old_title_seen, "old title did not precede renamed");
    let padding = before_ack
        .strip_prefix(block.as_slice())
        .and_then(|bytes| bytes.strip_prefix(b"<old-output>\x1b]2;old-title\x07"))
        .expect("old output did not precede renamed");
    // The last padding bytes may still have been in the PTY at the barrier.
    assert!(padding.len() <= block.len() && padding.iter().all(|&b| b == b'x'));
    peer.output(&new, b"<new-output>", Some("new-title"));

    host.spawn(&mut peer, &recycled, &commands, 0);
    let recycled_pid = peer.spawned(&recycled);
    peer.output(&recycled, b"<fixture-ready>", None);
    peer.input(&old, b"stale\n");
    // Fence input at both possible wrong destinations without relying on silence.
    for live in [&recycled, &new] {
        peer.input(live, b"probe\n");
        peer.output(live, b"<probe-output>", None);
    }
    assert!(!host.path("stale-seen").exists());
    drop(peer);
    let (_, inventory) = host.attach();
    assert!(!inventory.contains_key(&old));
    assert_eq!(inventory[&new].meta.pid, pid);
    assert_eq!(inventory[&new].meta.title, "new-title");
    assert_eq!(inventory[&recycled].meta.pid, recycled_pid);
}

#[test]
fn reconnect_recovers_exactly_one_mapping_if_rename_reply_is_lost() {
    let host = Host::start();
    let (mut first, _) = host.attach();
    let commands = host.shell("commands", COMMAND_SHELL);
    let old = key("before", "a0000001");
    let raced = key("raced", "a0000001");
    let new = key("after", "a0000001");
    host.spawn(&mut first, &old, &commands, 0);
    let pid = first.spawned(&old);
    first.output(&old, b"<fixture-ready>", None);

    // Disconnect before the full request is sent, so a re-key cannot commit.
    let wire = encode_server(&rename(&old, &new)).unwrap();
    first.write(&wire[..wire.len() - 1], deadline()).unwrap();
    drop(first);
    let (mut second, inventory) = host.attach();
    assert_eq!(inventory.len(), 1);
    assert_eq!(inventory[&old].meta.pid, pid);

    // Race a complete request with disconnect: either cancellation or commit is valid,
    // but the next welcome must settle on exactly one mapping for the same shell.
    second.rename(&old, &raced);
    drop(second);
    let (mut third, inventory) = host.attach();
    assert_eq!(inventory.len(), 1);
    let current = if inventory.contains_key(&raced) {
        &raced
    } else {
        &old
    };
    assert_eq!(inventory[current].meta.pid, pid);

    // Input reaching the shell at the new pair proves the re-key committed.
    // Never read from this connection again: the acknowledgement is lost to the peer.
    third.rename(current, &new);
    third.input(&new, b"committed\n");
    host.wait_file("rename-committed");
    drop(third);
    let (mut fourth, inventory) = host.attach();
    assert_eq!(inventory.len(), 1);
    assert_eq!(inventory[&new].meta.pid, pid);
    assert_eq!(inventory[&new].bytes, b"<fixture-ready>");
    fourth.input(&new, b"probe\n");
    fourth.output(&new, b"<probe-output>", None);
}

#[test]
fn offline_exit_is_retained_until_forget_and_mismatch_only_accepts_shutdown() {
    let mut host = Host::start();
    let (mut first, _) = host.attach();
    let offline = host.shell(
        "offline",
        r#"
printf '%s' "$$" > ./offline-pid
printf '<online>'
while [ ! -f ./exit-offline ]; do /bin/sleep 0.01; done
printf '<offline>'
exit 23
"#,
    );
    let quiet = host.shell("quiet", QUIET_SHELL);
    let exited = key("exited", "a0000001");
    let live = key("live", "a0000002");
    let live_seed = b"<nonempty-ring-for-mismatch>";
    first.data(FrameKind::Ring, &live, live_seed);
    host.spawn(&mut first, &live, &quiet, live_seed.len());
    let live_pid = first.spawned(&live);
    host.spawn(&mut first, &exited, &offline, 0);
    let pid = first.spawned(&exited);
    first.output(&exited, b"<online>", None);
    assert_eq!(
        fs::read_to_string(host.path("offline-pid")).unwrap(),
        pid.to_string()
    );
    drop(first);
    host.touch("exit-offline");
    // Observe reaping of just the shell started above, without sending it a signal.
    let proc_entry = PathBuf::from(format!("/proc/{pid}"));
    until(
        deadline(),
        "fixture shell to be reaped while disconnected",
        || !proc_entry.try_exists().unwrap(),
    );

    let status = ExitStatus::from_code(23);
    for _ in 0..2 {
        let (_peer, inventory) = host.attach();
        assert_eq!(inventory.len(), 2);
        assert_eq!(inventory[&live].meta.pid, live_pid);
        let retained = &inventory[&exited];
        assert_eq!(retained.meta.pid, pid);
        assert_eq!(retained.meta.exit.as_ref(), Some(&status));
        assert_eq!(retained.bytes, b"<online><offline>");
    }
    let (mut peer, _) = host.attach();
    peer.forget(&exited);
    // Round-trip a refusal to ensure forget was processed before reconnecting.
    peer.refuse_rename(&exited, &live, RenameFailure::SourceNotLive);
    drop(peer);
    let (peer, inventory) = host.attach();
    assert_eq!(inventory.len(), 1);
    assert_eq!(inventory[&live].meta.pid, live_pid);
    assert_eq!(inventory[&live].meta.ring_bytes, live_seed.len());
    assert_eq!(inventory[&live].bytes, live_seed);
    drop(peer);

    let mut incompatible = host.connect();
    // A server of another protocol may not know the newer fields of a hello.
    incompatible.control(&ServerMsg::Hello {
        token: host.token.clone(),
        protocol: (PTY_HOST_PROTOCOL + 1).into(),
        owner: None,
        reconnect: None,
    });
    assert!(incompatible.welcome_metadata(deadline()).is_empty());
    let ignored = key("ignored", "a0000003");
    let unexpected = host.shell("unexpected", ": > ./mismatch-spawned");
    host.spawn(&mut incompatible, &ignored, &unexpected, 0);
    incompatible.rename(&live, &ignored);
    incompatible.quiet(); // No ring, ringEnd, ready, or reply to a non-shutdown request.
    incompatible.control(&ServerMsg::Shutdown);
    incompatible.eof();
    host.wait_success();
    assert!(!host.path("mismatch-spawned").exists());
}

#[test]
fn a_displaced_server_that_reconnects_is_refused_and_the_current_one_keeps_working() {
    let host = Host::start();
    let quiet = host.shell("quiet", QUIET_SHELL);
    // A host that was just started accepts anyone, a reconnecting server included.
    let (mut old, _) = host.attach_as(OWNER, true);
    let (mut current, _) = host.attach_as(OTHER_OWNER, false);
    assert_eq!(old.next_control(deadline()), HostMsg::Superseded);
    old.eof();
    host.refused(PTY_HOST_PROTOCOL, OWNER);
    host.refused(PTY_HOST_PROTOCOL + 1, OWNER);
    let session = key("kept", "b0000001");
    host.spawn(&mut current, &session, &quiet, 0);
    current.spawned(&session);
    // The owner outlives its connection.
    current.socket.shutdown(Shutdown::Write).unwrap();
    current.eof();
    host.refused(PTY_HOST_PROTOCOL, OWNER);
    let (mut back, inventory) = host.attach_as(OTHER_OWNER, true);
    assert_eq!(inventory.len(), 1);
    // A server of another protocol that takes the connection is the owner too, so the one it
    // displaced cannot come back.
    let mut foreign = host.connect();
    foreign.control(&hello_as(
        &host.token,
        PTY_HOST_PROTOCOL + 1,
        "00000000000000ff",
        false,
    ));
    assert!(foreign.welcome_metadata(deadline()).is_empty());
    assert_eq!(back.next_control(deadline()), HostMsg::Superseded);
    back.eof();
    host.refused(PTY_HOST_PROTOCOL, OTHER_OWNER);
    // A newly started server takes the host over, whoever owned it.
    let (_newer, inventory) = host.attach_as(OWNER, false);
    assert_eq!(inventory.len(), 1);
    foreign.eof_after_cancelled_write();
}

#[test]
fn a_server_displaced_by_one_that_names_no_owner_cannot_come_back() {
    let mut host = Host::start();
    let connect_unnamed = |host: &Host| {
        let mut peer = host.connect();
        peer.control(&ServerMsg::Hello {
            token: host.token.clone(),
            protocol: (PTY_HOST_PROTOCOL + 1).into(),
            owner: None,
            reconnect: None,
        });
        assert!(peer.welcome_metadata(deadline()).is_empty());
        peer
    };
    let (mut old, _) = host.attach_as(OWNER, false);
    let _unnamed = connect_unnamed(&host);
    assert_eq!(old.next_control(deadline()), HostMsg::Superseded);
    old.eof();
    host.refused(PTY_HOST_PROTOCOL, OWNER);
    // A newly started server takes the host over, whoever holds it.
    let (mut newer, _) = host.attach_as(OWNER, false);
    let mut unnamed = connect_unnamed(&host);
    assert_eq!(newer.next_control(deadline()), HostMsg::Superseded);
    newer.eof();
    host.refused(PTY_HOST_PROTOCOL, OWNER);
    unnamed.control(&ServerMsg::Shutdown);
    unnamed.eof();
    host.wait_success();
}

#[test]
fn a_restore_command_is_typed_once_although_the_server_left_before_it_was_due() {
    let host = Host::start();
    let reader = host.shell(
        "reader",
        "/bin/stty -echo || exit 99\nwhile IFS= read -r line; do printf '<got:%s>' \"$line\"; done",
    );
    let session = key("restored", "b0000002");
    let (mut first, _) = host.attach();
    first.control(&host.spawn_msg(&session, &reader, 0, Some("tmux attach")));
    first.spawned(&session);
    first.socket.shutdown(Shutdown::Write).unwrap();
    first.eof();
    let marker = b"<got:tmux attach>";
    let (mut second, inventory) = host.attach();
    let replayed = &inventory[&session].bytes;
    if !replayed.windows(marker.len()).any(|w| w == marker) {
        second.output(&session, marker, None);
    }
    second.input(&session, b"after\n");
    second.output(&session, b"<got:after>", None);
    let (_third, inventory) = host.attach();
    assert_eq!(inventory[&session].bytes, b"<got:tmux attach><got:after>");
}

#[test]
fn a_restore_command_with_a_control_character_fails_the_spawn() {
    let host = Host::start();
    let quiet = host.shell("quiet", QUIET_SHELL);
    let (mut peer, _) = host.attach();
    let session = key("refused", "b0000003");
    peer.data(FrameKind::Ring, &session, b"seed");
    // The encoder refuses it too, so only a faulty peer can send it.
    let spawn = serde_json::to_vec(&host.spawn_msg(&session, &quiet, 4, Some("ls\rrm"))).unwrap();
    let wire = encode_frame(FrameKind::Control, &spawn).unwrap();
    peer.write(&wire, deadline()).unwrap();
    assert!(peer.spawn_failed(&session).contains("control character"));
    // Nothing was started, the refused spawn spent its chunks, and the peer is still served.
    host.spawn(&mut peer, &session, &quiet, 0);
    peer.spawned(&session);
}

#[test]
fn input_to_a_stopped_program_delays_no_other_terminal() {
    let host = Host::start();
    let (mut peer, _) = host.attach();
    let stopped = host.shell(
        "stopped",
        "/bin/stty raw -echo || exit 99\nprintf '<stopped-ready>'\nexec /bin/sleep 60",
    );
    let reader = host.shell(
        "reader",
        "/bin/stty -echo || exit 99\nprintf '<reader-ready>'\nwhile IFS= read -r line; do printf '<got:%s>' \"$line\"; done",
    );
    let stuck = key("stuck", "b0000004");
    let other = key("other", "b0000005");
    let renamed = key("renamed", "b0000005");
    host.spawn(&mut peer, &stuck, &stopped, 0);
    peer.spawned(&stuck);
    peer.output(&stuck, b"<stopped-ready>", None);
    host.spawn(&mut peer, &other, &reader, 0);
    peer.spawned(&other);
    peer.output(&other, b"<reader-ready>", None);
    let paste = vec![b'x'; 5 * MIB];
    for _ in 0..3 {
        peer.input(&stuck, &paste);
    }
    for _ in 0..10_000 {
        peer.input(&stuck, b"y");
    }
    let sent = Instant::now();
    peer.input(&other, b"typed\n");
    peer.output(&other, b"<got:typed>", None);
    peer.rename(&other, &renamed);
    peer.renamed(&other, &renamed);
    peer.close(&stuck);
    assert_eq!(
        peer.exit(&stuck, deadline()),
        ExitStatus::from_signal("SIGHUP".into()).unwrap()
    );
    assert!(
        sent.elapsed() < Duration::from_secs(1),
        "{:?}",
        sent.elapsed()
    );
    let log = host.log();
    let reports = log.matches("input dropped: session stuck is not reading");
    assert_eq!(reports.count(), 1, "{log}");
}

#[test]
fn shutdown_is_served_while_a_session_is_not_reading() {
    let mut host = Host::start();
    let (mut peer, _) = host.attach();
    let stopped = host.shell(
        "stopped",
        "/bin/stty raw -echo || exit 99\nprintf '<stopped-ready>'\nexec /bin/sleep 60",
    );
    let stuck = key("stuck", "b0000006");
    host.spawn(&mut peer, &stuck, &stopped, 0);
    let pid = peer.spawned(&stuck);
    peer.output(&stuck, b"<stopped-ready>", None);
    let paste = vec![b'x'; 5 * MIB];
    for _ in 0..3 {
        peer.input(&stuck, &paste);
    }
    peer.control(&ServerMsg::Shutdown);
    host.wait_success();
    assert!(!PathBuf::from(format!("/proc/{pid}")).try_exists().unwrap());
}

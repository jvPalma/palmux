//! Ownership and publication of the native host's per-port run files.

use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsFd, AsRawFd, OwnedFd};
use std::os::unix::net::SocketAddr;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use rustix::fs::{self, AtFlags, FileType, FlockOperation, Mode, OFlags, Stat};
use rustix::io::Errno;
use rustix::process::{Pid, geteuid, getpid, test_kill_process};
use tokio::net::{UnixListener, UnixSocket};

const DIR_MODE: Mode = Mode::from_bits_truncate(0o700);
const FILE_MODE: Mode = Mode::from_bits_truncate(0o600);
const DIR_FLAGS: OFlags = OFlags::DIRECTORY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const PATH_FLAGS: OFlags = OFlags::PATH.union(OFlags::NOFOLLOW).union(OFlags::CLOEXEC);

/// Removes the files from a successful bind on drop. Keep it alive until the
/// listener is no longer needed. The run directory remains as the lock anchor.
pub struct RunFiles {
    dir: OwnedFd,
    names: Names,
    owner: Owner,
    entries: Entries,
    token: String,
}

impl RunFiles {
    /// Binds inside a Tokio runtime with I/O enabled.
    pub fn bind(config_dir: &Path, port: u16) -> Result<(UnixListener, Self)> {
        if !config_dir.is_absolute() || port == 0 {
            bail!("an absolute config directory and a nonzero port are required");
        }
        // Strip a trailing slash or '/.' so O_NOFOLLOW applies to the actual
        // last component of the supplied directory.
        let config_dir: PathBuf = config_dir.components().collect();
        let names = Names {
            socket: format!("pty-host-{port}.sock"),
            token: format!("pty-host-{port}.token"),
            pid: format!("pty-host-{port}.pid"),
        };
        // The server must also be able to pass the public path to connect(2).
        SocketAddr::from_pathname(config_dir.join("run").join(&names.socket))
            .context("invalid run socket path")?;
        let dir = open_run_dir(&config_dir).context("open private run directory")?;
        let owner = Owner::current().context("identify current process")?;
        let (listener, entries, token) = {
            let _lock = DirLock::new(&dir).context("lock run directory")?;
            clear_stale(&dir, &names).context("check existing run files")?;
            install(&dir, &names, owner).context("publish run files")?
        };
        Ok((
            listener,
            Self {
                dir,
                names,
                owner,
                entries,
                token,
            },
        ))
    }

    pub fn token(&self) -> &str {
        &self.token
    }
}

impl Drop for RunFiles {
    fn drop(&mut self) {
        let Ok(_lock) = DirLock::new(&self.dir) else {
            return;
        };
        if let Some(pid) = &self.entries.pid
            && same_entry(&self.dir, &self.names.pid, pid) == Ok(true)
            && read_owner(&self.dir, &self.names.pid).ok().flatten() == Some(self.owner)
        {
            let _ = self.entries.remove(&self.dir, &self.names);
        }
    }
}

struct Names {
    socket: String,
    token: String,
    pid: String,
}

fn open_run_dir(config_dir: &Path) -> Result<OwnedFd> {
    let config = fs::open(config_dir, DIR_FLAGS | OFlags::PATH, Mode::empty())?;
    let config_stat = fs::fstat(&config)?;
    if config_stat.st_uid != geteuid().as_raw() || config_stat.st_mode & 0o022 != 0 {
        bail!("config directory must be owned by this user and not writable by others");
    }
    let created = match fs::mkdirat(&config, "run", DIR_MODE) {
        Ok(()) => true,
        Err(Errno::EXIST) => false,
        Err(err) => return Err(err.into()),
    };
    let run = fs::openat(&config, "run", DIR_FLAGS | OFlags::PATH, Mode::empty())?;
    let run_stat = fs::fstat(&run)?;
    if run_stat.st_uid != geteuid().as_raw() || run_stat.st_mode & 0o077 != 0 {
        bail!("run directory must be owned by this user and inaccessible to others");
    }
    if created {
        // Correct a restrictive umask without changing it for the process.
        fs::chmod(fd_path(&run), DIR_MODE)?;
    }
    // flock requires an ordinary fd, not the O_PATH fd used to pin the inode.
    Ok(fs::openat(
        &run,
        ".",
        DIR_FLAGS | OFlags::RDONLY,
        Mode::empty(),
    )?)
}

fn fd_path(fd: &OwnedFd) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", fd.as_raw_fd()))
}

struct DirLock<'a>(&'a OwnedFd);

impl<'a> DirLock<'a> {
    fn new(dir: &'a OwnedFd) -> rustix::io::Result<Self> {
        flock(dir, FlockOperation::LockExclusive)?;
        Ok(Self(dir))
    }
}

impl Drop for DirLock<'_> {
    fn drop(&mut self) {
        let _ = flock(self.0, FlockOperation::Unlock);
    }
}

fn flock(dir: &OwnedFd, operation: FlockOperation) -> rustix::io::Result<()> {
    loop {
        match fs::flock(dir, operation) {
            Err(Errno::INTR) => continue,
            result => return result,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Owner {
    pid: Pid,
    start: u64,
}

impl Owner {
    fn current() -> Result<Self> {
        let pid = getpid();
        let stat = std::fs::read("/proc/self/stat")?;
        // Refuse to mix process identities from different PID namespaces.
        if !stat.starts_with(format!("{pid} (").as_bytes()) {
            bail!("/proc does not report this process's PID");
        }
        let start = proc_stat(&stat).context("invalid /proc/self/stat")?.start;
        Ok(Self { pid, start })
    }

    fn parse(record: &[u8]) -> Option<Self> {
        let record = std::str::from_utf8(record).ok()?;
        let (pid, start) = record
            .strip_suffix('\n')
            .unwrap_or(record)
            .split_once(' ')?;
        if !pid.bytes().all(|b| b.is_ascii_digit()) || !start.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        Some(Self {
            pid: Pid::from_raw(pid.parse().ok()?)?,
            start: start.parse().ok()?,
        })
    }

    fn is_stale(self) -> Result<bool> {
        match std::fs::read(format!("/proc/{}/stat", self.pid)) {
            Ok(stat) => {
                let stat = proc_stat(&stat).context("invalid owner process stat")?;
                Ok(stat.start != self.start || stat.exited)
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                // A hidden process can also yield ENOENT from /proc. Check
                // existence without delivering a signal before removing anything.
                match test_kill_process(self.pid) {
                    Err(Errno::SRCH) => Ok(true),
                    _ => bail!("could not verify that the recorded owner is gone"),
                }
            }
            Err(err) => Err(err).context("read owner process stat"),
        }
    }
}

struct ProcStat {
    start: u64,
    exited: bool,
}

fn proc_stat(stat: &[u8]) -> Option<ProcStat> {
    let space = stat.iter().position(|&b| b == b' ')?;
    let comm = stat.get(space + 1..)?;
    if !comm.starts_with(b"(") {
        return None;
    }
    let end = comm.iter().rposition(|&b| b == b')')?;
    // comm can contain ')' and non-UTF-8 bytes. Field 3 follows the final ')'.
    let tail = std::str::from_utf8(comm.get(end + 1..)?.strip_prefix(b" ")?).ok()?;
    let mut fields = tail.split_ascii_whitespace();
    let state = fields.next()?;
    let threads = fields.nth(16)?; // field 20: num_threads
    let start = fields.nth(1)?; // field 22: starttime
    if !start.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    // A zombie leader remains in the thread count while its siblings run.
    // Only the leader left, itself a zombie or dead, proves group exit.
    Some(ProcStat {
        start: start.parse().ok()?,
        exited: matches!(state, "Z" | "X") && threads == "1",
    })
}

fn entry(dir: &OwnedFd, name: &str) -> rustix::io::Result<Option<Stat>> {
    match fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => Ok(Some(stat)),
        Err(Errno::NOENT) => Ok(None),
        Err(err) => Err(err),
    }
}

fn verify_file(stat: &Stat, kind: FileType) -> Result<()> {
    if stat.st_uid != geteuid().as_raw()
        || FileType::from_raw_mode(stat.st_mode) != kind
        || stat.st_nlink != 1
    {
        bail!("unexpected run file type, owner, or link count");
    }
    Ok(())
}

fn read_owner(dir: &OwnedFd, name: &str) -> Result<Option<Owner>> {
    let fd = fs::openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    verify_file(&fs::fstat(&fd)?, FileType::RegularFile)?;
    let mut record = Vec::new();
    const LIMIT: usize = 128;
    File::from(fd).take(LIMIT as u64).read_to_end(&mut record)?;
    if record.len() == LIMIT {
        return Ok(None);
    }
    Ok(Owner::parse(&record))
}

fn clear_stale(dir: &OwnedFd, names: &Names) -> Result<()> {
    let socket = entry(dir, &names.socket)?;
    let token = entry(dir, &names.token)?;
    let pid = entry(dir, &names.pid)?;
    for (stat, kind) in [
        (&socket, FileType::Socket),
        (&token, FileType::RegularFile),
        (&pid, FileType::RegularFile),
    ] {
        if let Some(stat) = stat {
            verify_file(stat, kind)?;
        }
    }
    let owner = if pid.is_some() {
        read_owner(dir, &names.pid)?
    } else {
        None
    };
    match owner {
        Some(owner) if !owner.is_stale()? => bail!("the recorded PTY host is still alive"),
        None if socket.is_some() => bail!("socket exists without a valid owner record"),
        _ => {}
    }
    // A crash mid-repair must never leave a socket without its owner record.
    for (stat, name) in [
        (socket, &names.socket),
        (token, &names.token),
        (pid, &names.pid),
    ] {
        if stat.is_some() {
            unlink(dir, name)?;
        }
    }
    Ok(())
}

#[derive(Default)]
struct Entries {
    // Keep the inodes pinned so inode number reuse cannot confuse cleanup.
    socket: Option<OwnedFd>,
    token: Option<File>,
    pid: Option<File>,
}

impl Entries {
    fn remove(&self, dir: &OwnedFd, names: &Names) -> rustix::io::Result<()> {
        unlink_owned(dir, &names.socket, self.socket.as_ref())?;
        unlink_owned(dir, &names.token, self.token.as_ref())?;
        unlink_owned(dir, &names.pid, self.pid.as_ref())
    }
}

fn unlink(dir: &OwnedFd, name: &str) -> rustix::io::Result<()> {
    match fs::unlinkat(dir, name, AtFlags::empty()) {
        Ok(()) | Err(Errno::NOENT) => Ok(()),
        Err(err) => Err(err),
    }
}

fn same_entry(dir: &OwnedFd, name: &str, fd: impl AsFd) -> rustix::io::Result<bool> {
    let ours = fs::fstat(fd)?;
    Ok(entry(dir, name)?
        .is_some_and(|stat| stat.st_dev == ours.st_dev && stat.st_ino == ours.st_ino))
}

fn unlink_owned(dir: &OwnedFd, name: &str, fd: Option<&impl AsFd>) -> rustix::io::Result<()> {
    if let Some(fd) = fd
        && same_entry(dir, name, fd)?
    {
        unlink(dir, name)?;
    }
    Ok(())
}

fn write_private(
    dir: &OwnedFd,
    name: &str,
    slot: &mut Option<File>,
    data: &[u8],
) -> io::Result<()> {
    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let fd = fs::openat(dir, name, flags, FILE_MODE)?;
    let file = slot.insert(File::from(fd));
    fs::fchmod(&*file, FILE_MODE)?;
    file.write_all(data)
}

struct Pending<'a> {
    dir: &'a OwnedFd,
    names: &'a Names,
    entries: Entries,
}

impl Pending<'_> {
    fn listen(&mut self, socket: UnixSocket) -> Result<UnixListener> {
        // A writer outside the lock can replace the path after bind. Only
        // enroll the node in rollback once it has passed verification.
        let (node, stat) = self.pin_socket().inspect_err(|_| self.discard_socket())?;
        verify_file(&stat, FileType::Socket)?;
        let node = self.entries.socket.insert(node);
        fs::chmod(fd_path(node), FILE_MODE)?;
        Ok(socket.listen(1024)?)
    }

    fn pin_socket(&self) -> rustix::io::Result<(OwnedFd, Stat)> {
        #[cfg(test)]
        if tests::FAIL_PIN.replace(false) {
            return Err(Errno::MFILE);
        }
        let node = fs::openat(self.dir, &self.names.socket, PATH_FLAGS, Mode::empty())?;
        let stat = fs::fstat(&node)?;
        Ok((node, stat))
    }

    /// Removes the bound socket when no descriptor could pin it for rollback. Without its owner
    /// record it would refuse every later start. A replacement that is no socket stays.
    fn discard_socket(&self) {
        let name = &self.names.socket;
        if let Ok(Some(stat)) = entry(self.dir, name)
            && verify_file(&stat, FileType::Socket).is_ok()
        {
            let _ = unlink(self.dir, name);
        }
    }
}

impl Drop for Pending<'_> {
    fn drop(&mut self) {
        let _ = self.entries.remove(self.dir, self.names);
    }
}

fn install(dir: &OwnedFd, names: &Names, owner: Owner) -> Result<(UnixListener, Entries, String)> {
    let mut bytes = [0; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let hex = b"0123456789abcdef";
    let mut token = String::with_capacity(64);
    for byte in bytes {
        token.push(char::from(hex[usize::from(byte >> 4)]));
        token.push(char::from(hex[usize::from(byte & 0xf)]));
    }

    let mut pending = Pending {
        dir,
        names,
        entries: Entries::default(),
    };
    let pid = format!("{} {}\n", owner.pid, owner.start);
    write_private(dir, &names.pid, &mut pending.entries.pid, pid.as_bytes())?;
    write_private(
        dir,
        &names.token,
        &mut pending.entries.token,
        token.as_bytes(),
    )?;
    // bind(2) has no bindat counterpart. Anchor the pathname at the locked
    // directory, just like the relative opens and unlinks above.
    let socket = UnixSocket::new_stream()?;
    socket.bind(fd_path(dir).join(&names.socket))?;
    let listener = pending.listen(socket)?;
    Ok((listener, std::mem::take(&mut pending.entries), token))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::fs::{self, DirBuilder};
    use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt, symlink};
    use std::os::unix::net::UnixListener as StdUnixListener;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const PORT: u16 = 4321;

    thread_local! {
        pub(super) static FAIL_PIN: Cell<bool> = const { Cell::new(false) };
    }

    struct TempConfig(PathBuf);

    impl TempConfig {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            loop {
                let n = NEXT.fetch_add(1, Ordering::Relaxed);
                let path =
                    std::env::temp_dir().join(format!("palmux-rf-{}-{n}", std::process::id()));
                match DirBuilder::new().mode(0o700).create(&path) {
                    Ok(()) => return Self(path),
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(e) => panic!("create test config: {e}"),
                }
            }
        }

        fn run(&self) -> PathBuf {
            self.0.join("run")
        }

        fn files(&self, port: u16) -> [PathBuf; 3] {
            ["sock", "token", "pid"].map(|ext| self.run().join(format!("pty-host-{port}.{ext}")))
        }

        fn seed(&self, record: &str, with_socket: bool) {
            DirBuilder::new().mode(0o700).create(self.run()).unwrap();
            let [socket, token, pid] = self.files(PORT);
            if with_socket {
                // Dropping a pathname listener leaves its socket entry behind.
                drop(StdUnixListener::bind(socket).unwrap());
            }
            fs::write(token, "fixture").unwrap();
            fs::write(pid, record).unwrap();
        }
    }

    impl Drop for TempConfig {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn mode(path: &Path) -> u32 {
        fs::symlink_metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[tokio::test]
    async fn private_run_files_and_normal_removal() {
        let config = TempConfig::new();
        let [socket, token, pid] = config.files(PORT);
        let (listener, run) = RunFiles::bind(&config.0, PORT).unwrap();
        assert_eq!(mode(&config.run()), 0o700);
        assert_eq!(mode(&socket), 0o600);
        assert_eq!(mode(&token), 0o600);
        assert_eq!(mode(&pid), 0o600);
        assert_eq!(fs::read_dir(config.run()).unwrap().count(), 3);
        assert_eq!(run.token().len(), 64);
        assert!(
            run.token()
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        );
        assert!(fs::read_to_string(&token).unwrap().trim_end_matches('\n') == run.token());
        let recorded = Owner::parse(&fs::read(&pid).unwrap()).unwrap();
        assert_eq!(recorded, Owner::current().unwrap());
        let _client = tokio::net::UnixStream::connect(&socket).await.unwrap();
        drop(listener.accept().await.unwrap());

        drop(listener);
        drop(run);
        assert_eq!(fs::read_dir(config.run()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn replaces_socket_for_exited_child() {
        let config = TempConfig::new();
        let mut child = Command::new("/bin/true").spawn().unwrap();
        let child_pid = Pid::from_raw(i32::try_from(child.id()).unwrap()).unwrap();
        let start = proc_stat(&fs::read(format!("/proc/{}/stat", child.id())).unwrap())
            .unwrap()
            .start;
        assert!(child.wait().unwrap().success());
        config.seed(&format!("{} {start}\n", child_pid.as_raw_nonzero()), true);

        let (listener, run) = RunFiles::bind(&config.0, PORT).unwrap();
        let [socket, token, pid] = config.files(PORT);
        assert!(socket.symlink_metadata().unwrap().file_type().is_socket());
        assert!(fs::read_to_string(token).unwrap().trim_end_matches('\n') == run.token());
        assert_eq!(
            Owner::parse(&fs::read(pid).unwrap()),
            Some(Owner::current().unwrap())
        );
        drop(listener);
        drop(run);
        assert_eq!(fs::read_dir(config.run()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn replaces_socket_before_exited_child_is_reaped() {
        use rustix::process::{WaitId, WaitIdOptions, waitid};

        let config = TempConfig::new();
        let mut child = Command::new("/bin/true").spawn().unwrap();
        let pid = Pid::from_raw(i32::try_from(child.id()).unwrap()).unwrap();
        let options = WaitIdOptions::EXITED | WaitIdOptions::NOWAIT;
        assert!(waitid(WaitId::Pid(pid), options).unwrap().is_some());
        let stat = fs::read(format!("/proc/{pid}/stat")).unwrap();
        let start = proc_stat(&stat).unwrap().start;
        config.seed(&format!("{pid} {start}\n"), true);

        let result = RunFiles::bind(&config.0, PORT);
        assert!(child.wait().unwrap().success());
        let (listener, _run) = result.unwrap();
        let _client = tokio::net::UnixStream::connect(&config.files(PORT)[0])
            .await
            .unwrap();
        drop(listener.accept().await.unwrap());
    }

    #[tokio::test]
    async fn replaces_socket_for_reused_pid() {
        let config = TempConfig::new();
        let owner = Owner::current().unwrap();
        config.seed(
            &format!("{} {}\n", owner.pid.as_raw_nonzero(), owner.start ^ 1),
            true,
        );
        let (_listener, _run) = RunFiles::bind(&config.0, PORT).unwrap();
    }

    #[tokio::test]
    async fn live_owner_wins_even_without_socket() {
        let config = TempConfig::new();
        let [socket, token, pid] = config.files(PORT);
        let (listener, run) = RunFiles::bind(&config.0, PORT).unwrap();
        let record = fs::read(&pid).unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        let _client = tokio::net::UnixStream::connect(&socket).await.unwrap();
        drop(listener.accept().await.unwrap());
        fs::remove_file(&socket).unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert!(!socket.exists());
        assert_eq!(fs::read(pid).unwrap(), record);
        assert!(fs::read_to_string(token).unwrap().trim_end_matches('\n') == run.token());
    }

    #[tokio::test]
    async fn refuses_socket_with_missing_or_invalid_pid_record() {
        let config = TempConfig::new();
        config.seed("0 123\n", true);
        let [socket, token, pid] = config.files(PORT);
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert_eq!(fs::read_to_string(&pid).unwrap(), "0 123\n");
        fs::write(&pid, "-1 123\n").unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert_eq!(fs::read_to_string(&pid).unwrap(), "-1 123\n");
        fs::remove_file(&pid).unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert!(socket.symlink_metadata().unwrap().file_type().is_socket());
        assert_eq!(fs::read_to_string(&token).unwrap(), "fixture");
        assert!(!pid.exists());
    }

    #[tokio::test]
    async fn simultaneous_binds_have_exactly_one_winner() {
        let config = TempConfig::new();
        let handle = tokio::runtime::Handle::current();
        let start = std::sync::Barrier::new(2);
        let bind = || {
            let _context = handle.enter();
            start.wait();
            RunFiles::bind(&config.0, PORT)
        };
        let (first, second) = std::thread::scope(|scope| {
            let first = scope.spawn(bind);
            let second = scope.spawn(bind);
            (first.join().unwrap(), second.join().unwrap())
        });
        assert_ne!(first.is_ok(), second.is_ok());
        let (listener, run) = first.or(second).unwrap();
        let [socket, token, _] = config.files(PORT);
        assert!(fs::read_to_string(token).unwrap().trim_end_matches('\n') == run.token());
        let _client = tokio::net::UnixStream::connect(&socket).await.unwrap();
        drop(listener.accept().await.unwrap());
    }

    #[tokio::test]
    async fn two_ports_are_independent() {
        let config = TempConfig::new();
        let (first, first_run) = RunFiles::bind(&config.0, PORT).unwrap();
        let (_second, second_run) = RunFiles::bind(&config.0, PORT + 1).unwrap();
        assert!(first_run.token() != second_run.token());
        drop(first);
        drop(first_run);
        assert!(config.files(PORT).iter().all(|p| !p.exists()));
        assert!(config.files(PORT + 1).iter().all(|p| p.exists()));
    }

    #[tokio::test]
    async fn refuses_wrong_paths_and_public_run_directory() {
        let config = TempConfig::new();
        assert!(RunFiles::bind(Path::new("relative"), PORT).is_err());
        assert!(RunFiles::bind(&config.0, 0).is_err());
        assert!(RunFiles::bind(&config.0.join("missing"), PORT).is_err());
        let invalid = config.0.join("invalid");
        fs::write(&invalid, "not a directory").unwrap();
        assert!(RunFiles::bind(&invalid, PORT).is_err());
        let real_dir = config.0.join("real");
        fs::create_dir(&real_dir).unwrap();
        let link = config.0.join("link");
        symlink(&real_dir, &link).unwrap();
        assert!(RunFiles::bind(&link.join("."), PORT).is_err());
        assert!(!real_dir.join("run").exists());
        symlink(&real_dir, config.run()).unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert_eq!(fs::read_dir(real_dir).unwrap().count(), 0);
        fs::remove_file(config.run()).unwrap();
        fs::create_dir(config.run()).unwrap();
        fs::set_permissions(config.run(), fs::Permissions::from_mode(0o755)).unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert_eq!(mode(&config.run()), 0o755);
    }

    #[tokio::test]
    async fn refuses_symlinked_run_file_without_touching_target() {
        let config = TempConfig::new();
        fs::create_dir(config.run()).unwrap();
        fs::set_permissions(config.run(), fs::Permissions::from_mode(0o700)).unwrap();
        let target = config.0.join("fixture");
        fs::write(&target, "untouched").unwrap();
        let [socket, token, pid] = config.files(PORT);
        symlink(&target, &token).unwrap();
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert!(token.symlink_metadata().unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(&target).unwrap(), "untouched");
        assert!(!socket.exists());
        assert!(!pid.exists());
    }

    #[tokio::test]
    async fn cleanup_preserves_changed_owner_and_replacement_files() {
        let config = TempConfig::new();
        let [socket, token, pid] = config.files(PORT);
        let (listener, run) = RunFiles::bind(&config.0, PORT).unwrap();
        let owner = Owner::current().unwrap();
        fs::write(
            &pid,
            format!("{} {}\n", owner.pid.as_raw_nonzero(), owner.start ^ 1),
        )
        .unwrap();
        drop(listener);
        drop(run);
        assert!(config.files(PORT).iter().all(|p| p.exists()));

        let (listener, run) = RunFiles::bind(&config.0, PORT).unwrap();
        fs::remove_file(&token).unwrap();
        fs::write(&token, "replacement").unwrap();
        drop(listener);
        drop(run);
        assert!(!socket.exists());
        assert!(!pid.exists());
        assert_eq!(fs::read_to_string(token).unwrap(), "replacement");
    }

    #[tokio::test]
    async fn failed_setup_rolls_back_only_its_own_files() {
        let config = TempConfig::new();
        let [socket, token, pid] = config.files(PORT);
        let dir = open_run_dir(&config.0).unwrap();
        let _lock = DirLock::new(&dir).unwrap();
        let owner = Owner::current().unwrap();
        let names = Names {
            socket: format!("pty-host-{PORT}.sock"),
            token: format!("pty-host-{PORT}.token"),
            pid: format!("pty-host-{PORT}.pid"),
        };

        fs::write(&token, "fixture").unwrap();
        assert!(install(&dir, &names, owner).is_err());
        assert_eq!(fs::read_to_string(&token).unwrap(), "fixture");
        assert!(!pid.exists());
        assert!(!socket.exists());

        fs::remove_file(&token).unwrap();
        let listener = StdUnixListener::bind(&socket).unwrap();
        assert!(install(&dir, &names, owner).is_err());
        assert!(!pid.exists());
        assert!(!token.exists());
        let _client = tokio::net::UnixStream::connect(&socket).await.unwrap();
        drop(listener.accept().unwrap());
    }

    #[tokio::test]
    async fn a_bound_socket_that_cannot_be_pinned_does_not_refuse_the_next_start() {
        let config = TempConfig::new();
        FAIL_PIN.set(true);
        assert!(RunFiles::bind(&config.0, PORT).is_err());
        assert!(!FAIL_PIN.get());
        assert!(
            config
                .files(PORT)
                .iter()
                .all(|p| p.symlink_metadata().is_err())
        );
        RunFiles::bind(&config.0, PORT).unwrap();
    }

    #[tokio::test]
    async fn rollback_preserves_an_unverified_socket_replacement() {
        let config = TempConfig::new();
        let [socket, token, pid] = config.files(PORT);
        let dir = open_run_dir(&config.0).unwrap();
        let _lock = DirLock::new(&dir).unwrap();
        let names = Names {
            socket: format!("pty-host-{PORT}.sock"),
            token: format!("pty-host-{PORT}.token"),
            pid: format!("pty-host-{PORT}.pid"),
        };
        let mut pending = Pending {
            dir: &dir,
            names: &names,
            entries: Entries::default(),
        };
        write_private(&dir, &names.pid, &mut pending.entries.pid, b"fixture").unwrap();
        write_private(&dir, &names.token, &mut pending.entries.token, b"fixture").unwrap();
        let bound = UnixSocket::new_stream().unwrap();
        bound.bind(&socket).unwrap();

        // A writer outside the lock replaces the node between bind and verification.
        fs::remove_file(&socket).unwrap();
        fs::write(&socket, "replacement").unwrap();
        assert!(pending.listen(bound).is_err());
        drop(pending);
        assert_eq!(fs::read_to_string(socket).unwrap(), "replacement");
        assert!(!token.exists());
        assert!(!pid.exists());
    }

    #[test]
    fn a_zombie_leader_alone_does_not_prove_the_whole_process_exited() {
        for (state, threads, exited) in [
            ("Z", "1", true),
            ("X", "1", true),
            ("Z", "2", false),
            ("Z", "?", false),
            ("T", "1", false),
            ("?", "1", false),
        ] {
            let stat = format!(
                "42 (cmd) {state} 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 {threads} 21 22222 23"
            );
            assert_eq!(proc_stat(stat.as_bytes()).unwrap().exited, exited, "{stat}");
        }
    }

    #[test]
    fn parses_start_time_after_last_parenthesis_at_field_22() {
        let stat = b"42 (command\xff) has (spaces) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22222 23";
        assert_eq!(proc_stat(stat).unwrap().start, 22222);
        assert!(proc_stat(b"42 (truncated) S 4 5").is_none());
        assert!(
            proc_stat(b"42 unclosed) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22222")
                .is_none()
        );
    }
}

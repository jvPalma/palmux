//! Framed I/O and bounded outbound buffering for one PTY host peer.

use std::{
    collections::VecDeque,
    io, mem,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use rustix::{
    io::Errno,
    net::{self, RecvFlags, SendFlags, Shutdown},
};
use thiserror::Error;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        UnixStream,
        unix::{OwnedReadHalf, OwnedWriteHalf},
    },
    sync::{Notify, watch},
    time::{Instant, sleep_until, timeout},
};

use crate::proto::{Frame, FrameDecoder, FrameError, HostMsg, encode_host};

const LIVE_BUDGET_BYTES: usize = 16 * 1024 * 1024;
/// Past this charge no session starts another PTY read, until the charge is under the low mark.
pub const OUTPUT_HIGH_WATER: usize = 4 * 1024 * 1024;
const OUTPUT_LOW_WATER: usize = 1024 * 1024;
/// How long the socket may take nothing while sessions wait for it.
pub const OUTPUT_STALL_MS: u64 = 5_000;
const MIN_ENTRY_BYTES: usize = 64;
const TAKEOVER_GRACE: Duration = Duration::from_millis(100);

#[cfg(test)]
thread_local! {
    /// The largest charge any queue of this test reached. Only an enqueue raises a charge.
    pub static PEAK_CHARGE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Split the peer; neither the outbox nor its subscriber clones own a socket half.
pub fn split(stream: UnixStream) -> (FrameReader, FrameWriter, Outbox) {
    let (read, write) = stream.into_split();
    let shared = Arc::new(Shared {
        queue: Mutex::default(),
        mode: watch::Sender::new(Mode::Open),
        paused: watch::Sender::new(false),
        work: Notify::new(),
    });
    (
        FrameReader {
            fd: read,
            shared: Arc::clone(&shared),
            decoder: FrameDecoder::default(),
            ready: VecDeque::new(),
            eof: false,
        },
        FrameWriter {
            fd: write,
            paused: shared.paused.subscribe(),
            shared: Arc::clone(&shared),
        },
        Outbox { shared },
    )
}

/// The peer's read half, decoder, and any complete frames from the last read.
pub struct FrameReader {
    fd: OwnedReadHalf,
    shared: Arc<Shared>,
    decoder: FrameDecoder,
    ready: VecDeque<Frame>,
    eof: bool,
}

impl FrameReader {
    /// Return one frame validated by `FrameDecoder`. Payload decoding and dispatch
    /// belong to the caller. `None` is clean EOF; errors are terminal.
    ///
    /// Safe to use in `select!`: bytes from completed reads are committed to the
    /// decoder before suspending again. During takeover, stop yielding frames but
    /// let the writer finish before reporting cancellation.
    pub async fn next_frame(&mut self) -> io::Result<Option<Frame>> {
        if self.eof {
            return Ok(None);
        }
        let mut mode = self.shared.mode.subscribe();
        let mut buf = [0; 8192];
        loop {
            let current = *mode.borrow();
            match current {
                Mode::Closed => {
                    self.clear();
                    return Err(io::Error::from(io::ErrorKind::ConnectionAborted));
                }
                Mode::Takeover(_) => {
                    self.clear();
                    wait_closed(&mut mode).await;
                }
                Mode::Open => {
                    if let Some(frame) = self.ready.pop_front() {
                        return Ok(Some(frame));
                    }
                    let read = tokio::select! {
                        biased;
                        _ = mode.wait_for(|state| *state != Mode::Open) => continue,
                        result = self.fd.read(&mut buf) => result,
                    };
                    let decoded = match read {
                        Ok(0) => match self.decoder.finish() {
                            Ok(()) => {
                                self.eof = true;
                                self.shared.close();
                                return Ok(None);
                            }
                            Err(err) => Err(io::Error::new(io::ErrorKind::UnexpectedEof, err)),
                        },
                        Ok(n) => self.decoder.push(&buf[..n]).map_err(invalid_frame),
                        Err(err) => Err(err),
                    };
                    match decoded {
                        Ok(frames) => self.ready = frames.into(),
                        Err(err) => {
                            self.clear();
                            self.shared.close();
                            return Err(err);
                        }
                    }
                }
            }
        }
    }

    fn clear(&mut self) {
        self.decoder = FrameDecoder::default();
        self.ready = VecDeque::new();
    }
}

impl Drop for FrameReader {
    fn drop(&mut self) {
        let mut queue = self.shared.lock();
        // A coordinator may retire the reader during takeover. Keep the write
        // half alive just long enough for the final control frame.
        if self.shared.current() == Mode::Open {
            let frames = self.shared.transition(&mut queue, Mode::Closed);
            drop(queue);
            drop(frames);
        }
    }
}

#[derive(Clone)]
pub struct Outbox {
    shared: Arc<Shared>,
}

#[derive(Debug, Eq, Error, PartialEq)]
pub enum EnqueueError {
    #[error("the outbound budget was exceeded and the peer was disconnected")]
    Overflow,
    #[error("the peer no longer accepts outbound frames")]
    Closed,
}

impl Outbox {
    /// Queue a complete encoded frame without waiting for socket I/O or for space.
    /// Charges the retained allocation (at least 64 bytes) until the write ends.
    pub fn try_enqueue(&self, wire: Vec<u8>) -> Result<(), EnqueueError> {
        let charge = wire.capacity().max(MIN_ENTRY_BYTES);
        let mut queue = self.shared.lock();
        if self.shared.current() != Mode::Open {
            return Err(EnqueueError::Closed);
        }
        if charge > LIVE_BUDGET_BYTES - queue.charged {
            let frames = self.shared.transition(&mut queue, Mode::Closed);
            drop(queue);
            drop(frames);
            return Err(EnqueueError::Overflow);
        }
        queue.charged += charge;
        #[cfg(test)]
        PEAK_CHARGE.set(PEAK_CHARGE.get().max(queue.charged));
        if queue.charged > OUTPUT_HIGH_WATER {
            self.shared.set_paused(true);
        }
        queue.frames.push_back(wire);
        drop(queue);
        self.shared.work.notify_one();
        Ok(())
    }

    /// True while the queue is too full for a session to read more from its PTY. Never true
    /// once the peer stopped accepting frames, so nothing waits for a connection that ended.
    pub fn paused(&self) -> watch::Receiver<bool> {
        self.shared.paused.subscribe()
    }

    /// Cancel immediately, including any active replay or takeover.
    pub fn close(&self) {
        self.shared.close();
    }

    /// Stop accepting frames and discard unsent output. The writer may wait up
    /// to 100 ms from this request for space, but still tries `superseded` at
    /// a frame boundary if scheduled late. Returns false if already closing.
    /// Keep polling the writer; the reader can be dropped, and `cancelled()`
    /// signals terminal closure.
    pub fn supersede(&self) -> bool {
        let mut queue = self.shared.lock();
        if self.shared.current() != Mode::Open {
            return false;
        }
        let frames = self
            .shared
            .transition(&mut queue, Mode::Takeover(Instant::now() + TAKEOVER_GRACE));
        drop(queue);
        drop(frames);
        true
    }

    /// Observe terminal cancellation, including writer completion after a soft
    /// takeover. Safe to use in `select!`, or after cancellation already occurred.
    pub async fn cancelled(&self) {
        wait_closed(&mut self.shared.mode.subscribe()).await;
    }
}

/// The sole owner of the peer's write half. Dropping it shuts down writes.
pub struct FrameWriter {
    fd: OwnedWriteHalf,
    paused: watch::Receiver<bool>,
    shared: Arc<Shared>,
}

impl FrameWriter {
    /// Write caller-supplied replay frames directly, then drain the live queue.
    /// Replay is not charged to the queue. Dropping this future closes the write
    /// half; a partially written frame can never be followed by a new frame.
    ///
    /// Explicit cancellation ends the loop successfully. Socket/encoding errors,
    /// a stalled takeover, and a peer that takes nothing while output is paused
    /// return an error and also close the write half.
    pub async fn run(
        mut self,
        replay: impl IntoIterator<Item = Result<Vec<u8>, FrameError>>,
    ) -> io::Result<()> {
        let mut mode = self.shared.mode.subscribe();
        {
            let mut replay = replay.into_iter();
            while self.shared.current() == Mode::Open {
                let Some(wire) = replay.next() else { break };
                if !self
                    .write(&wire.map_err(invalid_frame)?, &mut mode, false)
                    .await?
                {
                    break;
                }
            }
        }
        loop {
            match self.shared.next_output().await {
                Output::Live(wire) => {
                    let result = self.write(&wire, &mut mode, false).await;
                    drop(wire);
                    self.shared.release_in_flight();
                    result?;
                }
                Output::Superseded => {
                    let wire = encode_host(&HostMsg::Superseded).map_err(invalid_frame)?;
                    if self.write(&wire, &mut mode, true).await? {
                        self.discard_unread()?;
                    }
                    return Ok(());
                }
                Output::Closed => return Ok(()),
            }
        }
    }

    async fn write(
        &mut self,
        wire: &[u8],
        mode: &mut watch::Receiver<Mode>,
        final_frame: bool,
    ) -> io::Result<bool> {
        let current = *mode.borrow();
        let mut remaining = match current {
            Mode::Open => wire,
            Mode::Takeover(_) if final_frame => {
                // At a frame boundary, try once even if the deadline passed.
                // Tokio's cached readiness may not reflect space just freed.
                let sent = match net::send(
                    self.fd.as_ref(),
                    wire,
                    SendFlags::DONTWAIT | SendFlags::NOSIGNAL,
                ) {
                    Ok(n) => n,
                    Err(Errno::AGAIN | Errno::INTR) => 0,
                    Err(err) => return Err(err.into()),
                };
                if sent == wire.len() {
                    return Ok(true);
                }
                &wire[sent..]
            }
            Mode::Takeover(_) | Mode::Closed => return Ok(false),
        };
        // Go on with this frame if takeover begins in the middle of it: stop_write
        // resolves only on hard close or at the takeover deadline.
        while !remaining.is_empty() {
            let sent = tokio::select! {
                biased;
                result = stop_write(mode) => return result.map(|()| false),
                result = self.fd.write(remaining) => result?,
                () = stalled(&mut self.paused) => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "PTY peer stopped reading",
                    ));
                }
            };
            if sent == 0 {
                return Err(io::ErrorKind::WriteZero.into());
            }
            remaining = &remaining[sent..];
        }
        Ok(true)
    }

    fn discard_unread(&self) -> io::Result<()> {
        let socket = self.fd.as_ref();
        // Linux resets a Unix stream on close if input is still queued. Stop
        // new input first, then drain the bounded queue without the decoder.
        net::shutdown(socket, Shutdown::Read)?;
        let mut buf = [0; 8192];
        loop {
            match net::recv(socket, &mut buf[..], RecvFlags::DONTWAIT) {
                Ok((_, 0)) | Err(Errno::AGAIN) => return Ok(()),
                Ok(_) | Err(Errno::INTR) => {}
                Err(err) => return Err(err.into()),
            }
        }
    }
}

impl Drop for FrameWriter {
    fn drop(&mut self) {
        self.shared.close();
        self.shared.release_in_flight();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Open,
    Takeover(Instant),
    Closed,
}

#[derive(Default)]
struct Queue {
    frames: VecDeque<Vec<u8>>,
    charged: usize,
    in_flight: usize,
}

enum Output {
    Live(Vec<u8>),
    Superseded,
    Closed,
}

struct Shared {
    queue: Mutex<Queue>,
    mode: watch::Sender<Mode>,
    paused: watch::Sender<bool>,
    work: Notify,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, Queue> {
        self.queue
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn current(&self) -> Mode {
        *self.mode.borrow()
    }

    // Call with the queue locked, so the flag always follows the latest charge.
    fn set_paused(&self, paused: bool) {
        self.paused
            .send_if_modified(|current| mem::replace(current, paused) != paused);
    }

    fn release_in_flight(&self) {
        let mut queue = self.lock();
        queue.charged -= mem::take(&mut queue.in_flight);
        if queue.charged < OUTPUT_LOW_WATER {
            self.set_paused(false);
        }
    }

    // Serialize mode changes with enqueue/dequeue. Detach the backlog inside
    // the lock but deallocate it outside the lock, never awaiting with it held.
    fn transition(&self, queue: &mut Queue, mode: Mode) -> VecDeque<Vec<u8>> {
        let frames = mem::take(&mut queue.frames);
        queue.charged = queue.in_flight;
        self.mode.send_replace(mode);
        self.set_paused(false);
        self.work.notify_one();
        frames
    }

    fn close(&self) {
        let mut queue = self.lock();
        if self.current() != Mode::Closed {
            let frames = self.transition(&mut queue, Mode::Closed);
            drop(queue);
            drop(frames);
        }
    }

    async fn next_output(&self) -> Output {
        loop {
            {
                let mut queue = self.lock();
                match self.current() {
                    Mode::Closed => return Output::Closed,
                    Mode::Takeover(_) => return Output::Superseded,
                    Mode::Open => {
                        if let Some(wire) = queue.frames.pop_front() {
                            queue.in_flight = wire.capacity().max(MIN_ENTRY_BYTES);
                            return Output::Live(wire);
                        }
                    }
                }
            }
            // Exactly one consumer; notify_one retains a permit even if the
            // producer signals between checking the queue and awaiting here.
            self.work.notified().await;
        }
    }
}

async fn wait_closed(mode: &mut watch::Receiver<Mode>) {
    let _ = mode.wait_for(|state| *state == Mode::Closed).await;
}

/// Resolves once output was paused for the whole stall time, counted from this call at the
/// earliest. The clock runs through the entire pause and not only above the high mark: a peer
/// that stops with the charge between the marks holds the shells back just the same.
async fn stalled(paused: &mut watch::Receiver<bool>) {
    const STALL: Duration = Duration::from_millis(OUTPUT_STALL_MS);
    loop {
        let _ = paused.wait_for(|paused| *paused).await;
        if timeout(STALL, paused.wait_for(|paused| !paused))
            .await
            .is_err()
        {
            return;
        }
    }
}

async fn stop_write(mode: &mut watch::Receiver<Mode>) -> io::Result<()> {
    loop {
        let current = *mode.borrow_and_update();
        match current {
            Mode::Closed => return Ok(()),
            Mode::Open => {
                let _ = mode.changed().await;
            }
            Mode::Takeover(deadline) => {
                if Instant::now() < deadline {
                    tokio::select! {
                        biased;
                        _ = mode.changed() => continue,
                        _ = sleep_until(deadline) => {},
                    }
                }
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "PTY peer takeover timed out",
                ));
            }
        }
    }
}

fn invalid_frame(err: FrameError) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{
        FrameKind, Gen, HostSession, MAX_RING_CHUNK, Owner, PTY_HOST_PROTOCOL, ServerMsg,
        SessionId, SessionKey, decode_data, decode_host, decode_server, encode_data, encode_server,
    };
    use std::{
        future::{Future, poll_fn},
        task::Poll,
    };
    use tokio::time::sleep;

    async fn assert_pending<F: Future>(mut future: std::pin::Pin<&mut F>) {
        poll_fn(|cx| {
            assert!(future.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        })
        .await;
    }

    fn key() -> SessionKey {
        SessionKey {
            id: SessionId::new("tab").unwrap(),
            generation: Gen::new("0123abcd").unwrap(),
        }
    }

    #[tokio::test]
    async fn fragmented_read_survives_cancellation_and_retains_coalesced_frames() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (mut reader, _writer, outbox) = split(host);
        let hello = ServerMsg::Hello {
            token: "local-test".into(),
            protocol: PTY_HOST_PROTOCOL.into(),
            owner: Some(Owner::new("0123456789abcdef").unwrap()),
            reconnect: Some(false),
        };
        let wire = encode_server(&hello).unwrap();
        peer.write_all(&wire[..3]).await.unwrap();
        reader.fd.readable().await.unwrap();
        {
            let mut read = std::pin::pin!(reader.next_frame());
            assert_pending(read.as_mut()).await;
        }
        assert!(reader.decoder.finish().is_err());

        let mut tail = wire[3..].to_vec();
        tail.extend(encode_server(&ServerMsg::Shutdown).unwrap());
        peer.write_all(&tail).await.unwrap();
        peer.shutdown().await.unwrap();
        let first = reader.next_frame().await.unwrap().unwrap();
        assert_eq!(decode_server(&first.payload).unwrap(), hello);
        assert_eq!(reader.ready.len(), 1);
        let second = reader.next_frame().await.unwrap().unwrap();
        assert_eq!(decode_server(&second.payload).unwrap(), ServerMsg::Shutdown);
        assert_eq!(reader.next_frame().await.unwrap(), None);
        assert_eq!(reader.next_frame().await.unwrap(), None);
        outbox.cancelled().await;
    }

    #[tokio::test]
    async fn truncated_eof_is_an_error_and_discards_the_outbox() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (mut reader, _writer, outbox) = split(host);
        let actor = outbox.clone();
        actor
            .try_enqueue(encode_host(&HostMsg::Ready).unwrap())
            .unwrap();
        let wire = encode_server(&ServerMsg::Shutdown).unwrap();
        peer.write_all(&wire[..wire.len() - 1]).await.unwrap();
        peer.shutdown().await.unwrap();
        let err = reader.next_frame().await.unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
        assert!(matches!(
            err.get_ref().unwrap().downcast_ref::<FrameError>(),
            Some(FrameError::TruncatedFrame)
        ));
        assert_eq!(actor.try_enqueue(vec![0]), Err(EnqueueError::Closed));
        assert!(actor.shared.lock().frames.is_empty());
    }

    #[tokio::test]
    async fn malformed_header_terminates_the_reader() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (mut reader, _writer, outbox) = split(host);
        peer.write_all(&[0, 0, 0, 1, 0xff]).await.unwrap();
        assert_eq!(
            reader.next_frame().await.unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        outbox.cancelled().await;
        assert_eq!(
            reader.next_frame().await.unwrap_err().kind(),
            io::ErrorKind::ConnectionAborted
        );
    }

    #[tokio::test]
    async fn large_replay_precedes_queued_live_and_control_frames() {
        const CHUNKS: usize = LIVE_BUDGET_BYTES / MAX_RING_CHUNK + 1;
        let (host, peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        let (mut peer, _peer_writer, _peer_outbox) = split(peer);
        let key = key();
        let title = HostMsg::Title {
            key: key.clone(),
            title: "live title".into(),
        };
        outbox
            .try_enqueue(encode_data(FrameKind::Live, &key, b"live").unwrap())
            .unwrap();
        outbox.try_enqueue(encode_host(&title).unwrap()).unwrap();
        let welcome = HostMsg::Welcome {
            protocol: PTY_HOST_PROTOCOL.into(),
            scrollback_bytes: Some(0),
            sessions: vec![HostSession {
                key: key.clone(),
                pid: 1,
                cols: 80,
                rows: 24,
                ring_bytes: CHUNKS * MAX_RING_CHUNK,
                trimmed: false,
                modes: Vec::new(),
                title: String::new(),
                closing: false,
                exit: None,
            }],
        };
        let end = HostMsg::RingEnd { key: key.clone() };
        let ring = vec![0x88; MAX_RING_CHUNK];
        let replay = std::iter::once(encode_host(&welcome))
            .chain((0..CHUNKS).map(|_| encode_data(FrameKind::Ring, &key, &ring)))
            .chain([encode_host(&end), encode_host(&HostMsg::Ready)]);
        let receive = async {
            let first = peer.next_frame().await.unwrap().unwrap();
            assert_eq!(decode_host(&first.payload).unwrap(), welcome);
            for _ in 0..CHUNKS {
                let frame = peer.next_frame().await.unwrap().unwrap();
                assert_eq!(frame.kind, FrameKind::Ring);
                assert_eq!(
                    decode_data(frame.kind, &frame.payload).unwrap(),
                    (key.clone(), ring.as_slice())
                );
            }
            for msg in [end, HostMsg::Ready] {
                let frame = peer.next_frame().await.unwrap().unwrap();
                assert_eq!(decode_host(&frame.payload).unwrap(), msg);
            }
            let live = peer.next_frame().await.unwrap().unwrap();
            assert_eq!(live.kind, FrameKind::Live);
            assert_eq!(
                decode_data(live.kind, &live.payload).unwrap(),
                (key.clone(), b"live".as_slice())
            );
            let event = peer.next_frame().await.unwrap().unwrap();
            assert_eq!(decode_host(&event.payload).unwrap(), title);
            outbox.close();
            assert_eq!(peer.next_frame().await.unwrap(), None);
        };
        let (result, ()) = tokio::join!(writer.run(replay), receive);
        result.unwrap();
    }

    // Fill the socket without consuming Tokio's writable notification. That lets
    // the next poll try a write even if the peer frees only one chunk of space.
    const FILL_CHUNK: usize = 8192;

    async fn saturate(writer: &FrameWriter) {
        writer.fd.writable().await.unwrap();
        loop {
            match rustix::io::write(writer.fd.as_ref(), &[0; FILL_CHUNK]) {
                Ok(n) => assert_ne!(n, 0),
                Err(rustix::io::Errno::AGAIN) => return,
                Err(err) => panic!("socket fill failed: {err}"),
            }
        }
    }

    #[tokio::test]
    async fn overflow_counts_the_frame_blocked_in_write_all() {
        let (host, _peer) = UnixStream::pair().unwrap();
        let (mut reader, writer, outbox) = split(host);
        let actor = outbox.clone();
        saturate(&writer).await;
        let raw = vec![0x43; LIVE_BUDGET_BYTES / 3];
        let wire = encode_data(FrameKind::Live, &key(), &raw).unwrap();
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        actor.try_enqueue(wire.clone()).unwrap();
        assert_pending(run.as_mut()).await;
        assert!(outbox.shared.lock().frames.is_empty());
        assert_eq!(outbox.shared.lock().charged, wire.len());
        actor.try_enqueue(wire.clone()).unwrap();
        assert_eq!(actor.try_enqueue(wire), Err(EnqueueError::Overflow));
        assert!(outbox.shared.lock().frames.is_empty());
        outbox.cancelled().await;
        assert_eq!(
            reader.next_frame().await.unwrap_err().kind(),
            io::ErrorKind::ConnectionAborted
        );
        run.await.unwrap();
    }

    #[tokio::test]
    async fn output_pauses_past_the_high_mark_until_the_charge_is_under_the_low_mark() {
        const FRAME: usize = 256 * 1024;
        const FRAMES: usize = OUTPUT_HIGH_WATER / FRAME;
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        let paused = outbox.paused();
        for _ in 0..FRAMES {
            outbox.try_enqueue(vec![0; FRAME]).unwrap();
        }
        assert!(!*paused.borrow());
        outbox.try_enqueue(vec![0; FRAME]).unwrap();
        assert!(*paused.borrow());
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        let read_everything = async {
            let mut still_paused = 0;
            let mut buf = vec![0; FRAME];
            for _ in 0..=FRAMES {
                peer.read_exact(&mut buf).await.unwrap();
                let charged = outbox.shared.lock().charged;
                assert_eq!(*paused.borrow(), charged >= OUTPUT_LOW_WATER, "{charged}");
                still_paused += usize::from(*paused.borrow());
            }
            still_paused
        };
        tokio::select! {
            result = run.as_mut() => panic!("the writer ended: {result:?}"),
            still_paused = read_everything => assert!(still_paused > FRAMES / 2),
        }
        assert!(!*paused.borrow());
    }

    #[rstest::rstest]
    #[case::closed(|outbox: &Outbox| outbox.close())]
    #[case::taken_over(|outbox: &Outbox| assert!(outbox.supersede()))]
    #[tokio::test]
    async fn the_end_of_a_connection_releases_every_paused_session(#[case] end: fn(&Outbox)) {
        let (host, _peer) = UnixStream::pair().unwrap();
        let (_reader, _writer, outbox) = split(host);
        let (mut first, mut second) = (outbox.paused(), outbox.paused());
        outbox.try_enqueue(vec![0; OUTPUT_HIGH_WATER + 1]).unwrap();
        let mut released = std::pin::pin!(async {
            tokio::join!(first.wait_for(|held| !held), second.wait_for(|held| !held))
        });
        assert_pending(released.as_mut()).await;
        end(&outbox);
        let (first, second) = timeout(Duration::from_secs(5), released)
            .await
            .expect("a session stayed paused");
        assert!(first.is_ok() && second.is_ok());
        assert_eq!(outbox.try_enqueue(vec![0]), Err(EnqueueError::Closed));
        assert!(!*outbox.paused().borrow());
    }

    #[rstest::rstest]
    #[case::live(None)]
    #[case::replay(Some(Ok(vec![0; MAX_RING_CHUNK])))]
    #[tokio::test(start_paused = true)]
    async fn a_peer_that_takes_nothing_is_cut_off_after_the_stall_time(
        #[case] replay: Option<Result<Vec<u8>, FrameError>>,
    ) {
        const STALL: Duration = Duration::from_millis(OUTPUT_STALL_MS);
        const TICK: Duration = Duration::from_millis(1);
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        let run = tokio::spawn(writer.run(replay));
        // A full socket alone is no reason to close: nothing is waiting for it.
        outbox.try_enqueue(vec![0; OUTPUT_HIGH_WATER]).unwrap();
        sleep(10 * STALL).await;
        outbox.try_enqueue(vec![0; MIN_ENTRY_BYTES]).unwrap();
        sleep(STALL - TICK).await;
        assert!(!run.is_finished());
        // What the peer takes starts the time over.
        let unread = rustix::io::ioctl_fionread(&peer).unwrap();
        tokio::io::copy(&mut (&mut peer).take(unread), &mut tokio::io::sink())
            .await
            .unwrap();
        sleep(STALL - TICK).await;
        assert!(!run.is_finished());
        assert!(rustix::io::ioctl_fionread(&peer).unwrap() > 0);
        sleep(2 * TICK).await;
        assert!(
            run.is_finished(),
            "a peer that takes nothing kept its connection"
        );
        assert_eq!(
            run.await.unwrap().unwrap_err().kind(),
            io::ErrorKind::TimedOut
        );
        outbox.cancelled().await;
        assert!(!*outbox.paused().borrow());
    }

    #[tokio::test(start_paused = true)]
    async fn a_peer_that_stops_between_the_marks_is_cut_off_too() {
        const FRAME: usize = OUTPUT_HIGH_WATER / 2;
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        for _ in 0..3 {
            outbox.try_enqueue(vec![0; FRAME]).unwrap();
        }
        let run = tokio::spawn(writer.run(std::iter::empty()));
        peer.read_exact(&mut vec![0; FRAME + FRAME / 2])
            .await
            .unwrap();
        // The queue is back under the high mark, and the sessions are still paused.
        assert_eq!(outbox.shared.lock().charged, OUTPUT_HIGH_WATER);
        assert!(*outbox.paused().borrow());
        sleep(Duration::from_millis(OUTPUT_STALL_MS + 1)).await;
        assert!(run.is_finished(), "the sessions stay paused for good");
        assert!(!*outbox.paused().borrow());
    }

    #[tokio::test]
    async fn small_entries_are_charged_and_reader_drop_clears_subscribers() {
        let (host, _peer) = UnixStream::pair().unwrap();
        let (reader, _writer, outbox) = split(host);
        let actor = outbox.clone();
        let wire = encode_host(&HostMsg::Ready).unwrap();
        assert!(wire.len() < MIN_ENTRY_BYTES);
        actor.try_enqueue(wire).unwrap();
        assert_eq!(outbox.shared.lock().charged, MIN_ENTRY_BYTES);
        drop(reader);
        outbox.cancelled().await;
        assert!(outbox.shared.lock().frames.is_empty());
        assert_eq!(actor.try_enqueue(vec![0]), Err(EnqueueError::Closed));
    }

    #[tokio::test]
    async fn close_wakes_idle_writer_reader_and_cancellation_observer() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (mut reader, writer, outbox) = split(host);
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        let mut read = std::pin::pin!(reader.next_frame());
        let mut cancelled = std::pin::pin!(outbox.cancelled());
        assert_pending(run.as_mut()).await;
        assert_pending(read.as_mut()).await;
        assert_pending(cancelled.as_mut()).await;
        outbox.close();
        let (result, frame, ()) = tokio::join!(run, read, cancelled);
        result.unwrap();
        assert_eq!(frame.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn takeover_wakes_idle_writer_and_sends_superseded_then_eof() {
        let (host, peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        let (mut peer, _peer_writer, _peer_outbox) = split(peer);
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        assert!(outbox.supersede());
        assert!(!outbox.supersede());
        assert_eq!(
            outbox.try_enqueue(encode_host(&HostMsg::Ready).unwrap()),
            Err(EnqueueError::Closed)
        );
        run.await.unwrap();
        let frame = peer.next_frame().await.unwrap().unwrap();
        assert_eq!(decode_host(&frame.payload).unwrap(), HostMsg::Superseded);
        assert_eq!(peer.next_frame().await.unwrap(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn late_idle_writer_still_sends_superseded_then_eof() {
        let (host, peer) = UnixStream::pair().unwrap();
        let (reader, writer, outbox) = split(host);
        let (mut peer, _peer_writer, _peer_outbox) = split(peer);
        writer.fd.writable().await.unwrap();
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        assert!(outbox.supersede());
        drop(reader);
        tokio::time::advance(TAKEOVER_GRACE * 2).await;
        run.await.unwrap();
        let frame = peer.next_frame().await.unwrap().unwrap();
        assert_eq!(decode_host(&frame.payload).unwrap(), HostMsg::Superseded);
        assert_eq!(peer.next_frame().await.unwrap(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn takeover_with_unread_input_survives_coordinator_dropping_reader() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (reader, writer, outbox) = split(host);
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        assert!(outbox.supersede());
        drop(reader);
        peer.write_all(&encode_data(FrameKind::Live, &key(), &[1; 16_384]).unwrap())
            .await
            .unwrap();
        let start = Instant::now();
        run.await.unwrap();
        assert!(start.elapsed() <= TAKEOVER_GRACE + Duration::from_millis(1));
        let (mut peer, _peer_writer, _peer_outbox) = split(peer);
        let frame = peer.next_frame().await.unwrap().unwrap();
        assert_eq!(decode_host(&frame.payload).unwrap(), HostMsg::Superseded);
        assert_eq!(peer.next_frame().await.unwrap(), None);
    }

    #[tokio::test(start_paused = true)]
    async fn takeover_finishes_a_started_frame_before_the_final_control() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        let live_key = key();
        let raw = vec![0x88; 4 * MAX_RING_CHUNK];
        let wire = encode_data(FrameKind::Live, &live_key, &raw).unwrap();
        // Free one chunk, not the whole socket. Check the actual prefix written
        // while the writer stays parked, then strip only the remaining filler.
        saturate(&writer).await;
        peer.read_exact(&mut [0; FILL_CHUNK]).await.unwrap();
        let filler = rustix::io::ioctl_fionread(&peer).unwrap();
        let frame_len = wire.len() as u64;
        outbox.try_enqueue(wire).unwrap();
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        let sent = rustix::io::ioctl_fionread(&peer).unwrap() - filler;
        assert!((1..frame_len).contains(&sent));
        assert!(outbox.shared.lock().frames.is_empty());
        assert!(outbox.shared.lock().charged > 0);
        tokio::io::copy(&mut (&mut peer).take(filler), &mut tokio::io::sink())
            .await
            .unwrap();
        let (mut peer, _peer_writer, _peer_outbox) = split(peer);
        outbox
            .try_enqueue(encode_host(&HostMsg::Ready).unwrap())
            .unwrap();
        assert!(outbox.supersede());
        let receive = async {
            let first = peer.next_frame().await.unwrap().unwrap();
            assert_eq!(first.kind, FrameKind::Live);
            assert_eq!(
                decode_data(first.kind, &first.payload).unwrap(),
                (live_key, raw.as_slice())
            );
            let last = peer.next_frame().await.unwrap().unwrap();
            assert_eq!(decode_host(&last.payload).unwrap(), HostMsg::Superseded);
            assert_eq!(peer.next_frame().await.unwrap(), None);
        };
        let (result, ()) = tokio::join!(run, receive);
        result.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn late_idle_writer_does_not_wait_for_a_full_socket() {
        let (host, _peer) = UnixStream::pair().unwrap();
        let (reader, writer, outbox) = split(host);
        saturate(&writer).await;
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        assert!(outbox.supersede());
        drop(reader);
        tokio::time::advance(TAKEOVER_GRACE * 2).await;
        let resumed = Instant::now();
        assert_eq!(run.await.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert_eq!(Instant::now(), resumed);
    }

    #[tokio::test(start_paused = true)]
    async fn late_idle_writer_sends_when_tokio_has_not_seen_space_yet() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (reader, writer, outbox) = split(host);
        saturate(&writer).await;
        assert_eq!(
            writer.fd.try_write(&[0]).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        assert!(outbox.supersede());
        drop(reader);
        tokio::time::advance(TAKEOVER_GRACE * 2).await;

        // Free space and poll the writer without letting the reactor see it.
        assert_eq!(
            rustix::io::read(&peer, &mut [0; FILL_CHUNK]).unwrap(),
            FILL_CHUNK
        );
        assert_eq!(
            writer.fd.try_write(&[]).unwrap_err().kind(),
            io::ErrorKind::WouldBlock
        );
        let filler = rustix::io::ioctl_fionread(&peer).unwrap();
        writer.run(std::iter::empty()).await.unwrap();

        let mut contents = Vec::new();
        peer.read_to_end(&mut contents).await.unwrap();
        assert_eq!(
            &contents[filler as usize..],
            &encode_host(&HostMsg::Superseded).unwrap()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn expired_takeover_never_appends_superseded_to_a_partial_frame() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (reader, writer, outbox) = split(host);
        saturate(&writer).await;
        peer.read_exact(&mut [0; FILL_CHUNK]).await.unwrap();
        let filler = rustix::io::ioctl_fionread(&peer).unwrap();
        let wire = encode_data(FrameKind::Live, &key(), &vec![0x88; 4 * MAX_RING_CHUNK]).unwrap();
        outbox.try_enqueue(wire.clone()).unwrap();
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        let sent = (rustix::io::ioctl_fionread(&peer).unwrap() - filler) as usize;
        assert!((1..wire.len()).contains(&sent));
        assert!(outbox.supersede());
        drop(reader);
        tokio::time::advance(TAKEOVER_GRACE * 2).await;

        // The socket has room again, but the incomplete frame has expired.
        let mut contents = vec![0; (filler as usize) + sent];
        peer.read_exact(&mut contents).await.unwrap();
        assert_eq!(&contents[filler as usize..], &wire[..sent]);
        assert_eq!(run.await.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn stalled_replay_cannot_delay_takeover_beyond_the_deadline() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        saturate(&writer).await;
        let mut run = std::pin::pin!(writer.run([encode_host(&HostMsg::Ready)]));
        assert_pending(run.as_mut()).await;
        let start = Instant::now();
        assert!(outbox.supersede());
        assert_pending(run.as_mut()).await;
        tokio::time::advance(TAKEOVER_GRACE).await;
        assert_eq!(run.await.unwrap_err().kind(), io::ErrorKind::TimedOut);
        assert!(Instant::now() - start <= TAKEOVER_GRACE + Duration::from_millis(1));
        outbox.cancelled().await;
        let mut contents = Vec::new();
        peer.read_to_end(&mut contents).await.unwrap();
        assert!(!contents.is_empty());
        assert!(contents.iter().all(|&b| b == 0));
    }

    #[tokio::test]
    async fn dropping_the_writer_future_releases_memory_and_shuts_down_write_half() {
        let (host, mut peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        {
            let mut run = std::pin::pin!(writer.run(std::iter::empty()));
            assert_pending(run.as_mut()).await;
            outbox
                .try_enqueue(encode_host(&HostMsg::Ready).unwrap())
                .unwrap();
        }
        outbox.cancelled().await;
        assert!(outbox.shared.lock().frames.is_empty());
        assert_eq!(peer.read(&mut [0]).await.unwrap(), 0);
    }
}

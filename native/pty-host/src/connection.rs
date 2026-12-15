//! Framed I/O and bounded outbound buffering for one PTY host peer.

use std::{
    collections::VecDeque,
    io, mem,
    sync::{Arc, Mutex, MutexGuard},
    time::Duration,
};

use thiserror::Error;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{
        UnixStream,
        unix::{OwnedReadHalf, OwnedWriteHalf},
    },
    sync::{Notify, watch},
    time::{Instant, sleep_until},
};

use crate::proto::{Frame, FrameDecoder, FrameError, HostMsg, encode_host};

const LIVE_BUDGET_BYTES: usize = 16 * 1024 * 1024;
const MIN_ENTRY_BYTES: usize = 64;
const TAKEOVER_GRACE: Duration = Duration::from_millis(100);

/// Split the peer; neither the outbox nor its subscriber clones own a socket half.
pub fn split(stream: UnixStream) -> (FrameReader, FrameWriter, Outbox) {
    let (read, write) = stream.into_split();
    let shared = Arc::new(Shared {
        queue: Mutex::default(),
        mode: watch::Sender::new(Mode::Open),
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
        queue.frames.push_back(wire);
        drop(queue);
        self.shared.work.notify_one();
        Ok(())
    }

    /// Cancel immediately, including any active replay or takeover.
    pub fn close(&self) {
        self.shared.close();
    }

    /// Stop accepting frames and discard unsent output. The writer has 100 ms
    /// from this request to complete its current frame and write `superseded`.
    /// Returns false if the peer is already closing. Keep polling the writer;
    /// the reader can be dropped, and `cancelled()` signals terminal closure.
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
    shared: Arc<Shared>,
}

impl FrameWriter {
    /// Write caller-supplied replay frames directly, then drain the live queue.
    /// Replay is not charged to the queue. Dropping this future closes the write
    /// half; a partially written frame can never be followed by a new frame.
    ///
    /// Explicit cancellation ends the loop successfully. Socket/encoding errors
    /// and a stalled takeover return an error and also close the write half.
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
                    self.shared.lock().release_in_flight();
                    result?;
                }
                Output::Superseded => {
                    let wire = encode_host(&HostMsg::Superseded).map_err(invalid_frame)?;
                    self.write(&wire, &mut mode, true).await?;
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
        match *mode.borrow() {
            Mode::Closed => return Ok(false),
            Mode::Takeover(_) if !final_frame => return Ok(false),
            Mode::Open | Mode::Takeover(_) => {}
        }
        // Keep this write_all future intact if takeover begins mid-frame. The
        // other branch resolves only on hard close or at the takeover deadline.
        tokio::select! {
            biased;
            result = stop_write(mode) => result.map(|()| false),
            result = self.fd.write_all(wire) => result.map(|()| true),
        }
    }
}

impl Drop for FrameWriter {
    fn drop(&mut self) {
        self.shared.close();
        self.shared.lock().release_in_flight();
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

impl Queue {
    fn release_in_flight(&mut self) {
        self.charged -= mem::take(&mut self.in_flight);
    }
}

enum Output {
    Live(Vec<u8>),
    Superseded,
    Closed,
}

struct Shared {
    queue: Mutex<Queue>,
    mode: watch::Sender<Mode>,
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

    // Serialize mode changes with enqueue/dequeue. Detach the backlog inside
    // the lock but deallocate it outside the lock, never awaiting with it held.
    fn transition(&self, queue: &mut Queue, mode: Mode) -> VecDeque<Vec<u8>> {
        let frames = mem::take(&mut queue.frames);
        queue.charged = queue.in_flight;
        self.mode.send_replace(mode);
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
        FrameKind, Gen, HostSession, MAX_RING_CHUNK, PTY_HOST_PROTOCOL, ServerMsg, SessionId,
        SessionKey, decode_data, decode_host, decode_server, encode_data, encode_server,
    };
    use std::{
        future::{Future, poll_fn},
        task::Poll,
    };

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

    // Saturate an owned socket using readiness rather than assuming a kernel send-buffer size.
    async fn saturate(writer: &FrameWriter) {
        writer.fd.writable().await.unwrap();
        loop {
            match writer.fd.try_write(&[0; 8192]) {
                Ok(n) => assert_ne!(n, 0),
                Err(err) if err.kind() == io::ErrorKind::WouldBlock => return,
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
    async fn takeover_finishes_a_started_frame_before_the_final_control() {
        let (host, peer) = UnixStream::pair().unwrap();
        let (_reader, writer, outbox) = split(host);
        let (mut peer, _peer_writer, _peer_outbox) = split(peer);
        let live_key = key();
        let raw = vec![0x88; 4 * MAX_RING_CHUNK];
        let wire = encode_data(FrameKind::Live, &live_key, &raw).unwrap();
        writer.fd.writable().await.unwrap();
        outbox.try_enqueue(wire).unwrap();
        let mut run = std::pin::pin!(writer.run(std::iter::empty()));
        assert_pending(run.as_mut()).await;
        assert!(outbox.shared.lock().frames.is_empty());
        assert!(outbox.shared.lock().charged > 0);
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

//! D1 framing and messages for the local PTY host protocol.

use std::{collections::BTreeMap, str};

use serde::{
    Deserialize, Deserializer, Serialize,
    de::{DeserializeOwned, Error as _},
};
use serde_json::Number;
use thiserror::Error;

pub const PTY_HOST_PROTOCOL: u32 = 1;
pub const MAX_RING_CHUNK: usize = 1024 * 1024;
const MAX_FRAME_LENGTH: usize = 8 * 1024 * 1024;
const GEN_LENGTH: usize = 8;
const OWNER_LENGTH: usize = 16;

#[derive(Debug, Error)]
pub enum FrameError {
    #[error("frame length must include a kind byte")]
    EmptyFrame,
    #[error("frame body exceeds 8 MiB")]
    TooLong,
    #[error("unknown frame kind {0}")]
    UnknownKind(u8),
    #[error("stream ended with a truncated frame")]
    TruncatedFrame,
    #[error("expected live or ring data kind")]
    NotData,
    #[error("id must contain 1–255 UTF-8 bytes")]
    BadId,
    #[error("generation must contain eight lowercase ASCII hex bytes")]
    BadGen,
    #[error("owner must contain sixteen lowercase ASCII hex bytes")]
    BadOwner,
    #[error("this protocol requires the field {0}")]
    MissingField(&'static str),
    /// Carries the pair, so the host can refuse this spawn instead of dropping the peer.
    #[error("restore command contains a control character")]
    ControlInRestoreCommand(SessionKey),
    #[error("invalid UTF-8: {0}")]
    InvalidUtf8(#[from] str::Utf8Error),
    #[error("ring chunk exceeds 1 MiB")]
    RingTooLong,
    #[error("exit status must carry either a code or a valid Linux signal")]
    BadExitStatus,
    #[error("invalid control JSON: {0}")]
    InvalidJson(#[from] serde_json::Error),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum FrameKind {
    Control = 1,
    Live = 2,
    Ring = 3,
}

impl TryFrom<u8> for FrameKind {
    type Error = FrameError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            1 => Ok(Self::Control),
            2 => Ok(Self::Live),
            3 => Ok(Self::Ring),
            _ => Err(FrameError::UnknownKind(value)),
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct Frame {
    pub kind: FrameKind,
    pub payload: Vec<u8>,
}

/// Incremental decoder for one byte stream. Discard it after a framing error.
///
/// ```
/// use palmux_pty_host::proto::{FrameDecoder, ServerMsg, decode_server, encode_server};
///
/// # fn main() -> Result<(), Box<dyn std::error::Error>> {
/// let wire = encode_server(&ServerMsg::Shutdown)?;
/// let mut decoder = FrameDecoder::default();
/// assert!(decoder.push(&wire[..3])?.is_empty());
/// let frames = decoder.push(&wire[3..])?;
/// decoder.finish()?;
/// assert_eq!(decode_server(&frames[0].payload)?, ServerMsg::Shutdown);
/// # Ok(())
/// # }
/// ```
#[derive(Default)]
pub struct FrameDecoder {
    header: [u8; 4],
    header_used: usize,
    pending: Option<Frame>,
}

impl FrameDecoder {
    /// Return all complete frames in this chunk and retain any unfinished frame.
    pub fn push(&mut self, mut chunk: &[u8]) -> Result<Vec<Frame>, FrameError> {
        let mut frames = Vec::new();
        while !chunk.is_empty() {
            if self.header_used < self.header.len() {
                let size = chunk.len().min(self.header.len() - self.header_used);
                let end = self.header_used + size;
                self.header[self.header_used..end].copy_from_slice(&chunk[..size]);
                self.header_used = end;
                chunk = &chunk[size..];
                if end < self.header.len() {
                    break;
                }
            }
            let length = u32::from_be_bytes(self.header);
            check_frame_length(length as usize)?;
            let payload_len = length as usize - 1;
            if self.pending.is_none() {
                let Some((&kind, rest)) = chunk.split_first() else {
                    break;
                };
                self.pending = Some(Frame {
                    kind: FrameKind::try_from(kind)?,
                    payload: Vec::with_capacity(payload_len),
                });
                chunk = rest;
            }
            if let Some(frame) = &mut self.pending {
                let size = chunk.len().min(payload_len - frame.payload.len());
                frame.payload.extend_from_slice(&chunk[..size]);
                chunk = &chunk[size..];
                if frame.payload.len() == payload_len {
                    frames.extend(self.pending.take());
                    self.header_used = 0;
                }
            }
        }
        Ok(frames)
    }

    /// Check that EOF falls between frames.
    pub fn finish(&self) -> Result<(), FrameError> {
        if self.header_used == 0 {
            Ok(())
        } else {
            Err(FrameError::TruncatedFrame)
        }
    }
}

fn check_frame_length(length: usize) -> Result<(), FrameError> {
    match length {
        0 => Err(FrameError::EmptyFrame),
        1..=MAX_FRAME_LENGTH => Ok(()),
        _ => Err(FrameError::TooLong),
    }
}

fn frame_buffer(kind: FrameKind, payload_len: usize) -> Result<Vec<u8>, FrameError> {
    let length = payload_len.saturating_add(1);
    check_frame_length(length)?;
    let mut wire = Vec::with_capacity(4 + length);
    wire.extend_from_slice(&(length as u32).to_be_bytes());
    wire.push(kind as u8);
    Ok(wire)
}

/// Encode a complete frame, including its length prefix and kind byte.
pub fn encode_frame(kind: FrameKind, payload: &[u8]) -> Result<Vec<u8>, FrameError> {
    let mut wire = frame_buffer(kind, payload.len())?;
    wire.extend_from_slice(payload);
    Ok(wire)
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct SessionId(String);

impl SessionId {
    pub fn new(id: impl Into<String>) -> Result<Self, FrameError> {
        Self::try_from(id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for SessionId {
    type Error = FrameError;

    fn try_from(id: String) -> Result<Self, Self::Error> {
        if (1..=usize::from(u8::MAX)).contains(&id.len()) {
            Ok(Self(id))
        } else {
            Err(FrameError::BadId)
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct Gen(String);

impl Gen {
    pub fn new(generation: impl Into<String>) -> Result<Self, FrameError> {
        Self::try_from(generation.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for Gen {
    type Error = FrameError;

    fn try_from(generation: String) -> Result<Self, Self::Error> {
        if is_lower_hex(&generation, GEN_LENGTH) {
            Ok(Self(generation))
        } else {
            Err(FrameError::BadGen)
        }
    }
}

/// The server process behind a connection, so a displaced one cannot take the host back.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct Owner(String);

impl Owner {
    pub fn new(owner: impl Into<String>) -> Result<Self, FrameError> {
        Self::try_from(owner.into())
    }
}

impl TryFrom<String> for Owner {
    type Error = FrameError;

    fn try_from(owner: String) -> Result<Self, Self::Error> {
        if is_lower_hex(&owner, OWNER_LENGTH) {
            Ok(Self(owner))
        } else {
            Err(FrameError::BadOwner)
        }
    }
}

fn is_lower_hex(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|n| matches!(n, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
pub struct SessionKey {
    pub id: SessionId,
    #[serde(rename = "gen")]
    pub generation: Gen,
}

fn check_data_kind(kind: FrameKind, raw_len: usize) -> Result<(), FrameError> {
    match kind {
        FrameKind::Control => Err(FrameError::NotData),
        FrameKind::Ring if raw_len > MAX_RING_CHUNK => Err(FrameError::RingTooLong),
        FrameKind::Live | FrameKind::Ring => Ok(()),
    }
}

/// Encode a complete live or ring frame. Raw data is not interpreted as text.
pub fn encode_data(kind: FrameKind, key: &SessionKey, raw: &[u8]) -> Result<Vec<u8>, FrameError> {
    check_data_kind(kind, raw.len())?;
    let id = key.id.as_str().as_bytes();
    let overhead = 1 + id.len() + GEN_LENGTH;
    let mut wire = frame_buffer(kind, overhead.saturating_add(raw.len()))?;
    wire.push(id.len() as u8);
    wire.extend_from_slice(id);
    wire.extend_from_slice(key.generation.as_str().as_bytes());
    wire.extend_from_slice(raw);
    Ok(wire)
}

/// Decode a live or ring payload and borrow its raw data without copying it.
pub fn decode_data(kind: FrameKind, payload: &[u8]) -> Result<(SessionKey, &[u8]), FrameError> {
    check_frame_length(payload.len().saturating_add(1))?;
    let (&id_len, rest) = payload.split_first().ok_or(FrameError::BadId)?;
    let (id, rest) = rest
        .split_at_checked(id_len.into())
        .ok_or(FrameError::BadId)?;
    let id = SessionId::new(str::from_utf8(id)?)?;
    let (generation, raw) = rest
        .split_at_checked(GEN_LENGTH)
        .ok_or(FrameError::BadGen)?;
    check_data_kind(kind, raw.len())?;
    let generation = Gen::new(str::from_utf8(generation).map_err(|_| FrameError::BadGen)?)?;
    Ok((SessionKey { id, generation }, raw))
}

// Serde emits the tag and then the fields in declaration order. The shared
// vectors pin that order, including for fields flattened from a SessionKey.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ServerMsg {
    Hello {
        token: String,
        /// Use `as_f64` to compare numerically with the supported protocol.
        protocol: Number,
        /// Required by this protocol; a foreign hello still decodes without it.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        owner: Option<Owner>,
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        reconnect: Option<bool>,
    },
    Spawn {
        #[serde(flatten)]
        key: SessionKey,
        shell: String,
        cwd: String,
        env: BTreeMap<String, String>,
        cols: u16,
        rows: u16,
        restore_ring_bytes: usize,
        /// Typed once into the new shell.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        restore_command: Option<String>,
    },
    Resize {
        #[serde(flatten)]
        key: SessionKey,
        cols: u16,
        rows: u16,
    },
    Close {
        #[serde(flatten)]
        key: SessionKey,
    },
    Forget {
        #[serde(flatten)]
        key: SessionKey,
    },
    Rename {
        #[serde(flatten)]
        key: SessionKey,
        new_id: SessionId,
    },
    Shutdown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum HostMsg {
    Welcome {
        /// Use `as_f64` to compare numerically with the supported protocol.
        protocol: Number,
        /// The host's own setting. Required by this protocol.
        #[serde(
            default,
            deserialize_with = "present",
            skip_serializing_if = "Option::is_none"
        )]
        scrollback_bytes: Option<usize>,
        sessions: Vec<HostSession>,
    },
    RingEnd {
        #[serde(flatten)]
        key: SessionKey,
    },
    Ready,
    Spawned {
        #[serde(flatten)]
        key: SessionKey,
        pid: u32,
        cwd_fallback: bool,
    },
    SpawnFailed {
        #[serde(flatten)]
        key: SessionKey,
        error: String,
    },
    Exit {
        #[serde(flatten)]
        key: SessionKey,
        #[serde(flatten)]
        status: ExitStatus,
    },
    Title {
        #[serde(flatten)]
        key: SessionKey,
        title: String,
    },
    Superseded,
    Renamed {
        #[serde(flatten)]
        key: SessionKey,
        new_id: SessionId,
    },
    RenameFailed {
        #[serde(flatten)]
        key: SessionKey,
        new_id: SessionId,
        error: RenameFailure,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSession {
    #[serde(flatten)]
    pub key: SessionKey,
    pub pid: u32,
    pub cols: u16,
    pub rows: u16,
    pub ring_bytes: usize,
    pub trimmed: bool,
    pub modes: Vec<(u16, bool)>,
    pub title: String,
    pub closing: bool,
    #[serde(
        default,
        deserialize_with = "present_exit",
        skip_serializing_if = "Option::is_none"
    )]
    pub exit: Option<ExitStatus>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
pub enum RenameFailure {
    #[serde(rename = "source not live")]
    SourceNotLive,
    #[serde(rename = "id in use")]
    IdInUse,
}

impl<'de> Deserialize<'de> for RenameFailure {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        // A derived enum also accepts an externally tagged object.
        match String::deserialize(d)?.as_str() {
            "source not live" => Ok(Self::SourceNotLive),
            "id in use" => Ok(Self::IdInUse),
            _ => Err(D::Error::custom("invalid rename failure reason")),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "ExitFields")]
pub struct ExitStatus {
    code: Option<i32>,
    signal: Option<String>,
}

fn is_linux_signal(signal: &str) -> bool {
    // Linux node:os constants.signals, including the SIGABRT and SIGIO aliases.
    const NAMES: &[&str] = &[
        "SIGHUP",
        "SIGINT",
        "SIGQUIT",
        "SIGILL",
        "SIGTRAP",
        "SIGABRT",
        "SIGIOT",
        "SIGBUS",
        "SIGFPE",
        "SIGKILL",
        "SIGUSR1",
        "SIGSEGV",
        "SIGUSR2",
        "SIGPIPE",
        "SIGALRM",
        "SIGTERM",
        "SIGSTKFLT",
        "SIGCHLD",
        "SIGCONT",
        "SIGSTOP",
        "SIGTSTP",
        "SIGTTIN",
        "SIGTTOU",
        "SIGURG",
        "SIGXCPU",
        "SIGXFSZ",
        "SIGVTALRM",
        "SIGPROF",
        "SIGWINCH",
        "SIGIO",
        "SIGPOLL",
        "SIGPWR",
        "SIGSYS",
    ];
    NAMES.contains(&signal)
        || signal.strip_prefix("SIG").is_some_and(|n| {
            // Integer parsing alone accepts a leading plus or redundant zeros.
            !n.starts_with(['+', '0']) && matches!(n.parse::<u8>(), Ok(1..=64))
        })
}

impl ExitStatus {
    pub fn from_code(code: i32) -> Self {
        Self {
            code: Some(code),
            signal: None,
        }
    }

    pub fn from_signal(signal: String) -> Result<Self, FrameError> {
        if !is_linux_signal(&signal) {
            return Err(FrameError::BadExitStatus);
        }
        Ok(Self {
            code: None,
            signal: Some(signal),
        })
    }

    pub fn code(&self) -> Option<i32> {
        self.code
    }

    pub fn signal(&self) -> Option<&str> {
        self.signal.as_deref()
    }
}

#[derive(Deserialize)]
struct ExitFields {
    // These keys are required even though one of their values must be null.
    #[serde(deserialize_with = "Option::deserialize")]
    code: Option<i32>,
    #[serde(deserialize_with = "Option::deserialize")]
    signal: Option<String>,
}

impl TryFrom<ExitFields> for ExitStatus {
    type Error = FrameError;

    fn try_from(fields: ExitFields) -> Result<Self, Self::Error> {
        match (fields.code, fields.signal) {
            (Some(code), None) => Ok(Self::from_code(code)),
            (None, Some(signal)) => Self::from_signal(signal),
            _ => Err(FrameError::BadExitStatus),
        }
    }
}

// Flattening makes Serde require a map instead of accepting a positional struct.
fn present_exit<'de, D: Deserializer<'de>>(d: D) -> Result<Option<ExitStatus>, D::Error> {
    #[derive(Deserialize)]
    struct ExitObject {
        #[serde(flatten)]
        status: ExitStatus,
    }

    Ok(Some(ExitObject::deserialize(d)?.status))
}

fn encode_control(message: &impl Serialize) -> Result<Vec<u8>, FrameError> {
    encode_frame(FrameKind::Control, &serde_json::to_vec(message)?)
}

fn decode_control<T: DeserializeOwned>(payload: &[u8]) -> Result<T, FrameError> {
    check_frame_length(payload.len().saturating_add(1))?;
    let json = str::from_utf8(payload)?;
    // Internally tagged enums also accept positional arrays. Parse the original
    // object directly so Serde still detects duplicate fields.
    if !json.trim_ascii_start().starts_with('{') {
        return Err(serde_json::Error::custom("expected a control object").into());
    }
    Ok(serde_json::from_str(json)?)
}

/// Encode a server-to-host control frame, including the frame header.
pub fn encode_server(message: &ServerMsg) -> Result<Vec<u8>, FrameError> {
    check_server(message)?;
    encode_control(message)
}

// An explicit null is not an absent field, as on the TypeScript side.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

fn is_current(protocol: &Number) -> bool {
    protocol.as_f64() == Some(f64::from(PTY_HOST_PROTOCOL))
}

// The types admit more than this protocol does, so neither side of the wire may skip these.
fn check_server(message: &ServerMsg) -> Result<(), FrameError> {
    match message {
        ServerMsg::Hello {
            protocol,
            owner,
            reconnect,
            ..
        } if is_current(protocol) => {
            if owner.is_none() {
                return Err(FrameError::MissingField("owner"));
            }
            if reconnect.is_none() {
                return Err(FrameError::MissingField("reconnect"));
            }
        }
        // It is typed into a shell, where a control character ends or rewrites the line.
        ServerMsg::Spawn {
            key,
            restore_command: Some(command),
            ..
        } if command.bytes().any(|byte| byte.is_ascii_control()) => {
            return Err(FrameError::ControlInRestoreCommand(key.clone()));
        }
        _ => {}
    }
    Ok(())
}

/// Decode the JSON payload of a server-to-host control frame.
pub fn decode_server(payload: &[u8]) -> Result<ServerMsg, FrameError> {
    let message = decode_control(payload)?;
    check_server(&message)?;
    Ok(message)
}

/// Encode a host-to-server control frame, including the frame header.
pub fn encode_host(message: &HostMsg) -> Result<Vec<u8>, FrameError> {
    check_host(message)?;
    encode_control(message)
}

fn check_host(message: &HostMsg) -> Result<(), FrameError> {
    if let HostMsg::Welcome {
        protocol,
        scrollback_bytes: None,
        ..
    } = message
        && is_current(protocol)
    {
        return Err(FrameError::MissingField("scrollbackBytes"));
    }
    Ok(())
}

/// Decode the JSON payload of a host-to-server control frame.
pub fn decode_host(payload: &[u8]) -> Result<HostMsg, FrameError> {
    let message = decode_control(payload)?;
    check_host(&message)?;
    Ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;
    use rstest::rstest;
    use serde_json::{Value, json};

    const FIXTURES: &str = include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../packages/server/src/__fixtures__/pty-host-frames.json"
    ));

    fn unhex(hex: &str) -> Vec<u8> {
        (0..hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
            .collect()
    }

    fn fixture_frame(wire: &[u8]) -> Frame {
        let mut decoder = FrameDecoder::default();
        let mut frames = decoder.push(wire).unwrap();
        decoder.finish().unwrap();
        assert_eq!(frames.len(), 1);
        frames.pop().unwrap()
    }

    #[test]
    fn valid_fixtures_match_semantics_and_wire_bytes() {
        let fixtures: Value = serde_json::from_str(FIXTURES).unwrap();
        for vector in fixtures["valid"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let wire = unhex(vector["hex"].as_str().unwrap());
            let expected = &vector["expected"];
            let mut decoder = FrameDecoder::default();
            let mut frames = Vec::new();
            for octet in wire.chunks(1) {
                frames.extend(decoder.push(octet).unwrap());
            }
            decoder.finish().unwrap();
            assert_eq!(frames.len(), 1, "{name}");
            let Frame { kind, payload } = frames.pop().unwrap();
            assert_eq!(
                u64::from(kind as u8),
                expected["kind"].as_u64().unwrap(),
                "{name}"
            );
            let encoded = match kind {
                FrameKind::Control => {
                    let control = &expected["control"];
                    match control["type"].as_str().unwrap() {
                        "hello" | "spawn" | "resize" | "close" | "forget" | "rename"
                        | "shutdown" => {
                            let message = decode_server(&payload).unwrap();
                            assert_eq!(&serde_json::to_value(&message).unwrap(), control, "{name}");
                            assert!(decode_host(&payload).is_err(), "{name}");
                            encode_server(&message).unwrap()
                        }
                        _ => {
                            let message = decode_host(&payload).unwrap();
                            assert_eq!(&serde_json::to_value(&message).unwrap(), control, "{name}");
                            assert!(decode_server(&payload).is_err(), "{name}");
                            encode_host(&message).unwrap()
                        }
                    }
                }
                FrameKind::Live | FrameKind::Ring => {
                    let (key, bytes) = decode_data(kind, &payload).unwrap();
                    assert_eq!(key.id.as_str(), expected["id"].as_str().unwrap(), "{name}");
                    assert_eq!(
                        key.generation.as_str(),
                        expected["gen"].as_str().unwrap(),
                        "{name}"
                    );
                    assert_eq!(
                        bytes,
                        unhex(expected["bytesHex"].as_str().unwrap()),
                        "{name}"
                    );
                    encode_data(kind, &key, bytes).unwrap()
                }
            };
            assert_eq!(encoded, wire, "{name}");
        }
    }

    #[test]
    fn invalid_fixtures_are_refused_at_the_expected_layer() {
        let fixtures: Value = serde_json::from_str(FIXTURES).unwrap();
        for vector in fixtures["invalid"].as_array().unwrap() {
            let name = vector["name"].as_str().unwrap();
            let wire = unhex(vector["hex"].as_str().unwrap());
            let mut decoder = FrameDecoder::default();
            match vector["layer"].as_str().unwrap() {
                "frame" => {
                    let result = decoder.push(&wire).and_then(|_| decoder.finish());
                    match name {
                        "zero frame length" => {
                            assert!(matches!(result, Err(FrameError::EmptyFrame)))
                        }
                        "frame body exceeds 8 MiB" => {
                            assert!(matches!(result, Err(FrameError::TooLong)))
                        }
                        "unknown kind" => {
                            assert!(matches!(result, Err(FrameError::UnknownKind(255))))
                        }
                        _ => assert!(matches!(result, Err(FrameError::TruncatedFrame)), "{name}"),
                    }
                }
                "data" => {
                    let frame = fixture_frame(&wire);
                    let result = decode_data(frame.kind, &frame.payload);
                    match vector["error"].as_str().unwrap() {
                        "id" => assert!(matches!(result, Err(FrameError::BadId)), "{name}"),
                        "generation" => {
                            assert!(matches!(result, Err(FrameError::BadGen)), "{name}")
                        }
                        "UTF-8" => {
                            assert!(matches!(result, Err(FrameError::InvalidUtf8(_))), "{name}")
                        }
                        _ => panic!("unknown fixture error: {name}"),
                    }
                }
                "control" => {
                    let frame = fixture_frame(&wire);
                    assert_eq!(frame.kind, FrameKind::Control, "{name}");
                    assert!(decode_server(&frame.payload).is_err(), "{name}");
                    assert!(decode_host(&frame.payload).is_err(), "{name}");
                }
                _ => panic!("unknown fixture layer: {name}"),
            }
        }
    }

    #[rstest]
    #[case("", false)]
    #[case("x", true)]
    #[case(&format!("{}€", "🦀".repeat(63)), true)]
    #[case(&"🦀".repeat(64), false)]
    fn id_limits_are_measured_in_utf8_bytes(#[case] id: &str, #[case] valid: bool) {
        let result = SessionId::new(id);
        if valid {
            assert_eq!(result.unwrap().as_str(), id);
        } else {
            assert!(matches!(result, Err(FrameError::BadId)));
        }
    }

    #[rstest]
    #[case("0123abcd", true)]
    #[case("0123ABCd", false)]
    #[case("0123abc", false)]
    #[case("0123abcde", false)]
    #[case("0123abé", false)]
    fn gen_requires_eight_lowercase_ascii_hex_bytes(#[case] generation: &str, #[case] valid: bool) {
        assert_eq!(Gen::new(generation).is_ok(), valid);
    }

    #[test]
    fn frame_limit_includes_kind_but_not_length_prefix() {
        let mut payload = vec![0x80; 8 * 1024 * 1024 - 1];
        let wire = encode_frame(FrameKind::Live, &payload).unwrap();
        assert_eq!(&wire[..5], &[0, 128, 0, 0, 2]);
        assert_eq!(fixture_frame(&wire).payload, payload);
        payload.push(0);
        assert!(matches!(
            encode_frame(FrameKind::Live, &payload),
            Err(FrameError::TooLong)
        ));
        assert!(matches!(
            decode_data(FrameKind::Live, &payload),
            Err(FrameError::TooLong)
        ));
    }

    #[test]
    fn ring_limit_counts_raw_bytes_without_the_identity() {
        let key = SessionKey {
            id: SessionId::new("x").unwrap(),
            generation: Gen::new("0123abcd").unwrap(),
        };
        let mut raw = vec![0xff; 1_048_576];
        raw[..3].copy_from_slice(b"\xef\xbb\xbf");
        assert_eq!(MAX_RING_CHUNK, raw.len());
        let frame = fixture_frame(&encode_data(FrameKind::Ring, &key, &raw).unwrap());
        assert_eq!(
            decode_data(frame.kind, &frame.payload).unwrap(),
            (key.clone(), raw.as_slice())
        );
        raw.push(0);
        assert!(matches!(
            encode_data(FrameKind::Ring, &key, &raw),
            Err(FrameError::RingTooLong)
        ));
        let frame = fixture_frame(&encode_data(FrameKind::Live, &key, &raw).unwrap());
        assert!(matches!(
            decode_data(FrameKind::Ring, &frame.payload),
            Err(FrameError::RingTooLong)
        ));
        assert!(matches!(
            decode_data(FrameKind::Control, &frame.payload),
            Err(FrameError::NotData)
        ));
        assert!(matches!(
            encode_data(FrameKind::Control, &key, &raw),
            Err(FrameError::NotData)
        ));
    }

    #[test]
    fn detects_missing_kind_and_accepts_zero_payload() {
        let mut decoder = FrameDecoder::default();
        assert!(decoder.push(&[0, 0, 0, 1]).unwrap().is_empty());
        assert!(matches!(decoder.finish(), Err(FrameError::TruncatedFrame)));
        assert_eq!(
            decoder.push(&[2]).unwrap(),
            vec![Frame {
                kind: FrameKind::Live,
                payload: vec![]
            }]
        );
        assert!(decoder.finish().is_ok());
    }

    #[test]
    fn preserves_nonmatching_numeric_handshake_versions() {
        assert_eq!(PTY_HOST_PROTOCOL, 1);
        for value in [json!(2), json!(-1), json!(1.5)] {
            let input = json!({"type": "hello", "token": "test", "protocol": value});
            let message = decode_server(input.to_string().as_bytes()).unwrap();
            assert_eq!(
                message,
                ServerMsg::Hello {
                    token: "test".into(),
                    protocol: value.as_number().unwrap().clone(),
                    owner: None,
                    reconnect: None,
                }
            );
            let input = json!({"type": "welcome", "sessions": [], "protocol": value});
            assert_eq!(
                decode_host(input.to_string().as_bytes()).unwrap(),
                HostMsg::Welcome {
                    protocol: value.as_number().unwrap().clone(),
                    scrollback_bytes: None,
                    sessions: vec![],
                }
            );
        }
    }

    #[test]
    fn normalizes_environment_order_without_requiring_it_on_read() {
        let payload = br#"{"type":"spawn","id":"x","gen":"0123abcd","shell":"sh","cwd":"/","env":{"Z":"z","A":"a"},"cols":1,"rows":2,"restoreRingBytes":0}"#;
        let message = decode_server(payload).unwrap();
        let frame = fixture_frame(&encode_server(&message).unwrap());
        let expected = std::str::from_utf8(payload)
            .unwrap()
            .replace(r#""Z":"z","A":"a""#, r#""A":"a","Z":"z""#);
        assert_eq!(frame.payload, expected.as_bytes());
    }

    #[rstest]
    #[case::owner(r#""owner":null,"reconnect":false"#)]
    #[case::reconnect(r#""owner":"0123456789abcdef","reconnect":null"#)]
    fn a_null_field_is_not_an_absent_one(#[case] fields: &str) {
        let payload = format!(r#"{{"type":"hello","token":"t","protocol":2,{fields}}}"#);
        assert!(decode_server(payload.as_bytes()).is_err());
    }

    #[test]
    fn a_control_character_in_the_restore_command_names_its_pair() {
        for command in ["a\\u0000", "a\\r", "a\\u001b", "a\\u007f"] {
            let payload = format!(
                r#"{{"type":"spawn","id":"x","gen":"0123abcd","shell":"sh","cwd":"/","env":{{}},"cols":1,"rows":1,"restoreRingBytes":0,"restoreCommand":"{command}"}}"#
            );
            assert!(
                matches!(
                    decode_server(payload.as_bytes()),
                    Err(FrameError::ControlInRestoreCommand(key)) if key.id.as_str() == "x"
                ),
                "{command}"
            );
        }
    }

    #[rstest]
    #[case::owner(None, Some(false), "owner")]
    #[case::reconnect(Some("0123456789abcdef"), None, "reconnect")]
    fn a_current_hello_is_not_encoded_without_its_fields(
        #[case] owner: Option<&str>,
        #[case] reconnect: Option<bool>,
        #[case] missing: &str,
    ) {
        let hello = |protocol: u32| ServerMsg::Hello {
            token: "t".into(),
            protocol: protocol.into(),
            owner: owner.map(|owner| Owner::new(owner).unwrap()),
            reconnect,
        };
        assert!(matches!(
            encode_server(&hello(PTY_HOST_PROTOCOL)),
            Err(FrameError::MissingField(field)) if field == missing
        ));
        assert!(encode_server(&hello(PTY_HOST_PROTOCOL + 1)).is_ok());
    }

    #[test]
    fn a_current_welcome_is_not_encoded_without_its_scrollback() {
        let welcome = |protocol: u32| HostMsg::Welcome {
            protocol: protocol.into(),
            scrollback_bytes: None,
            sessions: vec![],
        };
        assert!(matches!(
            encode_host(&welcome(PTY_HOST_PROTOCOL)),
            Err(FrameError::MissingField("scrollbackBytes"))
        ));
        assert!(encode_host(&welcome(PTY_HOST_PROTOCOL + 1)).is_ok());
    }

    #[test]
    fn a_control_character_in_the_restore_command_is_not_encoded() {
        let spawn = |command: &str| ServerMsg::Spawn {
            key: SessionKey {
                id: SessionId::new("x").unwrap(),
                generation: Gen::new("0123abcd").unwrap(),
            },
            shell: "sh".into(),
            cwd: "/".into(),
            env: BTreeMap::new(),
            cols: 1,
            rows: 1,
            restore_ring_bytes: 0,
            restore_command: Some(command.into()),
        };
        for command in ["a\0", "a\nb", "a\x1b", "a\x7f"] {
            assert!(
                matches!(
                    encode_server(&spawn(command)),
                    Err(FrameError::ControlInRestoreCommand(key)) if key.id.as_str() == "x"
                ),
                "{command:?}"
            );
        }
        assert!(encode_server(&spawn("tmux attach")).is_ok());
    }

    #[test]
    fn server_controls_require_an_object() {
        assert_eq!(
            decode_server(b" \r\n\t{\"type\":\"shutdown\"}").unwrap(),
            ServerMsg::Shutdown
        );
        assert!(decode_server(br#"["shutdown"]"#).is_err());
    }

    #[test]
    fn control_objects_still_reject_duplicate_known_fields() {
        let payload = br#"{"type":"welcome","protocol":1,"protocol":2,"sessions":[]}"#;
        assert!(decode_host(payload).is_err());
    }

    #[rstest]
    #[case("SIGSTKFLT", true)]
    #[case("SIGUSR1", true)]
    #[case("SIGIOT", true)]
    #[case("SIGPOLL", true)]
    #[case("SIG1", true)]
    #[case("SIG40", true)]
    #[case("SIG64", true)]
    #[case("", false)]
    #[case(" \t", false)]
    #[case("SIGUNKNOWN", false)]
    #[case("SIGTERM ", false)]
    #[case("SIG0", false)]
    #[case("SIG01", false)]
    #[case("SIG+1", false)]
    #[case("SIG65", false)]
    fn exit_requires_a_linux_signal(#[case] signal: &str, #[case] valid: bool) {
        let payload =
            json!({"type":"exit", "id":"x", "gen":"0123abcd", "code":null, "signal":signal});
        assert_eq!(
            decode_host(payload.to_string().as_bytes()).is_ok(),
            valid,
            "{signal:?}"
        );
        assert_eq!(
            ExitStatus::from_signal(signal.into()).is_ok(),
            valid,
            "{signal:?}"
        );
    }

    #[rstest]
    #[case(br#"["ready"]"#)]
    #[case(br#"["superseded"]"#)]
    #[case(br#"{"type":"renameFailed","id":"x","gen":"0123abcd","newId":"y","error":{"id in use":null}}"#)]
    #[case(br#"{"type":"exit","id":"x","gen":"0123abcd","signal":null}"#)]
    #[case(br#"{"type":"exit","id":"x","gen":"0123abcd","code":7}"#)]
    #[case(br#"{"type":"spawned","id":"x","gen":"0123abcd","pid":-1,"cwdFallback":false}"#)]
    #[case(br#"{"type":"welcome","protocol":1,"scrollbackBytes":0,"sessions":[{"id":"x","gen":"0123abcd","pid":7,"cols":80,"rows":24,"ringBytes":0,"trimmed":false,"modes":[],"title":"","closing":false,"exit":{"code":null,"signal":"SIGUNKNOWN"}}]}"#)]
    #[case(br#"{"type":"welcome","protocol":1,"scrollbackBytes":0,"sessions":[{"id":"x","gen":"0123abcd","pid":7,"cols":80,"rows":24,"ringBytes":0,"trimmed":false,"modes":[],"title":"","closing":false,"exit":null}]}"#)]
    #[case(br#"{"type":"welcome","protocol":1,"scrollbackBytes":0,"sessions":[{"id":"x","gen":"0123abcd","pid":7,"cols":80,"rows":24,"ringBytes":0,"trimmed":false,"modes":[],"title":"","closing":false,"exit":[7,null]}]}"#)]
    fn refuses_wrong_host_field_shapes(#[case] payload: &[u8]) {
        assert!(decode_host(payload).is_err());
    }

    proptest! {
        #[test]
        fn generated_stream_round_trips_at_arbitrary_chunk_boundaries(
            id in ".{1,60}", generation in "[0-9a-f]{8}", title in ".{0,80}",
            bytes in prop::collection::vec(any::<u8>(), 0..128),
            cols in any::<u16>(), rows in any::<u16>(),
            cuts in prop::collection::vec(any::<usize>(), 0..600),
        ) {
            let key = SessionKey { id: SessionId::new(id).unwrap(), generation: Gen::new(generation).unwrap() };
            let server = ServerMsg::Resize { key: key.clone(), cols, rows };
            let host = HostMsg::Title { key: key.clone(), title };
            let mut wire = encode_server(&server).unwrap();
            wire.extend(encode_data(FrameKind::Live, &key, &bytes).unwrap());
            wire.extend(encode_host(&host).unwrap());
            wire.extend(encode_data(FrameKind::Ring, &key, &bytes).unwrap());
            let mut decoder = FrameDecoder::default();
            let mut frames = Vec::new();
            let mut cuts: Vec<_> = cuts.into_iter().map(|n| n % (wire.len() + 1)).collect();
            cuts.sort_unstable();
            let mut start = 0;
            for end in cuts.into_iter().chain([wire.len()]) {
                frames.extend(decoder.push(&wire[start..end]).unwrap());
                start = end;
            }
            decoder.finish().unwrap();
            prop_assert_eq!(frames.len(), 4);
            prop_assert_eq!(frames[0].kind, FrameKind::Control);
            prop_assert_eq!(decode_server(&frames[0].payload).unwrap(), server);
            prop_assert_eq!(frames[1].kind, FrameKind::Live);
            prop_assert_eq!(decode_data(frames[1].kind, &frames[1].payload).unwrap(), (key.clone(), bytes.as_slice()));
            prop_assert_eq!(frames[2].kind, FrameKind::Control);
            prop_assert_eq!(decode_host(&frames[2].payload).unwrap(), host);
            prop_assert_eq!(frames[3].kind, FrameKind::Ring);
            prop_assert_eq!(decode_data(frames[3].kind, &frames[3].payload).unwrap(), (key, bytes.as_slice()));
        }
    }
}

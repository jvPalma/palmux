//! Tracks terminal title and selected DEC private modes from PTY output.

use std::str;
use vte::{Params, Parser, Perform};

const SYNCED_MODES: [u16; 9] = [25, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 2004];
const OSC_BUFFER_BYTES: usize = 1024;

/// Incremental scanner for PTY metadata. It leaves the original bytes untouched.
pub struct Scanner {
    parser: Parser<OSC_BUFFER_BYTES>,
    state: ScanState,
}

impl Default for Scanner {
    fn default() -> Self {
        Self {
            parser: Parser::new_with_size(),
            state: ScanState::default(),
        }
    }
}

impl Scanner {
    /// Starts with an empty title and no observed modes.
    pub fn new() -> Self {
        Self::default()
    }

    /// Observes another chunk of PTY output, including any unfinished sequence.
    pub fn feed(&mut self, bytes: &[u8]) {
        // Each OSC starts with ESC, so at most one can dispatch per slice.
        for part in bytes.split_inclusive(|&byte| byte == 0x1b) {
            // vte dispatches at ESC, before it knows whether the next byte completes ST.
            if let Some(title) = self.state.pending_title.take()
                && part.starts_with(b"\\")
            {
                self.state.title = title;
            }
            self.state.capture_osc(part);
            self.parser.advance(&mut self.state, part);
            if part.ends_with(b"\x1b") {
                self.state.osc.clear();
                self.state.capture = true;
            }
        }
    }

    /// Returns observed modes in first-seen order, including explicit resets.
    pub fn modes(&self) -> impl Iterator<Item = (u16, bool)> {
        self.state.modes.iter().copied()
    }

    /// Returns the last completed OSC 0 or 2 title, or an empty string initially.
    pub fn title(&self) -> &str {
        &self.state.title
    }
}

#[derive(Default)]
struct ScanState {
    modes: Vec<(u16, bool)>,
    title: String,
    pending_title: Option<String>,
    capture: bool,
    osc: Vec<u8>,
}

impl ScanState {
    // vte exposes at most 16 OSC fields. Keep the bytes from ']' until dispatch
    // instead, counting title semicolons against the same 1023-byte payload cap.
    fn capture_osc(&mut self, part: &[u8]) {
        if !self.capture {
            return;
        }
        for &byte in part {
            if self.osc.is_empty() {
                // After ESC, only ']' starts an OSC. Skip controls as vte does.
                match byte {
                    b']' => (),
                    0x18 | 0x1a | 0x20..=0x7e => {
                        self.capture = false;
                        return;
                    }
                    _ => continue,
                }
            }
            // ']' and the selector's ';' are not part of vte's raw buffer.
            if self.osc.len() == OSC_BUFFER_BYTES + 2 || matches!(byte, 0x07 | 0x18 | 0x1a | 0x1b) {
                self.capture = false;
                return;
            }
            if byte >= 0x20 {
                self.osc.push(byte);
            }
        }
    }
}

impl Perform for ScanState {
    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: char) {
        if ignore || intermediates != b"?" || params.iter().any(|param| param.len() != 1) {
            return;
        }
        let enabled = match action {
            'h' => true,
            'l' => false,
            _ => return,
        };
        for param in params {
            let [mode] = *param else { continue };
            if SYNCED_MODES.contains(&mode) {
                if let Some((_, value)) = self.modes.iter_mut().find(|(id, _)| *id == mode) {
                    *value = enabled;
                } else {
                    self.modes.push((mode, enabled));
                }
            }
        }
    }

    fn osc_dispatch(&mut self, params: &[&[u8]], bell_terminated: bool) {
        let [b"0" | b"2", _, ..] = params else { return };
        let [b']', _, b';', payload @ ..] = self.osc.as_slice() else {
            return;
        };
        let Ok(title) = str::from_utf8(payload).map(str::to_owned) else {
            return;
        };
        if bell_terminated {
            self.title = title;
        } else {
            self.pending_title = Some(title);
        }
    }

    fn execute(&mut self, byte: u8) {
        // vte also dispatches an OSC before executing CAN or SUB. Neither is ST.
        if matches!(byte, 0x18 | 0x1a) {
            self.pending_title = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Scanner;
    use proptest::prelude::*;

    const SAMPLE: &str =
        "output\x1b[?1000;1006h\x1b]0;old\x07\x1b[?25;2004l\x1b[?1000l\x1b]2;ação;;終;\x1b\\";
    const EXPECTED_MODES: &[(u16, bool)] =
        &[(1000, false), (1006, true), (25, false), (2004, false)];

    fn assert_snapshot(scanner: &Scanner) {
        assert_eq!(scanner.title(), "ação;;終;");
        assert!(scanner.modes().eq(EXPECTED_MODES.iter().copied()));
    }

    #[test]
    fn snapshot_is_identical_at_every_split_point() {
        let bytes = SAMPLE.as_bytes();
        for split in 0..=bytes.len() {
            let mut scanner = Scanner::new();
            scanner.feed(&bytes[..split]);
            scanner.feed(&bytes[split..]);
            assert_snapshot(&scanner);
        }
    }

    proptest! {
        #[test]
        fn snapshot_survives_arbitrary_chunking(chunk_sizes in prop::collection::vec(1..=8usize, 0..=SAMPLE.len())) {
            let mut scanner = Scanner::new();
            let mut bytes = SAMPLE.as_bytes();
            for size in chunk_sizes {
                let (chunk, rest) = bytes.split_at(size.min(bytes.len()));
                scanner.feed(chunk);
                bytes = rest;
            }
            scanner.feed(bytes);
            assert_snapshot(&scanner);
        }
    }

    #[test]
    fn tracks_only_synced_modes_and_keeps_explicit_resets() {
        let mut scanner = Scanner::new();
        assert!(scanner.modes().next().is_none());
        scanner.feed(b"\x1b[?1049;1001;25;1000;1002;1003;1004;1005;1006;1015h\x1b[?1006;2004l");
        assert!(scanner.modes().eq([
            (25, true),
            (1000, true),
            (1002, true),
            (1003, true),
            (1004, true),
            (1005, true),
            (1006, false),
            (1015, true),
            (2004, false),
        ]));
    }

    #[test]
    fn ignores_non_private_malformed_and_overflowing_mode_sequences() {
        let mut scanner = Scanner::new();
        scanner.feed(b"\x1b[?25h\x1b[25l\x1b[>25l\x1b[?25 l\x1b[?25;1006:1l\x1b[?25?l\x1b[?25m");
        scanner.feed(format!("\x1b[?25;{}l", "2004;".repeat(32)).as_bytes());
        assert!(scanner.modes().eq([(25, true)]));
    }

    #[test]
    fn either_title_selector_accepts_either_terminator_and_empty_titles() {
        for selector in [0, 2] {
            for terminator in ["\x07", "\x1b\\"] {
                let mut scanner = Scanner::new();
                assert_eq!(scanner.title(), "");
                scanner.feed(format!("\x1b]{selector};a;b{terminator}").as_bytes());
                assert_eq!(scanner.title(), "a;b");
                scanner.feed(format!("\x1b]{selector};{terminator}").as_bytes());
                assert_eq!(scanner.title(), "");
            }
        }
    }

    #[rstest::rstest]
    fn preserves_title_across_the_osc_field_limit_at_every_split(
        #[values(0, 2)] selector: u8,
        #[values(14, 15)] separators: usize,
        #[values("\x07", "\x1b\\")] terminator: &str,
    ) {
        let title = format!("{}終", "a;".repeat(separators));
        let sequence = format!("\x1b]{selector};{title}{terminator}");
        for split in 0..=sequence.len() {
            let mut scanner = Scanner::new();
            let (left, right) = sequence.as_bytes().split_at(split);
            scanner.feed(left);
            scanner.feed(right);
            assert_eq!(scanner.title(), title, "split at byte {split}");
        }
    }

    #[test]
    fn counts_semicolons_toward_the_title_byte_limit() {
        let mut scanner = Scanner::new();
        scanner.feed(b"\x1b]2;");
        scanner.feed(&[b';'; 4096]);
        scanner.feed(b"\x07");
        assert_eq!(scanner.title(), ";".repeat(1023));
    }

    #[test]
    fn ignores_text_other_oscs_and_invalid_titles() {
        let mut scanner = Scanner::new();
        scanner.feed(b"\x1b]2;kept\x07 ]0;text\x07\x1b]8;other\x1b\\\x1b]2\x07\x1b]0;\xff\x07");
        assert_eq!(scanner.title(), "kept");
    }

    #[test]
    fn only_a_complete_terminator_publishes_the_title() {
        let mut scanner = Scanner::new();
        scanner.feed(b"\x1b]0;can\x18\x1b]0;sub\x1a\x1b]2;interrupted\x1b[?25h");
        assert_eq!(scanner.title(), "");
        assert!(scanner.modes().eq([(25, true)]));
        scanner.feed(b"\x1b]2;new\x1b");
        scanner.feed(b"");
        assert_eq!(scanner.title(), "");
        scanner.feed(b"\\");
        assert_eq!(scanner.title(), "new");
    }

    #[test]
    fn oversized_osc_buffers_only_a_prefix_and_recovers() {
        let mut scanner = Scanner::new();
        scanner.feed(b"\x1b]2;");
        for _ in 0..50 {
            scanner.feed(&[b'a'; 1024]);
        }
        assert_eq!(scanner.title(), "");
        scanner.feed(b"\x07");
        assert_eq!(scanner.title(), "a".repeat(1023));
        scanner.feed(b"\x1b]0;next\x07");
        assert_eq!(scanner.title(), "next");
    }
}

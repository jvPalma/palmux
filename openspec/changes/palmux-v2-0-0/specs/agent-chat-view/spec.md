# Spec Delta

## Purpose

Lets the owner read and answer a Claude Code session that runs in a palmux terminal, directly or inside tmux, as a chat instead of raw terminal text, without replacing the official CLI.

## ADDED Requirements

### Requirement: A terminal tab offers a chat view of its Claude Code sessions
A terminal tab SHALL offer a chat view listing the Claude Code sessions registered for it by `palmux agent-hook`, in the terminal itself or in any pane of the tmux session it shows. Without a registration, a `claude` process (the terminal's foreground process, or a descendant of any pane of the tmux session it shows) SHALL be found through its cwd's newest transcript, read-only. With none, the view SHALL say so.

#### Scenario: Claude Code inside tmux, hooks installed
- **WHEN** a terminal shows tmux session `work` and `claude` starts in one of its panes
- **THEN** the chat view of that terminal shows that session

#### Scenario: Two sessions in one tmux session
- **WHEN** two panes of the shown tmux session each run `claude`
- **THEN** the chat header offers both, named by pane and first prompt, and opens on the active pane's

#### Scenario: No agent running
- **WHEN** the terminal runs only a shell
- **THEN** the chat view reads "No Claude Code session in this terminal" with a button back to the terminal

### Requirement: The chat mirrors the agent's own transcript
The chat SHALL be built from the session's transcript file written by Claude Code, not from terminal output. It SHALL show user messages, assistant text rendered as sanitized markdown, and each tool call as one collapsed row naming the tool and its main argument, expandable to its input and result. Thinking, sidechain and unknown records SHALL be skipped.

#### Scenario: A tool call is collapsed
- **WHEN** the transcript holds a `Read` tool call on `src/a.ts` and its result
- **THEN** one row reads "Read src/a.ts", and expanding it shows the result text

#### Scenario: An unknown record type
- **WHEN** a transcript line has a type the reader does not know
- **THEN** the line is skipped and the rest of the chat renders

### Requirement: The chat follows the transcript live
While the chat view is visible, new transcript lines SHALL appear within 2 seconds of being written, and a hidden chat view SHALL request nothing.

#### Scenario: A reply streams in
- **WHEN** Claude Code appends an assistant message while the chat view is visible
- **THEN** it appears in the chat within 2 seconds, and the view stays scrolled to the bottom if it was there

#### Scenario: Hidden view is idle
- **WHEN** the chat view is not visible
- **THEN** no transcript request is made for it

### Requirement: A new session never costs an unsent message
A newer session registered for the same pane (after `/clear` or a restart of `claude`) SHALL replace the shown one, unless the composer holds unsent text for the shown one, or a message to it is being sent or was refused: then it stays, so the text is not lost, until the text is gone or the owner picks the newer session. A session that holds unsent text SHALL stay in the picker.

#### Scenario: Text typed before a clear
- **WHEN** the owner has typed a message for one session and `/clear` starts another in the same pane
- **THEN** the chat stays on the first with the text in the field, and the picker offers the new one

#### Scenario: Nothing typed
- **WHEN** `/clear` starts another session and the field is empty
- **THEN** the chat shows the new session

### Requirement: The composer types into the session's own input
Sending SHALL deliver the text to the input of the pane the session runs in, even when another tmux pane is active, as one paste followed by Enter as a separate write. It SHALL never call a model API or any network service. It SHALL work with no window attached. When the pane is gone, sending SHALL fail and keep the text.

#### Scenario: A reply reaches Claude Code
- **WHEN** the owner types "yes, go on" in the composer and sends it
- **THEN** that pane receives the pasted text and then Enter, and the message appears in the chat once Claude Code writes it

#### Scenario: Another pane is active
- **WHEN** the Claude Code pane is not the active tmux pane and the owner sends a message
- **THEN** the text reaches the Claude Code pane and nothing reaches the active pane

#### Scenario: Multi-line text stays one message
- **WHEN** the composer text has three lines
- **THEN** Claude Code receives it as one paste, not three submitted lines

### Requirement: The chat never types into the wrong place
A send SHALL reach the Claude Code process the hooks reported for that session, and nothing else. Before pasting and before pressing Enter the server SHALL check that the process still runs in that pane; if it does not, the send SHALL fail with "session gone" and the composer SHALL keep the text. A session found without hooks SHALL be read-only.

#### Scenario: Claude exited and the shell remains
- **WHEN** Claude Code in the pane has exited, leaving the shell, and the owner sends a message
- **THEN** nothing is typed into the shell, the chat says the session is gone, and the draft stays in the composer

#### Scenario: No hooks installed
- **WHEN** a Claude Code session is found without the hooks
- **THEN** the chat shows its transcript and the composer says to run `palmux hooks install` to send from here

### Requirement: The chat can stop the agent and answer its menus
The composer SHALL offer Stop, which sends Escape to the session's pane. While the agent session's own state is `waiting`, acknowledged or not, the chat SHALL show a bar with the message, key buttons 1, 2, 3 and Esc that send that key to the pane, and Open terminal. A send or a key SHALL set the session to `working`.

#### Scenario: Approve a permission from the phone
- **WHEN** Claude Code waits on a permission menu and the owner taps 1 in the chat
- **THEN** the pane receives the key `1` and the bar disappears at once

#### Scenario: Interrupt
- **WHEN** the owner taps Stop while Claude Code is working
- **THEN** the pane receives Escape

### Requirement: Chat and terminal views switch without losing state
The owner SHALL switch a terminal tab between chat and terminal views from the tab menu, the phone's tab sheet and the Ctrl+Alt+A chord, per device. Switching SHALL neither detach the terminal nor clear the composer.

#### Scenario: Switch back and forth
- **WHEN** the owner types a draft, switches to the terminal view and back
- **THEN** the draft is still in the composer and the terminal kept its attachment

### Requirement: On a phone the composer bar keeps the drawer swipe
On a phone, a tab shown as chat SHALL replace the extra-keys bar with the composer bar, and a right-to-left swipe across that bar SHALL open the drawer.

#### Scenario: Swipe opens the drawer
- **WHEN** the owner swipes right to left across the composer bar
- **THEN** the drawer opens and nothing is sent

# Spec Delta

## Purpose

Tells the owner, on any device and without opening the tab, that an agent in a palmux terminal is waiting for an answer, has finished, or rang the bell.

## ADDED Requirements

### Requirement: Attention is held per terminal and per agent session
The server SHALL hold an attention state (`none`, `working`, `waiting`, `done`, `bell`, with an optional message) for each terminal and for each registered agent session, in memory only. A terminal's shown state SHALL be the most urgent (waiting, done, bell, working, none) of its own, of the place attention set for its tab or tty or for the tmux session it shows now, and of the agent sessions keyed to its tab or tty or in the tmux session it shows now, and rides every tab-list broadcast.

#### Scenario: State reaches every window
- **WHEN** an agent session in the tmux session terminal 3 shows enters `waiting`
- **THEN** every connected window receives `waiting` for terminal 3 in its next tab-list broadcast

#### Scenario: tmux switch-client moves the mark
- **WHEN** terminal 3 switches from tmux session `a` (an agent waiting) to session `b` (none)
- **THEN** within 2 seconds terminal 3 shows no mark, and the terminal that shows `a` next shows it

#### Scenario: Old clients
- **WHEN** a window on a bundle without attention receives the broadcast
- **THEN** it ignores the field and works as before

### Requirement: Claude Code hooks set an agent session's state
`palmux agent-hook`, installed as Claude Code's hook command, SHALL read the hook payload and set that session's state: `working` on UserPromptSubmit, `waiting` with `Permission: <tool>` on PermissionRequest and with the payload's message on a Notification of type `permission_prompt` or `idle_prompt` when not already waiting, `done` on Stop. Inside tmux the session is identified by its tmux server, session and pane, never by `client_tty`; outside tmux by `PALMUX_TAB_ID`. It SHALL exit 0 always.

#### Scenario: A permission prompt inside tmux
- **WHEN** Claude Code in a tmux pane asks for permission to use Bash
- **THEN** the palmux terminal showing that tmux session shows `waiting` with `Permission: Bash`

#### Scenario: A permission prompt is waiting at once
- **WHEN** Claude Code asks for permission to run a tool
- **THEN** the session is `waiting` from the PermissionRequest hook, without waiting for Claude Code's idle notification

#### Scenario: A tmux session no terminal shows
- **WHEN** the hook fires in a tmux session no palmux terminal shows, while another session has a client
- **THEN** no terminal is marked, and the ntfy message names the tmux session

#### Scenario: Outside tmux
- **WHEN** Claude Code runs directly in a palmux shell and fires a Stop hook
- **THEN** that terminal shows `done`, although the hook's stdin, stdout and stderr are pipes

#### Scenario: Server down
- **WHEN** the hook runs and palmux is not reachable
- **THEN** it exits 0 within 2 seconds

### Requirement: palmux notify sets the state for any program
`palmux notify <working|waiting|done|none> [--message <text>]` SHALL set the state of the terminal it runs in, or of the tmux session and pane it runs in, identified as for the hook. A run in no palmux terminal and no tmux SHALL exit 1 with "not in a palmux terminal".

#### Scenario: A build script
- **WHEN** a script runs `palmux notify done --message "Build finished"`
- **THEN** the terminal showing it shows `done` with that message

#### Scenario: A plain tmux shell
- **WHEN** a build script in a tmux pane with no Claude Code runs `palmux notify done`
- **THEN** the terminal showing that tmux session gets the done mark

#### Scenario: Outside palmux
- **WHEN** `palmux notify done` runs in a shell that is neither a palmux terminal nor inside tmux
- **THEN** it exits 1 and prints "not in a palmux terminal"

### Requirement: Terminal output sets the state
The server SHALL set a terminal's own state to `bell` when its output contains BEL outside an escape sequence, and to `done` with the text from OSC 9 (except the `9;4;` progress form) and OSC 777 `notify`, whether or not a window is attached.

#### Scenario: OSC 9 from a program
- **WHEN** a terminal prints `ESC ] 9 ; Build finished BEL`
- **THEN** its state becomes `done` with the message "Build finished"

### Requirement: Looking at the tab acknowledges the mark
Each window SHALL report the tabs it shows and whether it is visible and focused. A mark SHALL be hidden, in every window, once a visible, focused window shows that tab or input is typed into it, until the state changes again. The agent session's own state is not changed by looking.

#### Scenario: Opening the tab hides the mark
- **WHEN** the owner selects a tab marked `waiting` in a focused window
- **THEN** the mark disappears from every window

#### Scenario: A new event after looking
- **WHEN** the owner looked at a `done` tab and the agent then waits on a permission
- **THEN** the `waiting` mark appears

### Requirement: The state is visible on every surface
The tab pill, the sidebar row and the drawer row SHALL show an unacknowledged mark for `waiting` (warning colour), `done` (success colour) and `bell` (accent colour), with the state and message in the accessible name. `working` SHALL show no mark.

#### Scenario: A waiting tab on the phone
- **WHEN** a terminal is `waiting` and the owner opens the drawer
- **THEN** its row carries the warning mark and reads "waiting: <message>" to a screen reader

### Requirement: Attention is pushed through ntfy
With `notify.ntfy` configured, an agent session or terminal entering `waiting` or `done` SHALL publish one ntfy message, at most once per source per 30 seconds, and not while a visible, focused window shows a terminal displaying it. The title is the terminal's title, else `tmux <session name>`. With `publicUrl` set and a terminal displaying it, the click URL SHALL be `<publicUrl>/?focus=<id>&n=<nonce>`.

#### Scenario: Phone notified
- **WHEN** no focused window shows the terminal and its agent enters `waiting`
- **THEN** one ntfy message is published within 5 seconds

#### Scenario: Owner already looking
- **WHEN** the agent enters `waiting` while a visible, focused window shows that terminal
- **THEN** nothing is published

#### Scenario: Desktop window left open
- **WHEN** a desktop window shows the terminal but another application has focus
- **THEN** the message is published

#### Scenario: Tapping the notification
- **WHEN** the owner taps a notification for terminal 3 and that tab still exists with the nonce in the link
- **THEN** palmux opens with terminal 3 selected, and `?focus` and `n` are removed from the address

#### Scenario: The terminal closed since
- **WHEN** the owner taps a notification for terminal 3, and terminal 3 was closed and its id reused by a new tab
- **THEN** palmux says that terminal has closed and does not select the new tab

#### Scenario: ntfy unreachable
- **WHEN** the ntfy server does not answer
- **THEN** the failure is logged once per minute at most, and the in-app state is unaffected

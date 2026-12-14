## MODIFIED Requirements

### Requirement: The CLI finds its terminal by tty

A command that acts on a window SHALL name the palmux terminal it runs in by its tty. Inside tmux it
SHALL use the tty of the tmux client showing the session, not the pane's own tty. Outside tmux, when no
standard stream is a tty, it SHALL name the terminal by `PALMUX_TAB_ID` when that variable is set. The
server SHALL act on the browser window whose data socket is attached to that terminal, the last attach
winning.

#### Scenario: A plain palmux shell

- **WHEN** the user runs `palmux download a.txt` in a palmux terminal on `pts/11`
- **THEN** the window showing that terminal downloads `a.txt`

#### Scenario: Inside tmux

- **WHEN** the user runs a window command in a tmux pane whose tmux client runs in the palmux terminal on `pts/11`
- **THEN** the command acts on the window showing the terminal on `pts/11`

#### Scenario: Not in a palmux terminal

- **WHEN** a window command runs on a tty no palmux terminal is on, or on one no window is attached to
- **THEN** the CLI prints that it must run inside a palmux terminal and exits 1

#### Scenario: A hook or an MCP server with pipes on every stream

- **WHEN** a window command runs outside tmux with no tty on its standard streams and `PALMUX_TAB_ID=3` names a live terminal
- **THEN** the command acts on the window showing terminal 3

#### Scenario: No terminal at all

- **WHEN** a window command runs with no tty on its standard streams, outside tmux, and with no `PALMUX_TAB_ID`
- **THEN** the CLI prints that the shell has no terminal and exits 1 without contacting the server

# Spec Delta

## Purpose

Keeps every palmux shell running across a restart or crash of the palmux server, by holding the PTYs in a separate process that works with or without a service manager.

## ADDED Requirements

### Requirement: A separate process owns every PTY
Every terminal's PTY and its replay ring SHALL live in a PTY host process, not in the server process. The server SHALL start the host as a detached child when none is running for its port, and reconnect to a running one otherwise. No service manager SHALL be required.

#### Scenario: First start
- **WHEN** the server starts and no PTY host is running for its port
- **THEN** it starts one, and the first terminal attach spawns its shell in the host

#### Scenario: In a container
- **WHEN** palmux runs in a container with no systemd and no supervisor
- **THEN** terminals work, the host runs as a plain process, and a killed server started again reattaches

### Requirement: Shells survive a server restart or crash
When the server process ends for any reason, every shell SHALL keep running in the PTY host. A new server SHALL reattach to every live PTY with its replay ring, its size and its tracked terminal modes, without spawning a new shell: under the same id when its saved tab matches it, otherwise as a recovered terminal tab under a free id. No live shell SHALL be killed by a reattach.

#### Scenario: Server killed
- **WHEN** a non-tmux shell runs `sleep 1000` and the server receives SIGKILL
- **THEN** after the next server starts, reattaching shows the same shell PID and its earlier output

#### Scenario: A terminal the server had not saved yet
- **WHEN** a terminal opened less than a second ago (its tab not yet written to disk) is live in the host and the server is killed
- **THEN** the next server recovers it as a terminal tab with the same shell, and kills no shell

#### Scenario: Connection lost while both run
- **WHEN** the host closes the server's connection (its outbound queue passed 16 MiB) while the server keeps running
- **THEN** the server reconnects to the same host, every shell keeps its PID, and no terminal is restored from a snapshot

#### Scenario: systemd restart
- **WHEN** the owner runs `systemctl --user restart palmux`
- **THEN** every shell keeps its PID

#### Scenario: Recovery reserves live shell ids
- **WHEN** a saved editor claims id 0 and the host lists unsaved live shells at ids 0 and 1
- **THEN** the editor stays at 0, shell 1 keeps its id, and shell 0 recovers at id 2 after the host confirms the rename, regardless of inventory order; both shells keep their PIDs and replay rings

#### Scenario: A rename reply is lost
- **WHEN** the connection drops before the server learns whether a recovery rename committed
- **THEN** the server publishes no guessed mapping and reconnects to the same host. It keeps the committed id if the new inventory lists it, or reconciles again from the old id if the rename did not commit. The shell appears once, without restarting

### Requirement: Session data stays with its shell
The host and server SHALL route live and replay data by both session id and generation. A rename SHALL preserve output and event order across the change of id. Reattachment SHALL publish an inventory only after validating the complete replay of every advertised session.

#### Scenario: A recycled id rejects old data
- **WHEN** live data arrives for an earlier generation of an id that now belongs to another shell
- **THEN** the receiver discards it without writing to the replacement shell or adding it to that shell's output

#### Scenario: Output stays continuous across a rename
- **WHEN** a UTF-8 character is split across old-id and new-id output in the same socket read, with the rename acknowledgement between the frames
- **THEN** the same transport emits the character once and receives subsequent events under the new id

#### Scenario: Incomplete replay is not published
- **WHEN** the host sends an early `ready`, a wrong-generation replay chunk or a replay with the wrong byte count or terminator
- **THEN** the server publishes no partial inventory and requests a fresh inventory from the same host without restarting its shells

### Requirement: Only one server talks to a host
The PTY host SHALL serve one server connection at a time, authenticated by a token readable only by the owner, on a socket only the owner can reach. A second server SHALL take the connection over and the first SHALL be disconnected.

#### Scenario: Stray connection refused
- **WHEN** a process connects to the host socket with a wrong token
- **THEN** the host closes the connection and changes nothing

#### Scenario: Takeover
- **WHEN** a new server connects while an old one is still connected
- **THEN** the old server is told it was superseded and does not reconnect, and the new server sees every PTY

### Requirement: An incompatible or dead host falls back to cold restore
When the host is gone, or speaks a protocol version the server does not support, the server SHALL start a new host and restore terminals from their saved snapshots, as before this change. An incompatible host SHALL be told to end its shells and exit.

#### Scenario: Host crashed
- **WHEN** the PTY host is killed
- **THEN** the server starts a new host and restores each terminal from its snapshot with a fresh shell, its cwd and its command

#### Scenario: Version mismatch after an upgrade
- **WHEN** the server finds a host with another protocol version
- **THEN** it restores terminals from snapshots in a new host, and the old host exits

### Requirement: Without a host binary, PTYs run in-process and palmux says so
When no PTY host answers on its socket and no host binary exists for the platform, or `PALMUX_PTY_HOST=off` is set, the server SHALL run terminals in its own process, as palmux 1.4 did, log that shells end with the server, and `palmux status` SHALL report `pty-host  in-process`. It SHALL NOT fail to start.

#### Scenario: Binary missing
- **WHEN** the server starts, no host answers, and no `palmux-pty-host` binary is found
- **THEN** terminals work, the log has one line saying PTYs run in-process, and `palmux status` reports it

#### Scenario: A self-update ships no binary
- **WHEN** a host holds shells and the server restarts from a bundle that has no `palmux-pty-host`
- **THEN** the server connects to the running host and every shell is still there

#### Scenario: Binary present
- **WHEN** the binary is found
- **THEN** `palmux status` reports `pty-host  pid <n>`

### Requirement: Killing a terminal ends its shell in the host
Closing a terminal tab or the shell exiting SHALL end that PTY in the host and forget its replay ring, with the existing escalation from SIGHUP to SIGKILL after 3 seconds.

#### Scenario: Tab closed
- **WHEN** the owner closes a terminal tab
- **THEN** its shell process is gone within 3 seconds and the host no longer lists it

### Requirement: The host can be stopped explicitly
`scripts/stop.sh` with `--all` SHALL stop the PTY host and every shell in it. Without `--all` it SHALL stop only the server.

#### Scenario: Full stop
- **WHEN** the owner runs `scripts/stop.sh --all`
- **THEN** the server and every PTY host of that config directory are gone and no palmux shell remains

#### Scenario: Another palmux on the same machine
- **WHEN** a second palmux with its own config directory runs on the same machine and the owner runs `scripts/stop.sh --all` for the first
- **THEN** the second palmux's host and shells keep running

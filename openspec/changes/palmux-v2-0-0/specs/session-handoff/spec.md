# Spec Delta

## MODIFIED Requirements

### Requirement: Handoff degrades safely

A server restart SHALL keep running shells by reattaching to the PTY host that owns them. If the PTY host is gone or speaks an unsupported protocol version, the server SHALL fall back to the metadata-only cold respawn (tab identity preserved, shell restarted from its snapshot) rather than losing the tab or crashing.

#### Scenario: Fallback to cold respawn

- **WHEN** the server starts and the PTY host it finds is dead or incompatible
- **THEN** the tab is restored with a fresh shell (the pre-v2 behavior), no data loss beyond the live process

#### Scenario: Restart reattaches

- **WHEN** the server restarts while the PTY host runs
- **THEN** every terminal reattaches to its live shell and no snapshot is replayed

## REMOVED Requirements

### Requirement: Live-PTY handoff across a server restart
**Reason**: The PTY host keeps shells alive across any server restart or crash, under systemd as well, so passing master fds to a successor process is no longer needed.
**Migration**: SIGUSR1 no longer triggers a handoff. Restart the server any way (systemctl, `scripts/restart.sh`, a kill); shells stay in the PTY host.

### Requirement: Handoff carries the session's geometry, and the reattaching client owns it
**Reason**: There is no handoff manifest any more; the PTY host keeps each PTY's size.
**Migration**: None needed; the first client to attach after a restart still resizes the PTY to its grid.

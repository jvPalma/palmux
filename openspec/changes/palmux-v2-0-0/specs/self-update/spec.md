# Spec Delta

## MODIFIED Requirements

### Requirement: Coordinated update restart notice

When an enabled self-update triggers a restart, the server SHALL notify connected clients so the
disconnect is presented as an intentional update (distinct from a lost connection), and SHALL then exit
for its supervisor (systemd or `scripts/run.sh`) to start the new version; with no supervisor it SHALL first
start the new version itself. The new version reattaches to the PTY host so shells survive.

#### Scenario: Clients told it's an update

- **WHEN** an auto-update restart occurs
- **THEN** clients show an "updating / reconnecting" state and their shells survive in the PTY host

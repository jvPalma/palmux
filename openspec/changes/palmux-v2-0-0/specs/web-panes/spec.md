# Spec Delta

## ADDED Requirements

### Requirement: A web pane can render at phone width
A web pane's header SHALL offer a phone-width toggle that renders the frame 390px wide and centred, per tab and per device, without reloading the page. Turning it off SHALL restore the full width.

#### Scenario: Check a dev server on a phone width
- **WHEN** the owner turns on phone width in a web pane showing `localhost:5173`
- **THEN** the page lays out at 390px wide and keeps its state

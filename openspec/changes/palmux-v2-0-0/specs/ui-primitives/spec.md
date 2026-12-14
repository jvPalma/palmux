# Spec Delta

## MODIFIED Requirements

### Requirement: UI dimensions come from one scale

Font sizes, spacing, corner radii and control heights in client stylesheets SHALL come from a named
scale declared next to the colour tokens. The scale has four UI type sizes plus one monospace size,
spacing on a 4px grid, three radii plus a pill, and one control height per device class: 24px on the
desktop and 36px under the mobile layer. The terminal grid and user-chosen terminal font sizes are
outside it.

#### Scenario: An off-scale value is rejected

- **WHEN** a stylesheet declares `font-size: 10.5px` or `padding: 7px 11px` outside the scale
- **THEN** the guard test fails and names the file and the value

#### Scenario: The scale is the only source

- **WHEN** the client stylesheets are scanned
- **THEN** every font size, gap, padding, radius and control height resolves to a scale value

#### Scenario: Compact desktop controls

- **WHEN** the desktop layout renders a kit Button, Input, Select trigger or tab pill
- **THEN** its box is 24px tall, and under the mobile layer it is 36px

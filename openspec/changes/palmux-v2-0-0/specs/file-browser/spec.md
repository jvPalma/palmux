# Spec Delta

## MODIFIED Requirements

### Requirement: A file opens with a Read / Edit toggle over one path

Opening a file SHALL present a single pane with a **Read / Edit** toggle rather than two different tab
kinds. In Read mode a markdown file SHALL render formatted and be editable in place (see
markdown-rich-editor); in Edit mode the same file SHALL open in the Monaco editor. Toggling SHALL NOT
create a second tab and SHALL preserve unsaved edits for the duration of the pane's life, except a formatted edit markdown cannot
hold, which it SHALL ask about before discarding (see markdown-rich-editor). A file with no
meaningful rendered form SHALL open in Edit mode with the Read option unavailable rather than showing an
empty reader.

#### Scenario: Toggling a markdown file

- **WHEN** the user opens a `.md` file and switches from Read to Edit and back
- **THEN** the same pane shows the editor and then the formatted document, with no new tab created

#### Scenario: Unsaved edits survive the toggle

- **WHEN** the user types into Edit mode, switches to Read, and switches back
- **THEN** the unsaved text is still present

#### Scenario: A file with no rendered form

- **WHEN** the user opens a `.ts` file
- **THEN** it opens in Edit mode and the Read option is not offered

## ADDED Requirements

### Requirement: An HTML file opens rendered and sandboxed
Opening an `.html` or `.htm` file SHALL show it rendered in a frame with an opaque origin and scripts allowed, so it can never reach palmux, with a Source toggle that shows it in the editor. Relative assets SHALL NOT resolve in the rendered view.

#### Scenario: An agent's HTML report
- **WHEN** the owner opens `/repo/report.html` from the Explorer
- **THEN** it renders in a sandboxed frame, and Source shows its text in the editor

#### Scenario: The page tries to reach palmux
- **WHEN** the rendered page calls `fetch('/files/list')`
- **THEN** no request reaches palmux

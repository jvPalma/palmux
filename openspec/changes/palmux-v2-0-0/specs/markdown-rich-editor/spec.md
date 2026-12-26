# Spec Delta

## Purpose

Lets the owner read and edit a markdown file as formatted text, with a lossless way back to its source, the same save and conflict rules as the code editor, and diagrams.

## ADDED Requirements

### Requirement: Read on a markdown file is an editable formatted view
The Read view of a `.md` or `.markdown` file tab SHALL be an editor showing the document formatted (headings, lists, task lists, tables, links, images, code blocks, blockquotes) and editable in place. Edit SHALL stay the source editor.

#### Scenario: Toggle a task
- **WHEN** the owner ticks a task list item in Read
- **THEN** the file's source shows `- [x]` on that line after the save

### Requirement: Untouched blocks keep their exact source
Saving from the formatted view SHALL write every top-level block the owner did not change byte for byte as it was in the file (but for the scenario "Two lists brought together"), and SHALL write changed blocks in canonical markdown. If no such text parses back to the edited document, nothing SHALL be written and a line under the header SHALL say that markdown cannot hold the edit.

#### Scenario: One paragraph edited
- **WHEN** a file uses `*` bullets and `__bold__`, and the owner edits one unrelated paragraph
- **THEN** the saved file differs from the original only in that paragraph

#### Scenario: Two lists brought together
- **WHEN** the owner deletes what stood between a bullet list and a task list that use the same marker
- **THEN** the second list is written with another marker, so that the two stay two

### Requirement: A document the view cannot keep opens in Edit
A document over 600 KB, one with more than 5,000 top-level blocks, or one that a load followed by an untouched save would not reproduce byte for byte, SHALL open in Edit with the note "Formatted editing would change this file; edit it as source", and its Read SHALL show the rendered, read-only form.

#### Scenario: Front matter
- **WHEN** the owner opens a file that starts with a `---` front matter block the formatted view drops
- **THEN** it opens in Edit and the note reads "Formatted editing would change this file; edit it as source"

#### Scenario: A list the view cannot hold
- **WHEN** the owner opens a file with a numbered list of `[ ]` boxes, or any block whose code, boxes, links or table text the formatted view would drop
- **THEN** it opens in Edit with that note, and nothing is removed from the file

#### Scenario: Back to Read on such a file
- **WHEN** the owner switches a file that opened in Edit for that reason to Read
- **THEN** Read shows the document rendered and read-only, with the same unsaved text as Edit

#### Scenario: A plain document
- **WHEN** the owner opens a README with headings, lists and code blocks only
- **THEN** it opens in the formatted view

### Requirement: Saves and conflicts follow the file editor's rules
The formatted view SHALL share the file tab's one buffer with Edit, so it autosaves on the file editor's delay, saves on Ctrl+S, sends If-Match with the version the buffer holds, follows changes on disk when clean, and shows "Changed on disk" with Reload and Overwrite when dirty.

#### Scenario: Disk change right after typing
- **WHEN** the owner types in Read and the file changes on disk before the edit reached the buffer
- **THEN** the header reads "Changed on disk" and the typed text is kept

#### Scenario: Overwrite right after typing
- **WHEN** a conflict is shown and the owner types in Read and presses Overwrite within the same moment
- **THEN** the file holds the text on screen, including what was just typed

#### Scenario: Agent edits the file meanwhile
- **WHEN** the view has unsaved edits and an agent rewrites the file
- **THEN** the header reads "Changed on disk" with Reload and Overwrite, and nothing is overwritten

### Requirement: Switching views keeps the text
Read and Edit SHALL show one buffer, so switching between them with unsaved changes SHALL neither save nor lose text, and the dirty mark SHALL carry over. The exception is an edit markdown cannot hold, which is not in the buffer: switching to Edit SHALL ask, naming the file, before it discards that edit and what was typed after it, and SHALL keep what was typed before it.

#### Scenario: Switch with edits
- **WHEN** the owner types in Read and switches to Edit before any save
- **THEN** Edit shows the typed text and the tab is still marked dirty

#### Scenario: Switch with an edit markdown cannot hold
- **WHEN** the line under the header says markdown cannot hold the edit and the owner switches to Edit
- **THEN** palmux asks first; declining stays in Read with the edit, and accepting shows Edit with the text typed before it

### Requirement: Mermaid blocks render as diagrams
A fenced code block tagged `mermaid` SHALL render as a diagram in the formatted view, themed from the palmux palette, and SHALL show its source for editing when clicked. A block that fails to parse SHALL show its source and the parse error.

#### Scenario: Edit a diagram's source
- **WHEN** the owner clicks a rendered diagram in the formatted view
- **THEN** its source shows for editing, and the diagram is drawn again from the edited source when the block loses focus

#### Scenario: A flowchart
- **WHEN** the document holds a `mermaid` block with `flowchart TD; A-->B`
- **THEN** a two-node diagram is drawn in its place

### Requirement: Read keeps what the viewer did
The formatted view SHALL keep the Read behaviour of the viewer it replaces: a relative link to a markdown file opens it as a preview tab, relative images load through the same file route, the markdown font size and its stepper apply, and fenced code is coloured with the editor's theme.

#### Scenario: Follow a relative link
- **WHEN** the owner clicks a link to `./docs/setup.md` in Read
- **THEN** that file opens in the pane's preview tab

#### Scenario: Editing next to an image
- **WHEN** the owner edits text in a paragraph that also holds `![logo](./img/logo.png)` and the file is saved
- **THEN** the saved paragraph still reads `![logo](./img/logo.png)`

#### Scenario: Font stepper
- **WHEN** the owner presses + on the markdown font stepper in Read
- **THEN** the formatted view's text grows by one step

# Spec Delta

## ADDED Requirements

### Requirement: The palette finds files in the active project
Ctrl+Alt+P SHALL open the palette in file mode, listing files of the active Source Control project (git-tracked plus untracked, ignored excluded), fuzzy-matched by path. Choosing one SHALL open it as a preview tab in the focused pane. With no active project it SHALL say so.

#### Scenario: Open by name
- **WHEN** the owner presses Ctrl+Alt+P, types "kbind" and picks `src/keybindings/keybindings.ts`
- **THEN** that file opens in the focused pane's preview tab

#### Scenario: No project
- **WHEN** no Source Control project is active
- **THEN** the palette reads "Add a project in Source Control to search its files"

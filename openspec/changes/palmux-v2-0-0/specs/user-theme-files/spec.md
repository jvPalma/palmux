# Spec Delta

## ADDED Requirements

### Requirement: Theme import accepts a Ghostty theme
The theme browser's import field SHALL accept a URL or pasted text of a Ghostty theme file (`palette = N=#rrggbb`, `background`, `foreground`, `cursor-color`) and import it as a theme file (saved as `.conf`), named after the theme's file name, or "Ghostty import" when pasted.

#### Scenario: Paste a Ghostty theme
- **WHEN** the owner pastes the text of a Ghostty theme into the import field and adds it
- **THEN** a new theme appears in the list and is selected for the captured target

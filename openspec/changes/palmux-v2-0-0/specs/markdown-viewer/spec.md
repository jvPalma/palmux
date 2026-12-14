# Spec Delta

## ADDED Requirements

### Requirement: Mermaid blocks render as diagrams in the viewer
A fenced code block tagged `mermaid` SHALL render as a diagram themed from the palmux palette, sanitized, with scripts and links inside the diagram disabled. The diagram library SHALL load only when a document holds such a block. A block that fails to parse SHALL show its source and the error.

#### Scenario: A sequence diagram
- **WHEN** a markdown tab shows a document with a `mermaid` `sequenceDiagram` block
- **THEN** the diagram is drawn in its place

#### Scenario: No diagram, no download
- **WHEN** a document has no `mermaid` block
- **THEN** the diagram library is not requested

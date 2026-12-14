# Spec Delta

## Purpose

Gives the desktop a collapsible vertical list of the window's tabs, groups and attention marks on the left, like Orca's workspace list.

## ADDED Requirements

### Requirement: A collapsible left sidebar lists the window's tabs
On the desktop, a sidebar on the left edge SHALL list every tab this window shows, in strip order, grouped as in the strip. Each row SHALL show the tab's colour dot, kind icon, title and attention mark. Clicking a row SHALL select that tab in its pane.

#### Scenario: Selecting from the sidebar
- **WHEN** the owner clicks a tab's row in the sidebar
- **THEN** that tab becomes active in the pane that holds it and that pane takes focus

#### Scenario: Another window's tab
- **WHEN** a tab is held by a detached window
- **THEN** it does not appear in this window's sidebar

### Requirement: The sidebar collapses and remembers its state per device
The sidebar SHALL open and close from a rail button and the Ctrl+Alt+B chord, and SHALL remember its state per device. Closed, it SHALL take no width. Opening or closing SHALL cost each attached terminal at most one resize.

#### Scenario: State survives a reload
- **WHEN** the owner closes the sidebar and reloads
- **THEN** it stays closed

#### Scenario: One resize per toggle
- **WHEN** the sidebar opens beside two attached terminals
- **THEN** each terminal receives exactly one resize

### Requirement: Sidebar rows reorder and regroup like the drawer
Dragging a sidebar row SHALL reorder and regroup tabs with the same rules and the same server messages as the phone drawer's list. A refused drop SHALL change nothing.

#### Scenario: Drag into a group
- **WHEN** the owner drags a row onto a group header's middle
- **THEN** the tab joins that group in every window

### Requirement: The sidebar summarises attention
The sidebar header SHALL show how many of this window's tabs are `waiting` and how many are `done`. Clicking the count SHALL select the first such tab in strip order.

#### Scenario: Jump to the waiting agent
- **WHEN** two tabs are waiting and the owner clicks the waiting count
- **THEN** the first waiting tab in strip order is selected

### Requirement: The sidebar never shows on a phone
The mobile layer SHALL NOT render the sidebar; the drawer stays the phone's list.

#### Scenario: Phone layout
- **WHEN** the mobile layer is active
- **THEN** no sidebar is rendered and no width is reserved for it

# Spec Delta

## Purpose

Lets a coding agent that meets palmux learn, on its own, how to drive it, through a plain-text skill document, a CLI command that prints it and an MCP server.

## ADDED Requirements

### Requirement: An agent-only instructions document is public
`GET /palmux-skill-and-mcp.txt` SHALL answer `text/plain` without authentication. It SHALL hold a complete skill: what palmux is, every `palmux` CLI command with arguments and exit codes, how to run the MCP server and its tools, and the hook snippet for attention. It SHALL contain no secret, token, host path or user setting.

#### Scenario: Agent reads it before login
- **WHEN** an unauthenticated request asks for `/palmux-skill-and-mcp.txt`
- **THEN** it gets 200 with the skill text

#### Scenario: No secret leaks
- **WHEN** the document is generated
- **THEN** it contains neither the auth secret nor the config directory path

### Requirement: The way to the document is marked for agents
The login page and the app's HTML SHALL carry a link labelled "Agent-only instructions" to the document, and `GET /llms.txt` SHALL answer, without authentication, a short text naming the document's URL.

#### Scenario: Found from the login page
- **WHEN** an agent fetches `/auth`
- **THEN** the page holds a link labelled "Agent-only instructions" to `/palmux-skill-and-mcp.txt`

### Requirement: palmux skill prints the same document
`palmux skill` SHALL print the same text as the endpoint, offline, from the installed version.

#### Scenario: Offline print
- **WHEN** the server is down and `palmux skill` runs
- **THEN** it prints the skill and exits 0

### Requirement: palmux hooks install wires Claude Code to palmux
`palmux hooks install` SHALL add `palmux agent-hook` as the command of Claude Code's SessionStart, UserPromptSubmit, PermissionRequest, Notification, Stop and SessionEnd hooks in `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`, keeping every other setting and hook, writing a backup first, and changing nothing when they are already there. `palmux hooks print` SHALL print the same entries without writing.

#### Scenario: First install
- **WHEN** the owner runs `palmux hooks install` with a settings file that has other hooks
- **THEN** the six palmux entries are added, the other hooks are unchanged, and `settings.json.palmux-bak` holds the old file

#### Scenario: Run twice
- **WHEN** the owner runs it again
- **THEN** the file is unchanged and the command says the hooks are already installed

### Requirement: palmux mcp serves palmux actions as MCP tools
`palmux mcp` SHALL run an MCP server over stdio offering `open_file`, `open_web`, `download`, `add_git_project`, `review_comments`, `status` and `notify`. Each SHALL map to the existing CLI behaviour, resolve its terminal the way the CLI does (the tty it was started in, else `PALMUX_TAB_ID`), and report the CLI's errors as tool errors.

#### Scenario: Open a file from an agent
- **WHEN** an agent calls `open_file` with `/repo/a.ts` and line 12
- **THEN** palmux opens that file at line 12 in the window of the terminal the agent runs in

#### Scenario: Server down
- **WHEN** an agent calls a tool and the palmux server is not running
- **THEN** the tool returns an error naming the unreachable server

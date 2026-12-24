// The document an agent reads to learn how to drive palmux. The server answers it to anybody who
// asks, before any login, so nothing in it may come from this machine or its settings.

import { renderCliUsage } from './cli-usage';
import { MCP_TOOLS, type McpTool } from './mcp-tools';

/** The Claude Code events that change what an agent session is doing or which conversation it holds. */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SessionEnd',
] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** How an installed entry is recognised: the owner may change its timeout or give it a matcher. */
export const HOOK_COMMAND = 'palmux agent-hook';

export const HOOK_ENTRY = { hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: 5 }] };

/** The part of Claude Code's settings.json that `palmux hooks install` adds. */
export const CLAUDE_HOOKS = {
  hooks: /* @__PURE__ */ Object.fromEntries(HOOK_EVENTS.map((event) => [event, [HOOK_ENTRY]])),
};

const inputOf = ({ input }: McpTool): string =>
  Object.entries(input)
    .map(([name, field]) => `\`${name}${field.optional ? '?' : ''}\``)
    .join(', ') || 'none';

const renderSkill = (): string => `---
name: palmux
description: Use the palmux web terminal this shell runs in to open files, web pages, downloads and Source Control in the user's browser window, to read their review comments, and to tell them when you wait or have finished.
---

# palmux

palmux is a web terminal: the user sees this shell in a browser window, on a computer or a phone.
The \`palmux\` command acts on that window, so you can show the user something instead of printing
where it is. \`palmux status\` says whether you run in a palmux terminal.

- Show a file you changed or ask about: \`palmux open src/app.ts:42\`
- Show a page or a development server on this machine: \`palmux web 5173\`
- Send a file to the user's device: \`palmux download report.pdf\`
- Show your changes for review: \`palmux git\`, then read the comments with \`palmux comments\`
- Tell the user you need them: \`palmux notify waiting --message "Which database?"\`

## Command line

\`\`\`text
${renderCliUsage()}
\`\`\`

## MCP server

\`palmux mcp\` offers the same actions as MCP tools over stdio. Start it from the terminal you work
in, because it acts on the window that shows that terminal. In Claude Code:

\`\`\`sh
claude mcp add palmux -- palmux mcp
\`\`\`

| Tool | Input | What it does |
|---|---|---|
${MCP_TOOLS.map((tool) => `| \`${tool.name}\` | ${inputOf(tool)} | ${tool.description} |`).join('\n')}

## Tell the user when Claude Code waits or finishes

With these hooks palmux marks the terminal when Claude Code asks for a permission, waits for an
answer or stops. \`palmux hooks install\` adds them to Claude Code's \`settings.json\`:

\`\`\`json
${JSON.stringify(CLAUDE_HOOKS, null, 2)}
\`\`\`
`;

// Pure, so the client's build drops what it never shows.
export const AGENT_SKILL = /* @__PURE__ */ renderSkill();

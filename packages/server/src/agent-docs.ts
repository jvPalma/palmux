// What an agent that was only given palmux's address can read before it logs in. The answers are the
// same on every machine: they are public, so nothing here may name this one.

import type { FastifyInstance } from 'fastify';
import { AGENT_SKILL } from '@palmux/shared';

const SKILL_PATH = '/palmux-skill-and-mcp.txt';

const LLMS = `# palmux: a web terminal that a program running in it can also drive
Skill, command line, MCP server and Claude Code hooks: ${SKILL_PATH}
The same text without the network, in a palmux terminal: palmux skill
`;

const DOCS = { [SKILL_PATH]: AGENT_SKILL, '/llms.txt': LLMS };

/** Answered without a login, so the auth check has to let these through. */
export const AGENT_DOC_PATHS: readonly string[] = Object.keys(DOCS);

export function registerAgentDocs(app: FastifyInstance): void {
  for (const [path, text] of Object.entries(DOCS)) {
    app.get(path, (_req, reply) => reply.type('text/plain; charset=utf-8').send(text));
  }
}

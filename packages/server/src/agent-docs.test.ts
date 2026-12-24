import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AGENT_SKILL, CLI_COMMANDS, MCP_TOOLS } from '@palmux/shared';
import { AGENT_DOC_PATHS, registerAgentDocs } from './agent-docs';
import { configDir, loadOrCreateSecret } from './config';

let app: FastifyInstance;
let dir: string;
let previous: string | undefined;

beforeAll(() => {
  previous = process.env['PALMUX_CONFIG_DIR'];
  dir = mkdtempSync(join(tmpdir(), 'palmux-docs-'));
  process.env['PALMUX_CONFIG_DIR'] = dir;
  app = Fastify();
  registerAgentDocs(app);
});

afterAll(async () => {
  await app.close();
  if (previous === undefined) delete process.env['PALMUX_CONFIG_DIR'];
  else process.env['PALMUX_CONFIG_DIR'] = previous;
  rmSync(dir, { recursive: true, force: true });
});

const read = async (url: string) => {
  const res = await app.inject({ url, headers: { host: 'palmux.example.com' } });
  return { status: res.statusCode, type: res.headers['content-type'], body: res.body };
};

describe('agent documents', () => {
  it('answers the skill as plain text', async () => {
    expect(await read('/palmux-skill-and-mcp.txt')).toEqual({
      status: 200,
      type: 'text/plain; charset=utf-8',
      body: AGENT_SKILL,
    });
  });

  it('names every command and every MCP tool', async () => {
    const { body } = await read('/palmux-skill-and-mcp.txt');
    for (const command of CLI_COMMANDS) expect(body).toContain(command);
    for (const { name } of MCP_TOOLS) expect(body).toContain(name);
  });

  it('points to the skill from /llms.txt in three lines', async () => {
    const { status, type, body } = await read('/llms.txt');
    expect({ status, type }).toEqual({ status: 200, type: 'text/plain; charset=utf-8' });
    expect(body).toContain('/palmux-skill-and-mcp.txt');
    expect(body.trimEnd().split('\n')).toHaveLength(3);
  });

  it('lists every path it answers, and says nothing about this machine on any', async () => {
    expect(AGENT_DOC_PATHS.toSorted()).toEqual(['/llms.txt', '/palmux-skill-and-mcp.txt']);
    const secret = loadOrCreateSecret();
    for (const path of AGENT_DOC_PATHS) {
      const { status, body } = await read(path);
      expect(status).toBe(200);
      for (const own of [secret, configDir(), homedir(), process.cwd(), 'palmux.example.com']) {
        expect(body).not.toContain(own);
      }
    }
  });
});

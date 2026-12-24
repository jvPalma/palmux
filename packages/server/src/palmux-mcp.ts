// `palmux mcp`: what the `palmux` command does, as MCP tools over stdio, for an agent that runs in a
// palmux terminal. `MCP_TOOLS` says what the tools are. Each is one command, built and read as the
// command line does it, so the two cannot answer differently.
//
// The SDK and its schemas take longer to load than the rest of the CLI, so only that command
// imports this file, and the built CLI keeps it in a file of its own.

import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { MCP_TOOLS, type McpField, type McpInput, type McpTool } from '@palmux/shared';
import * as z from 'zod';
import { buildRequest, interpretReply, request, type CliDeps, type CliOutcome } from './palmux-cli';

export type McpDeps = Pick<CliDeps, 'env' | 'cwd' | 'caller' | 'place' | 'post' | 'address'>;

function schemaOf({ type, description, optional, min = 0, max, values }: McpField): z.ZodType {
  let schema: z.ZodType;
  if (type === 'integer') schema = z.number().int().min(min);
  else if (type === 'strings')
    schema = z
      .array(z.string())
      .min(min)
      .max(max ?? Infinity);
  else schema = values ? z.enum(values) : z.string();
  const described = schema.describe(description);
  return optional ? described.optional() : described;
}

async function run(
  tool: McpTool,
  input: McpInput,
  deps: McpDeps,
  version: string,
): Promise<CliOutcome> {
  const { cmd, args, cwd = '' } = tool.command(input);
  const built = await buildRequest(cmd, args, resolve(deps.cwd, cwd), deps.env, deps);
  if (!built.ok) return built;
  const reply = await request(deps, built.body);
  return interpretReply(
    built.body.cmd,
    // Nobody at a prompt here knows which server was meant.
    'unreachable' in reply ? { unreachable: `${deps.address}: ${reply.unreachable}` } : reply,
    { version, address: deps.address, asked: built.body },
  );
}

const resultOf = ({ ok, lines }: CliOutcome): CallToolResult => ({
  content: [{ type: 'text', text: lines.map(({ text }) => text).join('\n') || '(no output)' }],
  isError: !ok,
});

export function createMcpServer(deps: McpDeps, version: string): McpServer {
  const server = new McpServer({ name: 'palmux', version });
  for (const tool of MCP_TOOLS) {
    const inputSchema = Object.fromEntries(
      Object.entries(tool.input).map(([name, field]) => [name, schemaOf(field)]),
    );
    server.registerTool(tool.name, { description: tool.description, inputSchema }, async (input) =>
      resultOf(await run(tool, input, deps, version)),
    );
  }
  return server;
}

/** Serves on stdin and stdout, and keeps the process alive until its input ends. */
export async function serveMcp(deps: McpDeps, version: string): Promise<void> {
  await createMcpServer(deps, version).connect(new StdioServerTransport());
}

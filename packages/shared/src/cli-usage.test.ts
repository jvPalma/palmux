import { describe, expect, it } from 'vitest';
import { CLI_COMMANDS } from './cli-commands';
import { CLI_USAGE, renderCliUsage } from './cli-usage';

const names = CLI_USAGE.map((entry) => entry.name);

describe('CLI_USAGE', () => {
  it.each([...CLI_COMMANDS, 'hooks', 'skill', 'mcp', '-v', '-h'])('describes %s once', (name) => {
    expect(names.filter((known) => known === name)).toEqual([name]);
  });

  it('gives every entry a form, a description and its exit statuses', () => {
    for (const { name, forms, about, exits } of CLI_USAGE) {
      expect(forms.length, name).toBeGreaterThan(0);
      expect(about, name).not.toBe('');
      expect(exits, name).toMatch(/\b0\b/);
    }
  });
});

describe('renderCliUsage', () => {
  it('shows every form and description in lines a terminal does not wrap', () => {
    const lines = renderCliUsage().split('\n');
    for (const { forms, about } of CLI_USAGE) {
      for (const form of forms) expect(lines).toContain(`  palmux ${form}`);
      for (const line of about.split('\n')) expect(lines).toContain(`      ${line}`);
    }
    expect(lines.filter((line) => line.length > 80)).toEqual([]);
  });

  it('names the exit statuses once, and again only where a command has others', () => {
    const text = renderCliUsage();
    expect(text.match(/0 ok, 1 a failure, 2 wrong usage/g)).toHaveLength(1);
    expect(text).toContain('      Exit status: always 0.');
  });
});

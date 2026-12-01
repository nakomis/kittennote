import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuthError } from 'kittennote-cli/auth';
import { describe, expect, it, vi } from 'vitest';
import { clientGetter } from './index';
import { createServer } from './server';
import type { McpClient } from './tools';

async function connect(getClient: () => Promise<McpClient>) {
  const server = createServer(getClient);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const text = (res: unknown): string => (res as { content: { text: string }[] }).content[0].text;

describe('MCP server', () => {
  it('registers every tool with read-only hints', async () => {
    const client = await connect(async () => ({}) as McpClient);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'create_note',
      'get_note',
      'list_notebooks',
      'list_notes',
      'list_tags',
      'move_note',
      'search_notes',
      'tag_note',
      'update_note',
    ]);
    expect(tools.find((t) => t.name === 'get_note')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((t) => t.name === 'create_note')?.annotations?.readOnlyHint).toBe(false);
  });

  it('calls a tool end to end', async () => {
    const listTags = vi.fn(async () => [{ name: 'x', count: 1 }]);
    const client = await connect(async () => ({ listTags }) as unknown as McpClient);
    const res = await client.callTool({ name: 'list_tags', arguments: {} });
    expect(text(res)).toBe('- x (1)');
    expect(res.isError).toBeFalsy();
  });

  it('turns a login problem into a readable tool error', async () => {
    const client = await connect(async () => {
      throw new AuthError('Not logged in. Run `kittennote login --env prod`.');
    });
    const res = await client.callTool({ name: 'list_tags', arguments: {} });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain('kittennote login --env prod');
  });

  it('rejects arguments that fail validation', async () => {
    const client = await connect(async () => ({}) as McpClient);
    const res = await client.callTool({ name: 'get_note', arguments: {} }).catch((e) => e);
    expect(res instanceof Error || (res as { isError?: boolean }).isError).toBeTruthy();
  });
});

describe('clientGetter', () => {
  it('tells the user to log in when the environment has no cached config', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kn-mcp-'));
    vi.stubEnv('HOME', home);
    // os.homedir() honours $HOME on POSIX, so the cache lookup lands in the empty temp dir.
    await expect(clientGetter('sandbox')()).rejects.toThrow('kittennote login --env sandbox');
    vi.unstubAllEnvs();
  });

  it('rejects an unknown KITTENNOTE_ENV', async () => {
    await expect(clientGetter('moon')()).rejects.toThrow(/sandbox or prod/);
  });
});

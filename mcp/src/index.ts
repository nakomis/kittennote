/** KittenNote MCP server (stdio). Env: KITTENNOTE_ENV = sandbox | prod (default prod). */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  AuthError,
  createClientFromConfig,
  loginCommandFor,
  parseEnv,
  readCachedConfig,
} from 'kittennote-cli/auth';
import { createServer } from './server';
import type { McpClient } from './tools';

export function clientGetter(
  envName: string | undefined = process.env.KITTENNOTE_ENV,
): () => Promise<McpClient> {
  let client: McpClient | undefined;
  return async () => {
    if (client) return client;
    const env = parseEnv(envName ?? 'prod');
    const config = await readCachedConfig(env);
    if (!config) {
      throw new AuthError(
        `KittenNote ${env} is not set up. Run \`${loginCommandFor(env)}\` in a terminal, then try again.`,
      );
    }
    client = createClientFromConfig(config);
    return client;
  };
}

async function main(): Promise<void> {
  const server = createServer(clientGetter());
  await server.connect(new StdioServerTransport());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

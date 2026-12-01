import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { type McpClient, runTool, tools } from './tools';

/** Builds the MCP server. `getClient` is called per tool call so a missing login is a tool error, not a crash. */
export function createServer(getClient: () => Promise<McpClient>): McpServer {
  const server = new McpServer({ name: 'kittennote', version: '0.1.0' });
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.shape,
        annotations: { readOnlyHint: tool.readOnly, openWorldHint: false },
      },
      // The SDK validates args against `shape`, so the cast only bridges the union of tool types.
      async (args: unknown) => runTool(async () => tool.handler(args as never, await getClient())),
    );
  }
  return server;
}

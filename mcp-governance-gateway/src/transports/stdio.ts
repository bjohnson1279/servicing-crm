#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createGatewayRuntime } from '../mcp/registry.js';
import { createMcpGatewayServer } from '../mcp/server.js';

async function main(): Promise<void> {
  const runtime = createGatewayRuntime();
  const server = createMcpGatewayServer(runtime);
  const transport = new StdioServerTransport();

  await server.connect(transport);
  process.stderr.write(
    '[mcp-governance-gateway] Stdio MCP transport ready (stdout reserved for JSON-RPC)\n',
  );

  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(
    `[mcp-governance-gateway] Fatal stdio startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
  );
  process.exit(1);
});

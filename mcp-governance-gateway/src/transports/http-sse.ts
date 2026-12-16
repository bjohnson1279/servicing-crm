import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { GovernanceGatewayRuntime } from '../mcp/registry.js';
import { createMcpGatewayServer } from '../mcp/server.js';

interface ActiveSession {
  server: Server;
  transport: StreamableHTTPServerTransport;
}

export async function registerMcpHttpSseTransport(
  app: FastifyInstance,
  runtime: GovernanceGatewayRuntime,
): Promise<void> {
  const sessions = new Map<string, ActiveSession>();

  const handleMcpRequest = async (
    request: {
      method: string;
      headers: Record<string, string | string[] | undefined>;
      body?: unknown;
      raw: import('node:http').IncomingMessage;
    },
    reply: {
      hijack: () => void;
      raw: import('node:http').ServerResponse;
      code: (status: number) => { send: (payload: unknown) => unknown };
    },
  ) => {
    const rawSessionHeader = request.headers['mcp-session-id'];
    const sessionId = Array.isArray(rawSessionHeader)
      ? rawSessionHeader[0]
      : rawSessionHeader;

    let session = sessionId ? sessions.get(sessionId) : undefined;

    if (!session) {
      if (request.method === 'POST' && isInitializeRequest(request.body)) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, { server, transport });
          },
        });

        const server = createMcpGatewayServer(runtime);
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };

        await server.connect(transport);
        session = { server, transport };
      } else {
        return reply.code(400).send({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Bad Request: missing or unknown mcp-session-id header',
          },
          id: null,
        });
      }
    }

    reply.hijack();
    await session.transport.handleRequest(request.raw, reply.raw, request.body);
  };

  app.post('/mcp', async (request, reply) => handleMcpRequest(request, reply));
  app.get('/mcp', async (request, reply) => handleMcpRequest(request, reply));
  app.delete('/mcp', async (request, reply) => handleMcpRequest(request, reply));

  app.addHook('onClose', async () => {
    for (const { server, transport } of sessions.values()) {
      await transport.close().catch(() => {});
      await server.close().catch(() => {});
    }
    sessions.clear();
  });
}

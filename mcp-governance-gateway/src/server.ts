import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { ExecuteToolRequestSchema } from './schemas/tools.js';
import {
  createGatewayRuntime,
  executeGovernedTool,
  listGovernedTools,
  type GovernanceGatewayRuntime,
} from './mcp/registry.js';
import { registerMcpHttpSseTransport } from './transports/http-sse.js';

export interface BuildServerOptions {
  logger?: boolean;
  runtime?: GovernanceGatewayRuntime;
}

export async function buildServer(
  options: BuildServerOptions = {},
): Promise<{ app: FastifyInstance; runtime: GovernanceGatewayRuntime }> {
  const runtime = options.runtime ?? createGatewayRuntime();
  const app = Fastify({
    logger: options.logger ?? false,
    genReqId: () => randomUUID(),
  });

  app.get('/health', async () => ({
    status: 'ok',
    service: 'mcp-governance-gateway',
    version: '0.2.0',
    registeredPlans: runtime.planRegistry.list().length,
  }));

  app.get('/mcp/tools', async () => ({
    tools: listGovernedTools(),
  }));

  app.post('/mcp/execute', async (request, reply) => {
    const parsed = ExecuteToolRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: {
          code: 'INVALID_REQUEST_ENVELOPE',
          message: 'Request body must specify a valid tool and arguments object',
          details: parsed.error.flatten(),
        },
      });
    }

    const traceId = parsed.data.traceId ?? String(request.id);
    const result = await executeGovernedTool(
      runtime,
      parsed.data.tool,
      parsed.data.arguments,
      traceId,
    );

    const statusCode = result.ok
      ? 200
      : result.ring === 'RING_2_BLOCKED'
        ? 403
        : 500;

    return reply.code(statusCode).send(result);
  });

  await registerMcpHttpSseTransport(app, runtime);

  return { app, runtime };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file:///${process.argv[1].replace(/\\/g, '/')}`).href;

if (isDirectExecution) {
  const port = Number(process.env.PORT ?? 3190);
  const host = process.env.HOST ?? '127.0.0.1';

  buildServer({ logger: true })
    .then(({ app }) => app.listen({ port, host }))
    .catch((err) => {
      process.stderr.write(`Failed to start mcp-governance-gateway: ${String(err)}\n`);
      process.exit(1);
    });
}

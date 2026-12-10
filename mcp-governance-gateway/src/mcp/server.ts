import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  executeGovernedTool,
  listGovernedTools,
  type GovernanceGatewayRuntime,
} from './registry.js';

export const GATEWAY_SERVER_INFO = {
  name: 'servicing-crm-mcp-governance-gateway',
  version: '0.2.0',
} as const;

export function createMcpGatewayServer(runtime: GovernanceGatewayRuntime): Server {
  const server = new Server(GATEWAY_SERVER_INFO, {
    capabilities: {
      tools: {},
    },
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = listGovernedTools();
    return {
      tools: tools.map((tool) => ({
        name: tool.name,
        description: `[${tool.ring}] ${tool.description}`,
        inputSchema: tool.inputSchema,
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const result = await executeGovernedTool(runtime, name, args ?? {});

    if (!result.ok) {
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                error: result.error,
                traceId: result.traceId,
                ring: result.ring,
                policy: result.policy,
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    return {
      isError: false,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              traceId: result.traceId,
              ring: result.ring,
              data: result.data,
            },
            null,
            2,
          ),
        },
      ],
    };
  });

  return server;
}

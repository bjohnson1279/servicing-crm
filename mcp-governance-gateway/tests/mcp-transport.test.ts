import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createGatewayRuntime } from '../src/mcp/registry.js';
import { createMcpGatewayServer } from '../src/mcp/server.js';
import { buildServer } from '../src/server.js';

describe('MCP SDK Server (InMemoryTransport)', () => {
  it('lists all 4 governed tools with JSON schemas and enforces plan registration', async () => {
    const runtime = createGatewayRuntime(undefined, {
      dockerRunner: {
        exec: async () => ({ stdout: 'PASS 100%', stderr: '' }),
      },
    });
    const server = createMcpGatewayServer(runtime);
    const client = new Client({ name: 'test-client', version: '1.0.0' });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      'generate_pr_summary',
      'inspect_ci_failures',
      'propose_patch_plan',
      'read_repo_file',
      'run_conformance_suite',
    ]);

    // 1. Blocked diff returns isError=true with policy violation code
    const blocked = await client.callTool({
      name: 'propose_patch_plan',
      arguments: {
        title: 'Skip failing test',
        rationale: 'Attempt to bypass CI conformance check',
        targetFiles: ['tests/conformance/test_crm_conformance.py'],
        unifiedDiff: '+@pytest.mark.skip(reason="flaky")',
        dryRun: true,
      },
    });
    expect(blocked.isError).toBe(true);
    const blockedPayload = JSON.parse(
      (blocked.content as Array<{ text: string }>)[0]!.text,
    );
    expect(blockedPayload.ring).toBe('RING_2_BLOCKED');
    expect(blockedPayload.error.code).toBe('POLICY_TEST_SKIP');

    // 2. Valid plan registers a planId
    const planRes = await client.callTool({
      name: 'propose_patch_plan',
      arguments: {
        title: 'Align tenantId DTO field',
        rationale: 'Fix cross-backend conformance parity between Express and FastAPI',
        targetFiles: ['backends/express-api/src/controllers/jobController.ts'],
        unifiedDiff: '-return { tenant_id };\n+return { tenantId };',
        dryRun: true,
      },
    });
    expect(planRes.isError).toBe(false);
    const planPayload = JSON.parse(
      (planRes.content as Array<{ text: string }>)[0]!.text,
    );
    expect(planPayload.data.planId).toMatch(/^plan_[a-f0-9]{24}$/);

    // 3. Forged planId is rejected
    const forgedRun = await client.callTool({
      name: 'run_conformance_suite',
      arguments: {
        targets: ['unit-tests-js'],
        planId: 'plan_deadbeefdeadbeefdeadbeef',
      },
    });
    expect(forgedRun.isError).toBe(true);
    const forgedPayload = JSON.parse(
      (forgedRun.content as Array<{ text: string }>)[0]!.text,
    );
    expect(forgedPayload.error.code).toBe('PLAN_NOT_FOUND_OR_EXPIRED');

    // 4. Registered planId is accepted
    const validRun = await client.callTool({
      name: 'run_conformance_suite',
      arguments: {
        targets: ['unit-tests-js'],
        planId: planPayload.data.planId,
      },
    });
    expect(validRun.isError).toBe(false);
    const validPayload = JSON.parse(
      (validRun.content as Array<{ text: string }>)[0]!.text,
    );
    expect(validPayload.data.planId).toBe(planPayload.data.planId);

    await client.close();
    await server.close();
  });
});

describe('Fastify HTTP + Streamable HTTP/SSE MCP Transport', () => {
  let closeApp: (() => Promise<void>) | undefined;

  afterEach(async () => {
    if (closeApp) {
      await closeApp();
      closeApp = undefined;
    }
  });

  it('serves /health, /mcp/tools, /mcp/execute and live MCP Streamable HTTP on /mcp', async () => {
    const { app } = await buildServer({ logger: false });
    closeApp = () => app.close();

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().status).toBe('ok');

    const blockedExec = await app.inject({
      method: 'POST',
      url: '/mcp/execute',
      payload: {
        tool: 'read_repo_file',
        arguments: { path: '.env' },
      },
    });
    expect(blockedExec.statusCode).toBe(403);
    expect(blockedExec.json().ring).toBe('RING_2_BLOCKED');

    // Start real loopback listener to verify StreamableHTTPClientTransport end-to-end
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const mcpClient = new Client({ name: 'http-sse-test-client', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', address));

    await mcpClient.connect(transport);
    const { tools } = await mcpClient.listTools();
    expect(tools).toHaveLength(5);

    const readRes = await mcpClient.callTool({
      name: 'read_repo_file',
      arguments: { path: 'README.md', startLine: 1, endLine: 10 },
    });
    expect(readRes.isError).toBe(false);

    await mcpClient.close();
  });
});

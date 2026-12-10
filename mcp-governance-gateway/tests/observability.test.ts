import { describe, expect, it } from 'vitest';
import { createGatewayRuntime, executeGovernedTool } from '../src/mcp/registry.js';

describe('OpenTelemetry Observability & PR/ADR Explainability', () => {
  it('records standardized OTel spans for allowed, blocked, and sandbox calls and generates PR + ADR summaries', async () => {
    const runtime = createGatewayRuntime(undefined, {
      dockerRunner: {
        repoRoot: process.cwd(),
        exec: async () => ({ stdout: 'PASS 100%', stderr: '' }),
      },
    });

    // 1. Blocked call -> emits DENY span
    const blocked = await executeGovernedTool(
      runtime,
      'read_repo_file',
      { path: '.env' },
      'trace-blocked-001',
    );
    expect(blocked.ok).toBe(false);

    // 2. Register plan touching shared/ contract (triggers ADR stub)
    const planRes = await executeGovernedTool(
      runtime,
      'propose_patch_plan',
      {
        title: 'Standardize inspection severity contract',
        rationale: 'Unify inspection severity enum across all 4 servicing-crm backends',
        targetFiles: ['shared/schemas/inspection.json'],
        unifiedDiff: '+{"enum": ["low", "medium", "high", "critical"]}\n',
        dryRun: true,
      },
      'trace-plan-002',
    );
    expect(planRes.ok).toBe(true);
    const planId = String(planRes.data?.planId);

    // 3. Execute sandbox conformance suite against planId
    const runRes = await executeGovernedTool(
      runtime,
      'run_conformance_suite',
      {
        targets: ['lint-schemas', 'database-contracts'],
        planId,
        timeoutSeconds: 90,
      },
      'trace-sandbox-003',
    );
    expect(runRes.ok).toBe(true);

    // 4. Generate PR & ADR summary
    const summaryRes = await executeGovernedTool(
      runtime,
      'generate_pr_summary',
      { planId },
      'trace-summary-004',
    );
    expect(summaryRes.ok).toBe(true);
    expect(summaryRes.data?.requiresAdr).toBe(true);
    expect(String(summaryRes.data?.adrSlug)).toContain('ADR-DRAFT-standardize-inspection-severity');
    expect(summaryRes.data?.allChecksPassed).toBe(true);
    expect(summaryRes.data?.verifiedCommandsCount).toBe(2);

    const prMd = String(summaryRes.data?.prSummaryMarkdown);
    expect(prMd).toContain('## What Changed');
    expect(prMd).toContain('## Why');
    expect(prMd).toContain('## Governance & Policy Audit');
    expect(prMd).toContain('## Exact CLI Commands Verified');
    expect(prMd).toContain('node scripts/verify-migrations.mjs');
    expect(prMd).toContain('trace-sandbox-003');

    // 5. Inspect recorded OpenTelemetry spans
    const spans = runtime.telemetry.getRecordedSpans();
    expect(spans).toHaveLength(4);

    const blockedSpan = spans.find((s) => s.attributes['mcp.trace_id'] === 'trace-blocked-001');
    expect(blockedSpan?.attributes['governance.decision']).toBe('DENY');
    expect(blockedSpan?.attributes['governance.ring']).toBe('RING_2_BLOCKED');
    expect(blockedSpan?.attributes['governance.rule_id']).toBe('POLICY_SENSITIVE_FILE_DENIED');

    const sandboxSpan = spans.find((s) => s.attributes['mcp.trace_id'] === 'trace-sandbox-003');
    expect(sandboxSpan?.attributes['governance.decision']).toBe('ALLOW');
    expect(sandboxSpan?.attributes['sandbox.plan_id']).toBe(planId);
    expect(sandboxSpan?.attributes['sandbox.all_passed']).toBe(true);
    expect(typeof sandboxSpan?.attributes['sandbox.duration_ms']).toBe('number');

    await runtime.telemetry.shutdown();
  });
});

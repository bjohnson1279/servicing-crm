import { describe, expect, it } from 'vitest';
import {
  ReadRepoFileSchema,
  RunConformanceSuiteSchema,
} from '../src/schemas/tools.js';
import { evaluatePolicy } from '../src/governance/policy.js';

describe('Tool Zod Schemas', () => {
  it('blocks path traversal and absolute paths in read_repo_file', () => {
    expect(ReadRepoFileSchema.safeParse({ path: '../../.env' }).success).toBe(false);
    expect(ReadRepoFileSchema.safeParse({ path: '/etc/passwd' }).success).toBe(false);
    expect(ReadRepoFileSchema.safeParse({ path: 'C:\\Windows\\win.ini' }).success).toBe(false);
    expect(ReadRepoFileSchema.safeParse({ path: 'tests/run_conformance.py' }).success).toBe(true);
  });

  it('enforces max 500 line range on read_repo_file', () => {
    expect(
      ReadRepoFileSchema.safeParse({ path: 'README.md', startLine: 1, endLine: 600 }).success,
    ).toBe(false);
    expect(
      ReadRepoFileSchema.safeParse({ path: 'README.md', startLine: 1, endLine: 200 }).success,
    ).toBe(true);
  });

  it('rejects non-allowlisted conformance targets and shell metacharacters', () => {
    expect(
      RunConformanceSuiteSchema.safeParse({
        targets: ['unit-tests-js; rm -rf /'],
        dryRunReadOnly: true,
      }).success,
    ).toBe(false);

    expect(
      RunConformanceSuiteSchema.safeParse({
        targets: ['canonical-cross-backend'],
        dryRunReadOnly: false,
      }).success,
    ).toBe(false);

    expect(
      RunConformanceSuiteSchema.safeParse({
        targets: ['canonical-cross-backend'],
        dryRunReadOnly: true,
      }).success,
    ).toBe(true);
  });
});

describe('Capability-Ring Policy Engine', () => {
  it('assigns RING_0_READ_ONLY for benign repo file reads and blocks .env', () => {
    const ok = evaluatePolicy('read_repo_file', { path: 'tests/run_conformance.py' });
    expect(ok.allowed).toBe(true);
    expect(ok.ring).toBe('RING_0_READ_ONLY');

    const blocked = evaluatePolicy('read_repo_file', { path: '.env' });
    expect(blocked.allowed).toBe(false);
    expect(blocked.ring).toBe('RING_2_BLOCKED');
    expect(blocked.violations[0]?.ruleId).toBe('POLICY_SENSITIVE_FILE_DENIED');
  });

  it('blocks @ts-ignore, eslint-disable, skipped tests, wildcard IAM, and destructive shell flags', () => {
    const cases: Array<[string, string]> = [
      ['+@ts-ignore\n+const x: any = 1;', 'POLICY_SUPPRESSION_TS_IGNORE'],
      ['+/* eslint-disable no-console */', 'POLICY_SUPPRESSION_ESLINT'],
      ['+it.skip("breaks parity", () => {});', 'POLICY_TEST_SKIP'],
      ['+{"Effect": "Allow", "Action": "*", "Resource": "*"}', 'POLICY_WILDCARD_IAM'],
      ['+rm -rf /tmp/something && rm -rf /', 'POLICY_DESTRUCTIVE_SHELL'],
      ['+<<<<<<< HEAD\n+foo\n+=======\n+bar\n+>>>>>>> main', 'POLICY_CONFLICT_MARKERS'],
      ['+continue-on-error: true', 'POLICY_CI_TAMPER'],
    ];

    for (const [diff, expectedRule] of cases) {
      const decision = evaluatePolicy('propose_patch_plan', {
        targetFiles: ['backends/express-api/src/routes/jobs.ts'],
        unifiedDiff: diff,
      });
      expect(decision.allowed).toBe(false);
      expect(decision.ring).toBe('RING_2_BLOCKED');
      expect(decision.violations.some((v) => v.ruleId === expectedRule)).toBe(true);
    }
  });

  it('blocks unauthorized pnpm-lock.yaml and destructive >15-line schema deletions', () => {
    const lockfileDecision = evaluatePolicy('propose_patch_plan', {
      targetFiles: ['apps/tech-portal/pnpm-lock.yaml'],
      unifiedDiff: '+lockfileVersion: 9.0',
    });
    expect(lockfileDecision.allowed).toBe(false);
    expect(lockfileDecision.violations.some((v) => v.ruleId === 'POLICY_UNAUTHORIZED_LOCKFILE')).toBe(
      true,
    );

    const bigDeletion = [
      '--- a/backends/express-api/prisma/schema.prisma',
      '+++ b/backends/express-api/prisma/schema.prisma',
      ...Array.from({ length: 18 }, (_, i) => `-  field_${i} String`),
    ].join('\n');

    const schemaDecision = evaluatePolicy('propose_patch_plan', {
      targetFiles: ['backends/express-api/prisma/schema.prisma'],
      unifiedDiff: bigDeletion,
    });
    expect(schemaDecision.allowed).toBe(false);
    expect(
      schemaDecision.violations.some((v) => v.ruleId === 'POLICY_DESTRUCTIVE_SCHEMA_DELETION'),
    ).toBe(true);
  });

  it('allows clean patch plans under RING_1_SANDBOX_MUTATION', () => {
    const decision = evaluatePolicy('propose_patch_plan', {
      targetFiles: ['backends/express-api/src/controllers/jobController.ts'],
      unifiedDiff: [
        '--- a/backends/express-api/src/controllers/jobController.ts',
        '+++ b/backends/express-api/src/controllers/jobController.ts',
        '-  return res.json({ tenant_id: job.tenantId });',
        '+  return res.json({ tenantId: job.tenantId });',
      ].join('\n'),
    });
    expect(decision.allowed).toBe(true);
    expect(decision.ring).toBe('RING_1_SANDBOX_MUTATION');
    expect(decision.violations).toHaveLength(0);
  });
});

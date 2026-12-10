import { describe, expect, it } from 'vitest';
import { PlanRegistry } from '../src/governance/plan-registry.js';
import { CONFORMANCE_TARGET_SPECS } from '../src/runner/targets.js';
import {
  buildDockerRunArgs,
  runConformanceTargets,
} from '../src/runner/docker-runner.js';
import type { ExecFileFn } from '../src/runner/worktree.js';

describe('Docker Sandbox Runner Hardening', () => {
  it('enforces non-root UID, cap-drop, read-only rootfs, resource limits, and network=none', () => {
    const spec = CONFORMANCE_TARGET_SPECS['unit-tests-js'];
    const args = buildDockerRunArgs({
      spec,
      worktreePath: '/tmp/wt-123',
      containerName: 'crm-sandbox-test',
    });

    expect(args).toContain('--user');
    expect(args).toContain('10001:10001');
    expect(args).toContain('--cap-drop=ALL');
    expect(args).toContain('--security-opt=no-new-privileges:true');
    expect(args).toContain('--read-only');
    expect(args).toContain('--pids-limit');
    expect(args).toContain('--memory');
    expect(args).toContain('--cpus');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args[args.length - 1]).toBe(spec.command);
  });

  it('uses isolated internal network for canonical-cross-backend PG16 runs', () => {
    const spec = CONFORMANCE_TARGET_SPECS['canonical-cross-backend'];
    const args = buildDockerRunArgs({
      spec,
      worktreePath: '/tmp/wt-456',
      containerName: 'crm-sandbox-e2e',
      networkName: 'crm-sandbox-net-abc',
    });

    expect(args[args.indexOf('--network') + 1]).toBe('crm-sandbox-net-abc');
  });

  it('runs worktree apply, executes sandbox, redacts secrets, and cleans up on timeout', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const mockExec: ExecFileFn = async (file, args) => {
      calls.push({ file, args });
      if (file === 'docker' && args[0] === 'run' && args.includes('node scripts/verify-migrations.mjs')) {
        return {
          stdout: 'Migrations OK\nDEBUG DATABASE_URL=postgresql://u:LeakyPass123@pg:5432/db',
          stderr: '',
        };
      }
      if (file === 'docker' && args[0] === 'run' && args.includes('node --test tests/ci-gate.test.mjs tests/docker-runtime-smoke.test.mjs')) {
        const err = Object.assign(new Error('Timed out'), {
          killed: true,
          signal: 'SIGTERM',
          stdout: 'Running tests...',
          stderr: 'TIMEOUT',
        });
        throw err;
      }
      return { stdout: '', stderr: '' };
    };

    const registry = new PlanRegistry();
    const plan = registry.register({
      title: 'Fix migration idempotency',
      rationale: 'Use CREATE TABLE IF NOT EXISTS',
      targetFiles: ['shared/migrations/001_init.sql'],
      unifiedDiff: '--- a/shared/migrations/001_init.sql\n+++ b/shared/migrations/001_init.sql\n+CREATE TABLE IF NOT EXISTS foo (id int);\n',
      policyAudit: { allowed: true, ring: 'RING_1_SANDBOX_MUTATION', violations: [] },
    });

    const result = await runConformanceTargets(
      {
        targets: ['database-contracts', 'lint-schemas'],
        planId: plan.planId,
        dryRunReadOnly: false,
        timeoutSeconds: 60,
      },
      plan,
      { repoRoot: process.cwd(), exec: mockExec },
    );

    expect(result.allPassed).toBe(false);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]?.passed).toBe(true);
    expect(result.results[0]?.outputTail.join('\n')).not.toContain('LeakyPass123');
    expect(result.results[0]?.outputTail.join('\n')).toContain('[REDACTED:PASSWORD]');

    expect(result.results[1]?.passed).toBe(false);
    expect(result.results[1]?.timedOut).toBe(true);
    expect(result.results[1]?.exitCode).toBe(124);

    // Verify forced container kill + worktree cleanup both happened
    expect(calls.some((c) => c.file === 'docker' && c.args[0] === 'rm' && c.args[1] === '-f')).toBe(true);
    expect(calls.some((c) => c.file === 'git' && c.args[0] === 'worktree' && c.args[1] === 'remove')).toBe(true);
  });

  it('rejects TOCTOU plan digest tampering before git apply', async () => {
    const registry = new PlanRegistry();
    const plan = registry.register({
      title: 'Legit plan',
      rationale: 'Legitimate change',
      targetFiles: ['README.md'],
      unifiedDiff: '+hello\n',
      policyAudit: { allowed: true, ring: 'RING_1_SANDBOX_MUTATION', violations: [] },
    });

    // Mutate diff after registration to simulate TOCTOU tampering
    const tamperedPlan = { ...plan, unifiedDiff: '+tampered\n' };
    const mockExec: ExecFileFn = async () => ({ stdout: '', stderr: '' });

    await expect(
      runConformanceTargets(
        {
          targets: ['lint-schemas'],
          planId: plan.planId,
          dryRunReadOnly: false,
          timeoutSeconds: 60,
        },
        tamperedPlan,
        { repoRoot: process.cwd(), exec: mockExec },
      ),
    ).rejects.toThrow(/digest mismatch/);
  });
});

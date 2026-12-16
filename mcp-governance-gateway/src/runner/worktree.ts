import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { RegisteredPlan } from '../governance/plan-registry.js';

const execFileAsync = promisify(execFile);

export class WorktreeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'WorktreeError';
    this.code = code;
  }
}

export interface EphemeralWorktree {
  worktreePath: string;
  appliedPlanId: string | null;
  cleanup: () => Promise<void>;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { cwd?: string; timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultExecFile: ExecFileFn = async (file, args, options) => {
  const res = await execFileAsync(file, [...args], {
    cwd: options?.cwd,
    timeout: options?.timeout ?? 30_000,
    maxBuffer: options?.maxBuffer ?? 10 * 1024 * 1024,
  });
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
};

export async function createEphemeralWorktree(options: {
  repoRoot: string;
  plan?: RegisteredPlan;
  exec?: ExecFileFn;
}): Promise<EphemeralWorktree> {
  const exec = options.exec ?? defaultExecFile;
  const runSuffix = randomBytes(6).toString('hex');
  const worktreePath = path.join(os.tmpdir(), `servicing-crm-wt-${runSuffix}`);

  await exec('git', ['worktree', 'add', '--detach', worktreePath, 'HEAD'], {
    cwd: options.repoRoot,
  });

  const cleanup = async (): Promise<void> => {
    try {
      await exec('git', ['worktree', 'remove', '--force', worktreePath], {
        cwd: options.repoRoot,
      });
    } catch {
      await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
    }
  };

  if (options.plan) {
    // Re-verify SHA-256 digest to prevent TOCTOU tampering between registration and apply
    const actualSha = createHash('sha256')
      .update(options.plan.unifiedDiff, 'utf8')
      .digest('hex');

    if (actualSha !== options.plan.diffSha256) {
      await cleanup();
      throw new WorktreeError(
        'PLAN_DIGEST_MISMATCH',
        `Plan ${options.plan.planId} diff digest mismatch before git apply`,
      );
    }

    const patchFile = path.join(os.tmpdir(), `servicing-crm-patch-${runSuffix}.diff`);
    try {
      await fs.writeFile(patchFile, options.plan.unifiedDiff, 'utf8');
      await exec('git', ['apply', '--check', patchFile], { cwd: worktreePath });
      await exec('git', ['apply', patchFile], { cwd: worktreePath });
    } catch (err) {
      await cleanup();
      const detail = err instanceof Error ? err.message : String(err);
      throw new WorktreeError(
        'PATCH_APPLY_FAILED',
        `Failed to cleanly apply plan ${options.plan.planId} to detached worktree: ${detail}`,
      );
    } finally {
      await fs.rm(patchFile, { force: true }).catch(() => {});
    }
  }

  return {
    worktreePath,
    appliedPlanId: options.plan?.planId ?? null,
    cleanup,
  };
}

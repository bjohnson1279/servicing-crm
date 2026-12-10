import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ConformanceTarget, ToolInputMap } from '../schemas/tools.js';
import type { RegisteredPlan } from '../governance/plan-registry.js';
import { redactSecrets } from '../security/redactor.js';
import { CONFORMANCE_TARGET_SPECS, type TargetSpec } from './targets.js';
import {
  createEphemeralWorktree,
  type ExecFileFn,
} from './worktree.js';

const execFileAsync = promisify(execFile);

export interface TargetRunArtifact {
  target: ConformanceTarget;
  passed: boolean;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  command: string;
  image: string;
  networkMode: string;
  artifactDigest: string;
  redactionCount: number;
  outputTail: string[];
}

export interface ConformanceSuiteResult {
  allPassed: boolean;
  planId: string | null;
  diffSha256: string | null;
  dryRunReadOnly: boolean;
  totalDurationMs: number;
  results: TargetRunArtifact[];
}

export interface DockerRunnerOptions {
  repoRoot?: string;
  exec?: ExecFileFn;
  dockerBinary?: string;
}

const defaultExec: ExecFileFn = async (file, args, options) => {
  const res = await execFileAsync(file, [...args], {
    cwd: options?.cwd,
    timeout: options?.timeout ?? 180_000,
    maxBuffer: options?.maxBuffer ?? 16 * 1024 * 1024,
  });
  return { stdout: String(res.stdout), stderr: String(res.stderr) };
};

export function buildDockerRunArgs(params: {
  spec: TargetSpec;
  worktreePath: string;
  containerName: string;
  networkName?: string;
  env?: Record<string, string>;
}): string[] {
  const { spec, worktreePath, containerName, networkName, env } = params;
  const networkFlag =
    spec.networkMode === 'internal' && networkName ? networkName : 'none';

  const args: string[] = [
    'run',
    '--rm',
    '--name',
    containerName,
    '--user',
    '10001:10001',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=256m',
    '--pids-limit',
    String(spec.pidsLimit),
    '--memory',
    spec.memoryLimit,
    '--cpus',
    spec.cpuLimit,
    '--network',
    networkFlag,
    '--workdir',
    '/workspace',
    '-v',
    `${worktreePath}:/workspace:rw`,
  ];

  if (env) {
    for (const [key, value] of Object.entries(env)) {
      args.push('-e', `${key}=${value}`);
    }
  }

  args.push(spec.image, spec.command);
  return args;
}

export async function runConformanceTargets(
  input: ToolInputMap['run_conformance_suite'],
  plan: RegisteredPlan | undefined,
  options: DockerRunnerOptions = {},
): Promise<ConformanceSuiteResult> {
  const exec = options.exec ?? defaultExec;
  const dockerBin = options.dockerBinary ?? 'docker';
  const repoRoot =
    options.repoRoot ??
    process.env.SERVICING_CRM_REPO_ROOT ??
    path.resolve(process.cwd(), '..');

  const suiteStart = Date.now();
  const worktree = await createEphemeralWorktree({
    repoRoot,
    plan,
    exec,
  });

  const needsInternalPg = input.targets.some(
    (t) => CONFORMANCE_TARGET_SPECS[t].requiresPostgresSidecar,
  );
  const runId = randomBytes(6).toString('hex');
  const internalNet = needsInternalPg ? `crm-sandbox-net-${runId}` : undefined;
  const pgContainer = needsInternalPg ? `crm-sandbox-pg-${runId}` : undefined;
  const ephemeralPgPassword = randomBytes(16).toString('hex');

  const results: TargetRunArtifact[] = [];

  try {
    if (internalNet && pgContainer) {
      await exec(dockerBin, ['network', 'create', '--internal', internalNet]);
      await exec(dockerBin, [
        'run',
        '-d',
        '--rm',
        '--name',
        pgContainer,
        '--network',
        internalNet,
        '--memory',
        '512m',
        '--cpus',
        '1.0',
        '-e',
        'POSTGRES_USER=sandbox_user',
        '-e',
        `POSTGRES_PASSWORD=${ephemeralPgPassword}`,
        '-e',
        'POSTGRES_DB=servicing_crm_sandbox',
        'postgres:16.16-alpine',
      ]);
    }

    for (const targetId of input.targets) {
      const spec = CONFORMANCE_TARGET_SPECS[targetId];
      const containerName = `crm-sandbox-${targetId}-${randomBytes(4).toString('hex')}`;
      const timeoutMs = Math.min(input.timeoutSeconds, spec.defaultTimeoutSeconds) * 1000;

      const env: Record<string, string> = {
        CI: 'true',
        NODE_ENV: 'test',
      };
      if (spec.requiresPostgresSidecar && pgContainer) {
        env.DATABASE_URL = `postgresql://sandbox_user:${ephemeralPgPassword}@${pgContainer}:5432/servicing_crm_sandbox`;
      }

      const dockerArgs = buildDockerRunArgs({
        spec,
        worktreePath: worktree.worktreePath,
        containerName,
        networkName: internalNet,
        env,
      });

      const targetStart = Date.now();
      let exitCode = 0;
      let timedOut = false;
      let combinedOutput = '';

      try {
        const res = await exec(dockerBin, dockerArgs, { timeout: timeoutMs });
        combinedOutput = [res.stdout, res.stderr].filter(Boolean).join('\n');
      } catch (err: unknown) {
        const execErr = err as {
          code?: number | string;
          killed?: boolean;
          signal?: string;
          stdout?: string;
          stderr?: string;
          message?: string;
        };
        timedOut = Boolean(execErr.killed || execErr.signal === 'SIGTERM' || execErr.signal === 'SIGKILL');
        exitCode = typeof execErr.code === 'number' ? execErr.code : timedOut ? 124 : 1;
        combinedOutput = [execErr.stdout, execErr.stderr, execErr.message]
          .filter(Boolean)
          .join('\n');

        // Guarantee container termination on timeout or abnormal exit
        await exec(dockerBin, ['rm', '-f', containerName]).catch(() => {});
      }

      const durationMs = Date.now() - targetStart;
      const redacted = redactSecrets(combinedOutput);
      const outputTail = redacted.redactedText.split(/\r?\n/).slice(-120);
      const artifactDigest = createHash('sha256')
        .update(`${targetId}:${exitCode}:${redacted.redactedText}`, 'utf8')
        .digest('hex');

      results.push({
        target: targetId,
        passed: exitCode === 0 && !timedOut,
        exitCode,
        timedOut,
        durationMs,
        command: spec.command,
        image: spec.image,
        networkMode: spec.networkMode,
        artifactDigest,
        redactionCount: redacted.redactionCount,
        outputTail,
      });
    }
  } finally {
    if (pgContainer) {
      await exec(dockerBin, ['rm', '-f', pgContainer]).catch(() => {});
    }
    if (internalNet) {
      await exec(dockerBin, ['network', 'rm', internalNet]).catch(() => {});
    }
    await worktree.cleanup();
  }

  return {
    allPassed: results.every((r) => r.passed),
    planId: plan?.planId ?? null,
    diffSha256: plan?.diffSha256 ?? null,
    dryRunReadOnly: !plan,
    totalDurationMs: Date.now() - suiteStart,
    results,
  };
}

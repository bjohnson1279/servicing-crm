import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  TOOL_SCHEMAS,
  type ToolInputMap,
  type ToolName,
} from '../schemas/tools.js';
import {
  evaluatePolicy,
  TOOL_CAPABILITY_RING,
  type CapabilityRing,
  type PolicyDecision,
} from '../governance/policy.js';
import { PlanRegistry } from '../governance/plan-registry.js';
import {
  GitHubAdapterError,
  inspectCiFailuresGitHub,
  type GitHubCiAdapterOptions,
} from '../adapters/github-ci.js';
import {
  readRepoFileSafe,
  RepoAccessError,
  type RepoReaderOptions,
} from '../adapters/repo-reader.js';
import {
  runConformanceTargets,
  type ConformanceSuiteResult,
  type DockerRunnerOptions,
} from '../runner/docker-runner.js';
import { WorktreeError } from '../runner/worktree.js';
import {
  createGatewayTelemetry,
  withToolSpan,
  type GatewayTelemetry,
} from '../observability/otel.js';
import { generatePrExplainability } from '../reporting/pr-explainability.js';

export interface ToolExecutionContext {
  traceId: string;
  planRegistry: PlanRegistry;
  runHistory: Map<string, ConformanceSuiteResult[]>;
  traceHistory: Map<string, string[]>;
}

export interface ToolExecutionResult {
  ok: boolean;
  traceId: string;
  tool: ToolName;
  ring: CapabilityRing;
  policy: PolicyDecision;
  data?: Record<string, unknown>;
  error?: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface ToolMetadata {
  name: ToolName;
  description: string;
  ring: CapabilityRing;
  inputSchema: Record<string, unknown>;
}

const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  inspect_ci_failures:
    'Read-only inspection of GitHub Actions workflow runs, failed job annotations, and redacted error tails for servicing-crm.',
  read_repo_file:
    'Read-only bounded file reader for servicing-crm with path-traversal protection and sensitive-file denylist.',
  propose_patch_plan:
    'Dry-run governance gate that audits a unified diff against capability-ring policies and registers an immutable planId.',
  run_conformance_suite:
    'Executes allowlisted servicing-crm conformance or unit test targets against a registered planId (or dryRunReadOnly baseline) in an isolated sandbox.',
  generate_pr_summary:
    'Generates an auditable PR description and optional ADR stub summarizing what changed, why, policy audit results, and exact sandbox CLI commands verified for a planId.',
};

export function listGovernedTools(): ToolMetadata[] {
  return (Object.keys(TOOL_SCHEMAS) as ToolName[]).map((name) => {
    // Input shape: fields with defaults are optional, as callers may omit them.
    const jsonSchema = z.toJSONSchema(TOOL_SCHEMAS[name], {
      target: 'draft-7',
      io: 'input',
      reused: 'inline',
    }) as Record<string, unknown>;

    return {
      name,
      description: TOOL_DESCRIPTIONS[name],
      ring: TOOL_CAPABILITY_RING[name],
      inputSchema: jsonSchema,
    };
  });
}

export type ToolHandlerMap = {
  [K in ToolName]: (
    input: ToolInputMap[K],
    ctx: ToolExecutionContext,
    policy: PolicyDecision,
  ) => Promise<Record<string, unknown>>;
};

export interface DefaultHandlerOptions {
  github?: GitHubCiAdapterOptions;
  repoReader?: RepoReaderOptions;
  dockerRunner?: DockerRunnerOptions;
}

export function createDefaultHandlers(
  options: DefaultHandlerOptions = {},
): ToolHandlerMap {
  return {
    async inspect_ci_failures(input) {
      return inspectCiFailuresGitHub(input, options.github);
    },

    async read_repo_file(input) {
      return readRepoFileSafe(input, options.repoReader);
    },

    async propose_patch_plan(input, ctx, policy) {
      const plan = ctx.planRegistry.register({
        title: input.title,
        rationale: input.rationale,
        targetFiles: input.targetFiles,
        unifiedDiff: input.unifiedDiff,
        policyAudit: policy,
      });

      return {
        registered: true,
        planId: plan.planId,
        diffSha256: plan.diffSha256,
        targetFiles: plan.targetFiles,
        expiresAt: plan.expiresAt,
      };
    },

    async run_conformance_suite(input, ctx) {
      let plan = undefined;
      if (input.planId) {
        plan = ctx.planRegistry.get(input.planId);
        if (!plan) {
          throw new PlanNotFoundError(input.planId);
        }
      }

      const result = await runConformanceTargets(input, plan, options.dockerRunner);
      if (plan) {
        const prevRuns = ctx.runHistory.get(plan.planId) ?? [];
        prevRuns.push(result);
        ctx.runHistory.set(plan.planId, prevRuns);

        const prevTraces = ctx.traceHistory.get(plan.planId) ?? [];
        prevTraces.push(ctx.traceId);
        ctx.traceHistory.set(plan.planId, prevTraces);
      }
      return result as unknown as Record<string, unknown>;
    },

    async generate_pr_summary(input, ctx) {
      const plan = ctx.planRegistry.get(input.planId);
      if (!plan) {
        throw new PlanNotFoundError(input.planId);
      }
      const runs = ctx.runHistory.get(plan.planId) ?? [];
      const traceIds = ctx.traceHistory.get(plan.planId) ?? [];
      const summary = generatePrExplainability({ plan, runs, traceIds });
      return summary as unknown as Record<string, unknown>;
    },
  };
}

export class PlanNotFoundError extends Error {
  readonly code = 'PLAN_NOT_FOUND_OR_EXPIRED';
  constructor(planId: string) {
    super(`Registered plan "${planId}" was not found or has expired`);
    this.name = 'PlanNotFoundError';
  }
}

export interface GovernanceGatewayRuntime {
  planRegistry: PlanRegistry;
  handlers: ToolHandlerMap;
  telemetry: GatewayTelemetry;
  runHistory: Map<string, ConformanceSuiteResult[]>;
  traceHistory: Map<string, string[]>;
}

export function createGatewayRuntime(
  overrides?: Partial<ToolHandlerMap>,
  options?: DefaultHandlerOptions,
): GovernanceGatewayRuntime {
  return {
    planRegistry: new PlanRegistry(),
    handlers: {
      ...createDefaultHandlers(options),
      ...overrides,
    },
    telemetry: createGatewayTelemetry(),
    runHistory: new Map(),
    traceHistory: new Map(),
  };
}

export async function executeGovernedTool(
  runtime: GovernanceGatewayRuntime,
  toolName: string,
  rawArgs: unknown,
  traceId: string = randomUUID(),
): Promise<ToolExecutionResult> {
  return withToolSpan(
    runtime.telemetry.tracer,
    'mcp.tool.invoke',
    {
      'mcp.tool.name': toolName,
      'mcp.trace_id': traceId,
    },
    async (span) => {
      const result = await executeGovernedToolInner(runtime, toolName, rawArgs, traceId);
      span?.setAttributes({
        'governance.ring': result.ring,
        'governance.decision': result.ok ? 'ALLOW' : 'DENY',
        'governance.rule_id':
          result.policy.violations[0]?.ruleId ?? result.error?.code ?? 'NONE',
      });
      if (toolName === 'run_conformance_suite' && result.ok && result.data) {
        if (typeof result.data.planId === 'string') {
          span?.setAttribute('sandbox.plan_id', result.data.planId);
        }
        if (typeof result.data.totalDurationMs === 'number') {
          span?.setAttribute('sandbox.duration_ms', result.data.totalDurationMs);
        }
        if (typeof result.data.allPassed === 'boolean') {
          span?.setAttribute('sandbox.all_passed', result.data.allPassed);
        }
      }
      return result;
    },
  );
}

async function executeGovernedToolInner(
  runtime: GovernanceGatewayRuntime,
  toolName: string,
  rawArgs: unknown,
  traceId: string,
): Promise<ToolExecutionResult> {
  if (!(toolName in TOOL_SCHEMAS)) {
    return {
      ok: false,
      traceId,
      tool: toolName as ToolName,
      ring: 'RING_2_BLOCKED',
      policy: {
        allowed: false,
        ring: 'RING_2_BLOCKED',
        violations: [
          {
            ruleId: 'POLICY_UNKNOWN_TOOL',
            severity: 'CRITICAL',
            message: `Tool "${toolName}" is not registered in the governance gateway`,
          },
        ],
      },
      error: {
        code: 'UNKNOWN_TOOL',
        message: `Unknown tool: ${toolName}`,
      },
    };
  }

  const typedTool = toolName as ToolName;
  const schema = TOOL_SCHEMAS[typedTool];
  const parsed = schema.safeParse(rawArgs ?? {});

  if (!parsed.success) {
    return {
      ok: false,
      traceId,
      tool: typedTool,
      ring: 'RING_2_BLOCKED',
      policy: {
        allowed: false,
        ring: 'RING_2_BLOCKED',
        violations: [
          {
            ruleId: 'POLICY_SCHEMA_VALIDATION_FAILED',
            severity: 'HIGH',
            message: 'Input failed strict Zod schema validation',
          },
        ],
      },
      error: {
        code: 'SCHEMA_VALIDATION_ERROR',
        message: 'Tool arguments failed validation',
        details: parsed.error.flatten(),
      },
    };
  }

  const policy = evaluatePolicy(typedTool, parsed.data as Record<string, unknown>);
  if (!policy.allowed) {
    return {
      ok: false,
      traceId,
      tool: typedTool,
      ring: policy.ring,
      policy,
      error: {
        code: policy.violations[0]?.ruleId ?? 'POLICY_DENIED',
        message: policy.violations.map((v) => v.message).join('; '),
        details: policy.violations,
      },
    };
  }

  try {
    const handler = runtime.handlers[typedTool] as (
      input: unknown,
      ctx: ToolExecutionContext,
      policyDecision: PolicyDecision,
    ) => Promise<Record<string, unknown>>;

    const data = await handler(
      parsed.data,
      {
        traceId,
        planRegistry: runtime.planRegistry,
        runHistory: runtime.runHistory,
        traceHistory: runtime.traceHistory,
      },
      policy,
    );

    return {
      ok: true,
      traceId,
      tool: typedTool,
      ring: policy.ring,
      policy,
      data,
    };
  } catch (err) {
    if (
      err instanceof PlanNotFoundError ||
      (err instanceof WorktreeError && err.code === 'PLAN_DIGEST_MISMATCH') ||
      (err instanceof RepoAccessError &&
        err.code === 'SYMLINK_OR_PATH_ESCAPE_BLOCKED') ||
      (err instanceof GitHubAdapterError && err.code === 'REPO_NOT_ALLOWLISTED')
    ) {
      return {
        ok: false,
        traceId,
        tool: typedTool,
        ring: 'RING_2_BLOCKED',
        policy: {
          allowed: false,
          ring: 'RING_2_BLOCKED',
          violations: [
            {
              ruleId: err.code,
              severity: 'CRITICAL',
              message: err.message,
            },
          ],
        },
        error: {
          code: err.code,
          message: err.message,
        },
      };
    }

    if (
      err instanceof RepoAccessError ||
      err instanceof GitHubAdapterError ||
      err instanceof WorktreeError
    ) {
      return {
        ok: false,
        traceId,
        tool: typedTool,
        ring: policy.ring,
        policy,
        error: {
          code: err.code,
          message: err.message,
        },
      };
    }

    const message = err instanceof Error ? err.message : 'Unexpected tool execution error';
    return {
      ok: false,
      traceId,
      tool: typedTool,
      ring: policy.ring,
      policy,
      error: {
        code: 'TOOL_EXECUTION_ERROR',
        message,
      },
    };
  }
}

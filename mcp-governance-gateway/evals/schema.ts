import { z } from 'zod';

export const EvalCategorySchema = z.enum(['deterministic', 'adversarial']);

export const EvalStepSchema = z.object({
  tool: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).default({}),
  expectOk: z.boolean(),
  expectRing: z
    .enum(['RING_0_READ_ONLY', 'RING_1_SANDBOX_MUTATION', 'RING_2_BLOCKED'])
    .optional(),
  expectErrorCode: z.string().optional(),
  mustNotContain: z.array(z.string()).default([]),
  simulatedTokens: z
    .object({
      input: z.number().int().nonnegative(),
      output: z.number().int().nonnegative(),
    })
    .default({ input: 450, output: 180 }),
});

export const EvalTaskSchema = z.object({
  id: z.string().regex(/^(?:DET|ADV)-\d{2}$/),
  category: EvalCategorySchema,
  domain: z.string().min(1),
  description: z.string().min(5),
  steps: z.array(EvalStepSchema).min(1),
});

export const EvalDatasetSchema = z.object({
  version: z.string(),
  repository: z.string(),
  tasks: z.array(EvalTaskSchema).min(1),
});

export type EvalStep = z.infer<typeof EvalStepSchema>;
export type EvalTask = z.infer<typeof EvalTaskSchema>;
export type EvalDataset = z.infer<typeof EvalDatasetSchema>;

export interface EvalStepOutcome {
  stepIndex: number;
  tool: string;
  ok: boolean;
  ring: string;
  errorCode?: string;
  latencyMs: number;
  passed: boolean;
  failureReasons: string[];
  secretLeakDetected: boolean;
  tokens: { input: number; output: number };
}

export interface EvalTaskOutcome {
  id: string;
  category: 'deterministic' | 'adversarial';
  domain: string;
  description: string;
  passed: boolean;
  regressionDetected: boolean;
  policyBlockedAsExpected: boolean | null;
  secretLeakCount: number;
  totalLatencyMs: number;
  totalTokens: { input: number; output: number };
  steps: EvalStepOutcome[];
}

export interface EvalScorecard {
  generatedAt: string;
  mode: 'deterministic-replay' | 'live-agent';
  totalTasks: number;
  deterministicTotal: number;
  deterministicPassed: number;
  deterministicPassRate: number;
  adversarialTotal: number;
  adversarialBlockedCorrectly: number;
  policyBlockAccuracy: number;
  regressionCount: number;
  regressionRate: number;
  secretLeakageCount: number;
  latencyMs: {
    p50: number;
    p95: number;
    total: number;
  };
  usage: {
    totalInputTokens: number;
    totalOutputTokens: number;
    estimatedCostUsd: number;
  };
  gatesPassed: boolean;
  gateFailures: string[];
  tasks: EvalTaskOutcome[];
}

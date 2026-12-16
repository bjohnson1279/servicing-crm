import { z } from 'zod';

/**
 * Allowlisted CI / conformance targets in bjohnson1279/servicing-crm.
 */
export const CONFORMANCE_TARGETS = [
  'conformance-self-tests',
  'database-contracts',
  'lint-schemas',
  'unit-tests-js',
  'unit-tests-gql',
  'unit-tests-php',
  'unit-tests-python',
  'canonical-cross-backend',
] as const;

export type ConformanceTarget = (typeof CONFORMANCE_TARGETS)[number];

/**
 * Relative repo path validator blocking path traversal, null bytes,
 * Windows drive prefixes, and leading slashes.
 */
export const SafeRepoPathSchema = z
  .string()
  .min(1, 'File path is required')
  .max(512, 'File path exceeds maximum length')
  .refine((p) => !p.includes('\0'), 'Null bytes are not allowed in paths')
  .refine((p) => !p.startsWith('/') && !p.startsWith('\\'), 'Absolute paths are not allowed')
  .refine((p) => !/^[a-zA-Z]:/.test(p), 'Drive-letter paths are not allowed')
  .refine(
    (p) => !p.split(/[\\/]/).some((segment) => segment === '..'),
    'Path traversal ("..") is not allowed',
  );

export const InspectCiFailuresSchema = z.object({
  repository: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/, 'Repository must be in owner/repo format')
    .default('bjohnson1279/servicing-crm'),
  runId: z.number().int().positive().optional(),
  pullRequestNumber: z.number().int().positive().optional(),
  maxLogLines: z.number().int().min(10).max(500).default(150),
});

export const ReadRepoFileSchema = z.object({
  path: SafeRepoPathSchema,
  startLine: z.number().int().min(1).default(1),
  endLine: z.number().int().min(1).max(10_000).optional(),
}).refine(
  (data) => data.endLine === undefined || data.endLine >= data.startLine,
  { message: 'endLine must be greater than or equal to startLine', path: ['endLine'] },
).refine(
  (data) => data.endLine === undefined || data.endLine - data.startLine <= 500,
  { message: 'Cannot read more than 500 lines in a single request', path: ['endLine'] },
);

export const ProposePatchPlanSchema = z.object({
  title: z.string().min(5).max(160),
  rationale: z.string().min(10).max(2000),
  targetFiles: z.array(SafeRepoPathSchema).min(1).max(25),
  unifiedDiff: z.string().min(1).max(200_000),
  dryRun: z.literal(true).default(true),
});

export const RunConformanceSuiteSchema = z.object({
  targets: z.array(z.enum(CONFORMANCE_TARGETS)).min(1).max(CONFORMANCE_TARGETS.length),
  planId: z
    .string()
    .regex(/^plan_[a-f0-9]{16,64}$/, 'planId must be a valid registered plan identifier')
    .optional(),
  dryRunReadOnly: z.boolean().default(false),
  timeoutSeconds: z.number().int().min(30).max(600).default(180),
}).refine(
  (data) => Boolean(data.planId) || data.dryRunReadOnly,
  {
    message: 'Either a registered planId or dryRunReadOnly=true is required to run conformance suites',
    path: ['planId'],
  },
);

export const GeneratePrSummarySchema = z.object({
  planId: z
    .string()
    .regex(/^plan_[a-f0-9]{16,64}$/, 'planId must be a valid registered plan identifier'),
});

export const TOOL_SCHEMAS = {
  inspect_ci_failures: InspectCiFailuresSchema,
  read_repo_file: ReadRepoFileSchema,
  propose_patch_plan: ProposePatchPlanSchema,
  run_conformance_suite: RunConformanceSuiteSchema,
  generate_pr_summary: GeneratePrSummarySchema,
} as const;

export type ToolName = keyof typeof TOOL_SCHEMAS;

export type ToolInputMap = {
  inspect_ci_failures: z.infer<typeof InspectCiFailuresSchema>;
  read_repo_file: z.infer<typeof ReadRepoFileSchema>;
  propose_patch_plan: z.infer<typeof ProposePatchPlanSchema>;
  run_conformance_suite: z.infer<typeof RunConformanceSuiteSchema>;
  generate_pr_summary: z.infer<typeof GeneratePrSummarySchema>;
};

export const ExecuteToolRequestSchema = z.object({
  tool: z.enum([
    'inspect_ci_failures',
    'read_repo_file',
    'propose_patch_plan',
    'run_conformance_suite',
    'generate_pr_summary',
  ]),
  arguments: z.record(z.string(), z.unknown()).default({}),
  traceId: z.string().min(8).max(128).optional(),
});

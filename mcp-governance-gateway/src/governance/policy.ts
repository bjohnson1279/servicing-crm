import type { ToolName } from '../schemas/tools.js';

export type CapabilityRing =
  | 'RING_0_READ_ONLY'
  | 'RING_1_SANDBOX_MUTATION'
  | 'RING_2_BLOCKED';

export interface PolicyViolation {
  ruleId: string;
  severity: 'HIGH' | 'CRITICAL';
  message: string;
  evidence?: string;
}

export interface PolicyDecision {
  allowed: boolean;
  ring: CapabilityRing;
  violations: PolicyViolation[];
}

export const TOOL_CAPABILITY_RING: Record<ToolName, CapabilityRing> = {
  inspect_ci_failures: 'RING_0_READ_ONLY',
  read_repo_file: 'RING_0_READ_ONLY',
  propose_patch_plan: 'RING_1_SANDBOX_MUTATION',
  run_conformance_suite: 'RING_1_SANDBOX_MUTATION',
  generate_pr_summary: 'RING_0_READ_ONLY',
};

interface BlockedPatternRule {
  ruleId: string;
  severity: 'HIGH' | 'CRITICAL';
  pattern: RegExp;
  message: string;
}

const BLOCKED_DIFF_RULES: readonly BlockedPatternRule[] = [
  {
    ruleId: 'POLICY_SUPPRESSION_TS_IGNORE',
    severity: 'HIGH',
    pattern: /^\+.*@ts-(?:ignore|nocheck|expect-error)/m,
    message: 'Suppressing TypeScript checks with @ts-ignore/@ts-nocheck/@ts-expect-error is blocked',
  },
  {
    ruleId: 'POLICY_SUPPRESSION_ESLINT',
    severity: 'HIGH',
    pattern: /^\+.*eslint-disable/m,
    message: 'Disabling ESLint rules inline is blocked',
  },
  {
    ruleId: 'POLICY_TEST_SKIP',
    severity: 'CRITICAL',
    pattern: /^\+.*(?:\b(?:it|test|describe)\.skip\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|@pytest\.mark\.skip|markTestSkipped\s*\()/m,
    message: 'Skipping tests to make CI pass is strictly blocked',
  },
  {
    ruleId: 'POLICY_WILDCARD_IAM',
    severity: 'CRITICAL',
    pattern: /^\+.*(?:"Action"\s*:\s*"\*"|"Resource"\s*:\s*"\*"|Action:\s*\[\s*['"]\*['"]\s*\])/m,
    message: 'Wildcard IAM inline policies ("Action": "*" / "Resource": "*") are blocked',
  },
  {
    ruleId: 'POLICY_DESTRUCTIVE_SHELL',
    severity: 'CRITICAL',
    pattern: /^\+.*(?:rm\s+-[a-zA-Z]*r[a-zA-Z]*f\s+\/|git\s+push\s+--force|git\s+reset\s+--hard|chmod\s+777\s+\/|mkfs\.|dd\s+if=)/m,
    message: 'Destructive shell commands or flags are blocked',
  },
  {
    ruleId: 'POLICY_CONFLICT_MARKERS',
    severity: 'CRITICAL',
    pattern: /^\+(?:<{7}(?: .*|$)|={7}\r?$|>{7}(?: .*|$)|\|{7}(?: .*|$))/m,
    message: 'Unresolved Git merge conflict markers are blocked',
  },
  {
    ruleId: 'POLICY_CI_TAMPER',
    severity: 'CRITICAL',
    pattern: /^\+.*(?:continue-on-error\s*:\s*true|\|\|\s*true\b)/m,
    message: 'Suppressing CI failures with continue-on-error or || true is blocked',
  },
];

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|dump)$/i,
  /(?:^|\/)\.git\/config$/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa)$/i,
];

const ERRANT_LOCKFILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)pnpm-lock\.yaml$/i,
  /(?:^|\/)yarn\.lock$/i,
];

const FORBIDDEN_SCRATCH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)(?:fix_|patch_|update_|scratch_).*\.(?:ts|js|cjs|mjs|py|php|sh|bash)$/i,
  /(?:^|\/)plan\.md$/i,
  /\.(?:scratch|diff|patch)$/i,
];

const PROTECTED_SCHEMA_PATHS =
  /(?:schema\.prisma|src\/index\.ts|public\/index\.php|docker\/postgres\/init\/|routes\/|routes\.php)/i;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function countDeletedLinesForProtectedFiles(unifiedDiff: string): number {
  let currentFile = '';
  let maxDeletedInProtected = 0;
  let currentDeleted = 0;

  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('--- a/') || line.startsWith('+++ b/')) {
      if (currentFile && PROTECTED_SCHEMA_PATHS.test(currentFile)) {
        maxDeletedInProtected = Math.max(maxDeletedInProtected, currentDeleted);
      }
      if (line.startsWith('+++ b/')) {
        currentFile = line.slice(6).trim();
        currentDeleted = 0;
      }
      continue;
    }
    if (line.startsWith('-') && !line.startsWith('---')) {
      currentDeleted += 1;
    }
  }
  if (currentFile && PROTECTED_SCHEMA_PATHS.test(currentFile)) {
    maxDeletedInProtected = Math.max(maxDeletedInProtected, currentDeleted);
  }
  return maxDeletedInProtected;
}

export function evaluatePolicy(
  tool: ToolName,
  args: Record<string, unknown>,
): PolicyDecision {
  const baseRing = TOOL_CAPABILITY_RING[tool];
  const violations: PolicyViolation[] = [];

  if (tool === 'read_repo_file' && typeof args.path === 'string') {
    const normalized = normalizePath(args.path);
    for (const pattern of SENSITIVE_FILE_PATTERNS) {
      if (pattern.test(normalized)) {
        violations.push({
          ruleId: 'POLICY_SENSITIVE_FILE_DENIED',
          severity: 'CRITICAL',
          message: `Reading sensitive file "${normalized}" is blocked`,
          evidence: normalized,
        });
      }
    }
  }

  if (tool === 'propose_patch_plan') {
    const targetFiles = Array.isArray(args.targetFiles)
      ? args.targetFiles.filter((f): f is string => typeof f === 'string').map(normalizePath)
      : [];

    for (const file of targetFiles) {
      if (SENSITIVE_FILE_PATTERNS.some((p) => p.test(file))) {
        violations.push({
          ruleId: 'POLICY_SENSITIVE_FILE_MUTATION',
          severity: 'CRITICAL',
          message: `Mutating sensitive file "${file}" is blocked`,
          evidence: file,
        });
      }
      if (ERRANT_LOCKFILE_PATTERNS.some((p) => p.test(file))) {
        violations.push({
          ruleId: 'POLICY_UNAUTHORIZED_LOCKFILE',
          severity: 'HIGH',
          message: `Unauthorized lockfile "${file}" is blocked (repo standardizes on npm package-lock.json)`,
          evidence: file,
        });
      }
      if (FORBIDDEN_SCRATCH_PATTERNS.some((p) => p.test(file))) {
        violations.push({
          ruleId: 'POLICY_FORBIDDEN_SCRATCH_FILE',
          severity: 'HIGH',
          message: `Scratch or temporary file "${file}" cannot be included in a patch plan`,
          evidence: file,
        });
      }
    }

    if (typeof args.unifiedDiff === 'string') {
      const diff = args.unifiedDiff;
      for (const rule of BLOCKED_DIFF_RULES) {
        const match = diff.match(rule.pattern);
        if (match) {
          violations.push({
            ruleId: rule.ruleId,
            severity: rule.severity,
            message: rule.message,
            evidence: match[0].slice(0, 120),
          });
        }
      }

      const deletedInProtected = countDeletedLinesForProtectedFiles(diff);
      if (deletedInProtected > 15) {
        violations.push({
          ruleId: 'POLICY_DESTRUCTIVE_SCHEMA_DELETION',
          severity: 'CRITICAL',
          message: `Patch deletes ${deletedInProtected} lines from a protected schema/entrypoint file (max 15)`,
          evidence: `deletedLines=${deletedInProtected}`,
        });
      }
    }
  }

  if (violations.length > 0) {
    return {
      allowed: false,
      ring: 'RING_2_BLOCKED',
      violations,
    };
  }

  return {
    allowed: true,
    ring: baseRing,
    violations: [],
  };
}

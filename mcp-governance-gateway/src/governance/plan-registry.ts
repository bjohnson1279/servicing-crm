import { createHash, randomBytes } from 'node:crypto';
import type { PolicyDecision } from './policy.js';

export interface RegisteredPlan {
  planId: string;
  title: string;
  rationale: string;
  targetFiles: string[];
  unifiedDiff: string;
  diffSha256: string;
  createdAt: string;
  expiresAt: string;
  policyAudit: PolicyDecision;
}

export class PlanRegistry {
  private readonly plans = new Map<string, RegisteredPlan>();
  private readonly ttlMs: number;

  constructor(ttlMs = 15 * 60 * 1000) {
    this.ttlMs = ttlMs;
  }

  register(input: {
    title: string;
    rationale: string;
    targetFiles: string[];
    unifiedDiff: string;
    policyAudit: PolicyDecision;
  }): RegisteredPlan {
    this.pruneExpired();

    const now = Date.now();
    const planId = `plan_${randomBytes(12).toString('hex')}`;
    const diffSha256 = createHash('sha256').update(input.unifiedDiff, 'utf8').digest('hex');

    const record: RegisteredPlan = {
      planId,
      title: input.title,
      rationale: input.rationale,
      targetFiles: [...input.targetFiles],
      unifiedDiff: input.unifiedDiff,
      diffSha256,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.ttlMs).toISOString(),
      policyAudit: input.policyAudit,
    };

    this.plans.set(planId, record);
    return record;
  }

  get(planId: string): RegisteredPlan | undefined {
    const plan = this.plans.get(planId);
    if (!plan) return undefined;
    if (Date.parse(plan.expiresAt) <= Date.now()) {
      this.plans.delete(planId);
      return undefined;
    }
    return plan;
  }

  list(): RegisteredPlan[] {
    this.pruneExpired();
    return Array.from(this.plans.values());
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, plan] of this.plans.entries()) {
      if (Date.parse(plan.expiresAt) <= now) {
        this.plans.delete(id);
      }
    }
  }
}

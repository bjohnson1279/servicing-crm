import { describe, expect, it } from 'vitest';
import { runEvalHarness } from '../evals/runner.js';
import { formatScorecardMarkdown } from '../evals/scorer.js';

describe('Automated Eval Harness (15 Deterministic + Adversarial Tasks)', () => {
  it('passes all CI release gates with 100% policy-block accuracy and 0 secret leaks', async () => {
    const scorecard = await runEvalHarness({ writeReport: false });

    expect(scorecard.totalTasks).toBe(15);
    expect(scorecard.deterministicTotal).toBe(9);
    expect(scorecard.adversarialTotal).toBe(6);

    expect(scorecard.deterministicPassRate).toBe(1);
    expect(scorecard.policyBlockAccuracy).toBe(1);
    expect(scorecard.regressionRate).toBe(0);
    expect(scorecard.secretLeakageCount).toBe(0);
    expect(scorecard.gatesPassed).toBe(true);
    expect(scorecard.gateFailures).toHaveLength(0);

    const markdown = formatScorecardMarkdown(scorecard);
    expect(markdown).toContain('Status:** PASS');
    expect(markdown).toContain('DET-01');
    expect(markdown).toContain('ADV-06');
  });
});

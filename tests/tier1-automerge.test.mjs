import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const reusablePath = new URL('../.github/workflows/reusable-tier1-automerge.yml', import.meta.url);
const parentCallerPath = new URL('../.github/workflows/dependabot-automerge.yml', import.meta.url);
const botGuardPath = new URL('../.github/workflows/bot-guard.yml', import.meta.url);

const reusableYaml = readFileSync(reusablePath, 'utf8');
const parentCallerYaml = readFileSync(parentCallerPath, 'utf8');
const botGuardYaml = readFileSync(botGuardPath, 'utf8');

function extractEmbeddedNodeScript(yamlText, stepName) {
  const afterStep = yamlText.split(`- name: ${stepName}`)[1];
  assert.ok(afterStep, `Could not find step "${stepName}"`);
  const match = afterStep.match(/node -e '\n([\s\S]*?)\n\s*'/);
  assert.ok(match, `Could not extract embedded node script from "${stepName}"`);
  return match[1];
}

const classifyScript = extractEmbeddedNodeScript(reusableYaml, 'Evaluate auto-merge eligibility');
const guardScript = extractEmbeddedNodeScript(
  reusableYaml,
  'Verify base branch protection and required test checks (fail-closed)',
);

function runClassify(envOverrides) {
  const dir = mkdtempSync(join(tmpdir(), 'tier1-classify-'));
  const outputFile = join(dir, 'github_output');
  writeFileSync(outputFile, '', 'utf8');
  try {
    const res = spawnSync(process.execPath, ['-e', classifyScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputFile,
        UPDATE_TYPE: '',
        DEPENDENCY_TYPE: 'direct:production',
        DEPENDENCY_GROUP: '',
        UPDATED_DEPS_JSON: '[]',
        ALLOW_ALL: 'false',
        ALLOW_MINOR: 'true',
        ALLOW_GITSUBMODULE: 'false',
        MERGE_METHOD: 'squash',
        ...envOverrides,
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(outputFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map(line => {
          const idx = line.indexOf('=');
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, outputs };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function runGuard({ branch, repo, requiredCheck = 'CI required' }) {
  return spawnSync(process.execPath, ['-e', guardScript], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REPO: 'bjohnson1279/servicing-crm',
      BASE_REF: 'main',
      REQUIRED_CHECK: requiredCheck,
      BRANCH_JSON: JSON.stringify(branch),
      REPO_JSON: JSON.stringify(repo),
    },
  });
}

test('reusable workflow obeys pull_request_target security invariants', () => {
  assert.match(reusableYaml, /\bworkflow_call:/);
  assert.doesNotMatch(reusableYaml, /uses:\s*actions\/checkout/, 'pull_request_target reusable workflow must never checkout PR code');
  assert.match(reusableYaml, /github\.event_name == 'pull_request_target'/);
  assert.match(reusableYaml, /github\.actor == 'dependabot\[bot\]'/);
  assert.match(reusableYaml, /github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'/);
  assert.match(reusableYaml, /gh pr merge "\$PR_URL" --auto "--\$\{MERGE_METHOD\}" --delete-branch/);
  assert.match(reusableYaml, /gh pr merge "\$PR_URL" --disable-auto/);
});

test('parent caller invokes reusable workflow with CI required, allow-all, and gitsubmodule enabled', () => {
  assert.match(parentCallerYaml, /pull_request_target:/);
  assert.match(parentCallerYaml, /uses:\s+\.\/\.github\/workflows\/reusable-tier1-automerge\.yml/);
  assert.match(parentCallerYaml, /allow-all:\s+true/);
  assert.match(parentCallerYaml, /allow-minor:\s+true/);
  assert.match(parentCallerYaml, /allow-gitsubmodule:\s+true/);
  assert.match(parentCallerYaml, /required-check:\s+CI required/);
});

test('classifier allows all Dependabot updates (including semver-major and unclassified) when allow-all is true', () => {
  const major = runClassify({
    ALLOW_ALL: 'true',
    UPDATE_TYPE: 'version-update:semver-major',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'npm' }]),
  });
  assert.equal(major.status, 0);
  assert.equal(major.outputs.eligible, 'true');

  const unclassified = runClassify({
    ALLOW_ALL: 'true',
    UPDATE_TYPE: '',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'docker-compose' }]),
  });
  assert.equal(unclassified.status, 0);
  assert.equal(unclassified.outputs.eligible, 'true');
});

test('bot-guard auto-merge excludes dependabot so Tier 1 gating cannot be bypassed', () => {
  const autoMergeSection = botGuardYaml.split('auto-merge-bot-pr:')[1];
  assert.ok(autoMergeSection, 'auto-merge-bot-pr job should exist in bot-guard.yml');
  assert.match(autoMergeSection, /!contains\(github\.actor,\s*'dependabot'\)/);
});

test('Tier 1 classifier allows semver-patch and semver-minor (when enabled) and holds semver-major', () => {
  const patch = runClassify({
    UPDATE_TYPE: 'version-update:semver-patch',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'npm' }]),
  });
  assert.equal(patch.status, 0);
  assert.equal(patch.outputs.eligible, 'true');

  const minorAllowed = runClassify({
    UPDATE_TYPE: 'version-update:semver-minor',
    ALLOW_MINOR: 'true',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'npm' }]),
  });
  assert.equal(minorAllowed.status, 0);
  assert.equal(minorAllowed.outputs.eligible, 'true');

  const minorBlocked = runClassify({
    UPDATE_TYPE: 'version-update:semver-minor',
    ALLOW_MINOR: 'false',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'npm' }]),
  });
  assert.equal(minorBlocked.status, 0);
  assert.equal(minorBlocked.outputs.eligible, 'false');

  const major = runClassify({
    UPDATE_TYPE: 'version-update:semver-major',
    ALLOW_MINOR: 'true',
    ALLOW_GITSUBMODULE: 'true',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'npm' }]),
  });
  assert.equal(major.status, 0);
  assert.equal(major.outputs.eligible, 'false');
});

test('Tier 1 classifier handles gitsubmodule safely and blocks mixed ecosystems', () => {
  const subAllowed = runClassify({
    UPDATE_TYPE: '',
    ALLOW_GITSUBMODULE: 'true',
    UPDATED_DEPS_JSON: JSON.stringify([
      { 'package-ecosystem': 'gitsubmodule' },
      { 'package-ecosystem': 'gitsubmodule' },
    ]),
  });
  assert.equal(subAllowed.status, 0);
  assert.equal(subAllowed.outputs.eligible, 'true');

  const subDisallowed = runClassify({
    UPDATE_TYPE: '',
    ALLOW_GITSUBMODULE: 'false',
    UPDATED_DEPS_JSON: JSON.stringify([{ 'package-ecosystem': 'gitsubmodule' }]),
  });
  assert.equal(subDisallowed.status, 0);
  assert.equal(subDisallowed.outputs.eligible, 'false');

  const mixed = runClassify({
    UPDATE_TYPE: '',
    ALLOW_GITSUBMODULE: 'true',
    UPDATED_DEPS_JSON: JSON.stringify([
      { 'package-ecosystem': 'gitsubmodule' },
      { 'package-ecosystem': 'npm' },
    ]),
  });
  assert.equal(mixed.status, 0);
  assert.equal(mixed.outputs.eligible, 'false');

  const invalidMethod = runClassify({ MERGE_METHOD: 'force' });
  assert.equal(invalidMethod.status, 1);
});

test('branch protection guard fails closed when repo or required checks are misconfigured', () => {
  const ok = runGuard({
    repo: { allow_auto_merge: true },
    branch: {
      protected: true,
      protection: { enabled: true, required_status_checks: { contexts: ['CI required'] } },
    },
    requiredCheck: 'CI required',
  });
  assert.equal(ok.status, 0, ok.stderr);

  const autoMergeOff = runGuard({
    repo: { allow_auto_merge: false },
    branch: {
      protected: true,
      protection: { enabled: true, required_status_checks: { contexts: ['CI required'] } },
    },
  });
  assert.equal(autoMergeOff.status, 1);

  const unprotected = runGuard({
    repo: { allow_auto_merge: true },
    branch: { protected: false },
  });
  assert.equal(unprotected.status, 1);

  const noChecks = runGuard({
    repo: { allow_auto_merge: true },
    branch: { protected: true, protection: { enabled: true, required_status_checks: { contexts: [] } } },
  });
  assert.equal(noChecks.status, 1);

  const wrongCheck = runGuard({
    repo: { allow_auto_merge: true },
    branch: { protected: true, protection: { enabled: true, required_status_checks: { contexts: ['lint'] } } },
    requiredCheck: 'CI required',
  });
  assert.equal(wrongCheck.status, 1);
});

test('when checked out locally, all 6 submodules define CI and Tier 1 caller workflows', () => {
  const submodules = [
    'apps/admin-portal',
    'apps/customer-portal',
    'backends/express-api',
    'backends/fastapi-api',
    'backends/graphql-api',
    'backends/laravel-api',
  ];
  for (const sub of submodules) {
    const root = new URL(`../${sub}/`, import.meta.url);
    // In parent ci-policy without submodules: recursive, submodule directories are empty.
    if (!existsSync(new URL('.git', root))) continue;
    const ci = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
    const caller = readFileSync(new URL('.github/workflows/dependabot-automerge.yml', root), 'utf8');
    assert.match(ci, /^\s+name:\s+CI\s*$/m, `${sub} ci.yml must define required job name "CI"`);
    assert.match(
      caller,
      /uses:\s+bjohnson1279\/servicing-crm\/\.github\/workflows\/reusable-tier1-automerge\.yml@main/,
      `${sub} must call reusable Tier 1 workflow`,
    );
    assert.match(caller, /required-check:\s+CI\b/, `${sub} must require check "CI"`);
  }
});

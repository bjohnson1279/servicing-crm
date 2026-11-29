import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createHmac } from 'node:crypto';

const scriptSource = await readFile(new URL('../scripts/docker-runtime-smoke.cjs', import.meta.url), 'utf8');

async function runSmoke({ user, env = {}, fetchImpl }) {
  let disconnected = false;
  const logs = [];
  const errors = [];
  const fakeProcess = {
    env: { JWT_SECRET: 'test-secret-key', ...env },
    exitCode: undefined,
  };

  class FakePrismaClient {
    user = { findFirst: async () => user };
    async $disconnect() {
      disconnected = true;
    }
  }

  let donePromise;
  const wrapped = `(function(require, process, console, fetch, Buffer, AbortSignal) {\n${scriptSource.replace(
    /main\(\)\.catch\(/,
    '__done = main().catch('
  )}\n})`;

  const ctx = vm.createContext({ __done: null });
  const fn = vm.runInContext(wrapped, ctx);
  fn(
    (mod) => {
      if (mod === '@prisma/client') return { PrismaClient: FakePrismaClient };
      if (mod === 'crypto') return { createHmac };
      throw new Error(`Unexpected require: ${mod}`);
    },
    fakeProcess,
    { log: (m) => logs.push(m), error: (m) => errors.push(m) },
    fetchImpl,
    Buffer,
    AbortSignal
  );
  donePromise = ctx.__done;
  await donePromise;
  return { disconnected, logs, errors, exitCode: fakeProcess.exitCode };
}

test('docker-runtime-smoke: happy path across all 4 backends, GraphQL, and 3 portals', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, options });
    const hasAuth = Boolean(options.headers?.Authorization);
    if (url.endsWith('/api/v1/commercial/settings') && !hasAuth) {
      return {
        status: 401,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ error: 'Unauthorized' }),
      };
    }
    if (url.endsWith('/graphql')) {
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ data: { __typename: 'Query' } }),
      };
    }
    return {
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true }),
    };
  };

  const res = await runSmoke({
    user: { id: 'u-1', tenantId: 't-1', role: 'SUPER_ADMIN' },
    fetchImpl,
  });

  assert.equal(res.disconnected, true);
  assert.equal(res.exitCode, undefined);
  assert.equal(res.errors.length, 0);
  // 4 backends * (health + jobs + 6 settings + 1 unauth commercial) + 1 graphql + 3 portals * 2 = 43
  assert.equal(calls.length, 43);
  assert.ok(res.logs.some((l) => l.includes('PASS graphql-api /graphql 200')));
  assert.ok(res.logs.some((l) => l.includes('PASS tech-portal /api/v1/commercial/settings 401')));
});

test('docker-runtime-smoke: fails cleanly when no seeded staff actor exists', async () => {
  const res = await runSmoke({
    user: null,
    fetchImpl: async () => {
      throw new Error('should not fetch');
    },
  });
  assert.equal(res.disconnected, true);
  assert.equal(res.exitCode, 1);
  assert.ok(res.errors.some((e) => e.includes('Seeded staff actor required')));
});

test('docker-runtime-smoke: fails cleanly on unknown CRM_SMOKE_BACKENDS service', async () => {
  const res = await runSmoke({
    user: { id: 'u-1', tenantId: 't-1', role: 'MANAGER' },
    env: { CRM_SMOKE_BACKENDS: 'express-api,unknown-api' },
    fetchImpl: async () => ({ status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}) }),
  });
  assert.equal(res.disconnected, true);
  assert.equal(res.exitCode, 1);
  assert.ok(res.errors.some((e) => e.includes('Unknown CRM_SMOKE_BACKENDS service')));
});

test('docker-runtime-smoke: reports status mismatch, non-JSON content-type, and GraphQL error failures', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) {
      return { status: 503, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}) };
    }
    if (url.endsWith('/api/jobs')) {
      return { status: 200, headers: new Headers({ 'content-type': 'text/html' }), json: async () => ({}) };
    }
    if (url.endsWith('/graphql')) {
      return {
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ errors: [{ message: 'boom' }] }),
      };
    }
    return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({}) };
  };

  const res = await runSmoke({
    user: { id: 'u-1', tenantId: 't-1', role: 'MANAGER' },
    env: { CRM_SMOKE_BACKENDS: 'graphql-api' },
    fetchImpl,
  });

  assert.equal(res.disconnected, true);
  assert.equal(res.exitCode, 1);
  assert.ok(res.errors.some((e) => e.includes('Expected 200, got 503')));
  assert.ok(res.errors.some((e) => e.includes('Expected JSON response')));
  assert.ok(res.errors.some((e) => e.includes('GraphQL response did not execute the query')));
});

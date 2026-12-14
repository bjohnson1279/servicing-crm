import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDrift, normalizePath } from '../scripts/check-openapi-drift.mjs';

const contract = (paths, extra = {}) => ({ openapi: '3.1.0', paths, ...extra });
const ok = { responses: { default: { description: 'Response' } } };
const routes = (...entries) => entries.map(entry => {
  const [method, path] = entry.split(' ');
  return { method, path };
});

test('path parameters compare by position and trailing slashes are ignored', () => {
  assert.equal(normalizePath('/jobs/:id/'), '/jobs/{}');
  assert.equal(normalizePath('/jobs/{job_id}'), '/jobs/{}');
  assert.equal(normalizePath('/files/{path:path}'), '/files/{}');
  assert.equal(normalizePath('/'), '/');
});

test('a backend that matches the contract has no drift', () => {
  const spec = contract({ '/jobs': { get: ok }, '/jobs/{id}': { get: ok, patch: ok } });
  const served = routes('GET /api/v1/jobs/', 'GET /api/v1/jobs/:jobId', 'PATCH /api/v1/jobs/:jobId', 'GET /health', 'GET /api/jobs');
  assert.deepEqual(findDrift(spec, 'express-api', served), []);
});

test('an undocumented /api/v1 route is drift', () => {
  const errors = findDrift(contract({ '/jobs': { get: ok } }), 'fastapi-api', routes('GET /api/v1/jobs', 'DELETE /api/v1/jobs/{id}'));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /fastapi-api serves DELETE \/api\/v1\/jobs\/\{id\}/);
});

test('a contract operation the backend lacks is drift unless x-missing-in names it', () => {
  const spec = contract({ '/jobs': { get: ok, post: { ...ok, 'x-missing-in': ['graphql-api'] } } });
  assert.deepEqual(findDrift(spec, 'graphql-api', routes('GET /api/v1/jobs')), []);
  const errors = findDrift(spec, 'laravel-api', routes('GET /api/v1/jobs'));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /laravel-api does not serve contract operation POST \/jobs/);
});

test('a stale x-missing-in entry fails so known gaps only shrink', () => {
  const spec = contract({ '/jobs': { get: { ...ok, 'x-missing-in': ['express-api'] } } });
  const errors = findDrift(spec, 'express-api', routes('GET /api/v1/jobs'));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /remove express-api from that operation's x-missing-in/);
});

test('x-undocumented-routes allows a known extra route and fails once it is gone', () => {
  const spec = contract({ '/jobs': { get: ok } }, { 'x-undocumented-routes': { 'fastapi-api': ['POST /webhooks/stripe/stripe/webhook'] } });
  assert.deepEqual(findDrift(spec, 'fastapi-api', routes('GET /api/v1/jobs', 'POST /api/v1/webhooks/stripe/stripe/webhook')), []);
  const errors = findDrift(spec, 'fastapi-api', routes('GET /api/v1/jobs'));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /no longer serves/);
});

test('a catch-all route serves contract operations under its prefix for its methods only', () => {
  const spec = contract({
    '/callbacks': { get: ok },
    '/callbacks/{id}/cancel': { post: ok },
    '/callbacks/{id}': { delete: ok },
  });
  const errors = findDrift(spec, 'laravel-api', routes('GET /api/v1/callbacks/*', 'POST /api/v1/callbacks/*'));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /DELETE \/callbacks\/\{id\}/);
});

test('contract mistakes are reported', () => {
  const spec = contract({
    '/jobs/{id}': { get: ok },
    '/jobs/{jobId}': { get: ok },
    '/a': { get: { ...ok, 'x-missing-in': ['express-api', 'graphql-api', 'fastapi-api', 'laravel-api'] } },
    '/b': { get: { ...ok, 'x-missing-in': ['rails-api'] } },
  });
  const errors = findDrift(spec, 'express-api', routes('GET /api/v1/jobs/1', 'GET /api/v1/b'));
  assert.ok(errors.some(error => /duplicates/.test(error)));
  assert.ok(errors.some(error => /names every backend/.test(error)));
  assert.ok(errors.some(error => /unknown backend "rails-api"/.test(error)));
});

test('an unknown backend name is rejected', () => {
  assert.match(findDrift(contract({}), 'rails-api', [])[0], /Unknown backend/);
});

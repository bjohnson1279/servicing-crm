#!/usr/bin/env node
/**
 * OpenAPI drift check (plan.md #23).
 *
 * shared/contracts/openapi.yaml is the one REST contract for all four backends. Each backend prints the
 * routes it really serves (its dump-routes script), and this check compares them with the contract:
 *
 *   - a backend serves an /api/v1 route the contract does not document          -> error
 *   - a backend lacks a contract operation, and the operation's x-missing-in
 *     does not name that backend                                                -> error
 *   - x-missing-in names a backend that does serve the operation (stale entry)  -> error
 *   - x-undocumented-routes lists a route the backend no longer serves          -> error
 *
 * x-missing-in on an operation and x-undocumented-routes at the root record parity gaps that are known
 * today. They may only shrink: a new gap fails CI until it is fixed or recorded on purpose.
 *
 * A route whose path ends in "/*" is a catch-all (Laravel hands every sub-path of some modules to one
 * controller). It counts as serving each contract operation under its prefix with the same method, and is
 * never itself undocumented; those sub-paths are checked by the module's own tests, not by this script.
 *
 * Only routes under /api/v1 are compared. Legacy /api/* aliases, /api/webhooks/*, /api/events, /health
 * and /graphql are outside the contract. Path parameters are compared by position, so /jobs/:id and
 * /jobs/{job_id} are the same route, and a trailing slash is ignored.
 *
 * Usage:
 *   node scripts/check-openapi-drift.mjs express-api=express-routes.json [fastapi-api=fastapi-routes.json ...]
 *   node scripts/check-openapi-drift.mjs --contract path/to/openapi.yaml laravel-api=routes.json
 *
 * Each routes file is a JSON array of { "method": "GET", "path": "/api/v1/jobs/:id" }.
 * Parsing the YAML contract needs the "yaml" package (CI installs it into .openapi-runtime).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const BACKENDS = ['express-api', 'graphql-api', 'fastapi-api', 'laravel-api'];
export const API_PREFIX = '/api/v1';
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];

/** "/jobs/:id/" and "/jobs/{job_id}" both become "/jobs/{}". */
export function normalizePath(path) {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return trimmed
    .replace(/\{[^}]*\}/g, '{}')
    .replace(/:[A-Za-z_]\w*\??/g, '{}');
}

export function routeKey(method, path) {
  return `${method.toUpperCase()} ${normalizePath(path)}`;
}

/** Contract operations keyed by normalized "METHOD /path", plus problems in the contract itself. */
export function readContract(contract) {
  const operations = new Map();
  const problems = [];
  for (const [path, item] of Object.entries(contract.paths ?? {})) {
    for (const method of METHODS) {
      const operation = item?.[method];
      if (!operation) continue;
      const key = routeKey(method, path);
      const label = `${method.toUpperCase()} ${path}`;
      if (operations.has(key)) {
        problems.push(`${label} duplicates ${operations.get(key).label} (same route once path parameters are ignored)`);
        continue;
      }
      const missingIn = operation['x-missing-in'] ?? [];
      if (!Array.isArray(missingIn)) problems.push(`${label}: x-missing-in must be a list of backend names`);
      for (const name of [missingIn].flat()) {
        if (!BACKENDS.includes(name)) problems.push(`${label}: x-missing-in names unknown backend "${name}"`);
      }
      if (BACKENDS.every(name => missingIn.includes(name))) {
        problems.push(`${label}: x-missing-in names every backend, so no backend serves it; remove the operation`);
      }
      operations.set(key, { label, missingIn: [missingIn].flat() });
    }
  }
  const undocumented = contract['x-undocumented-routes'] ?? {};
  for (const name of Object.keys(undocumented)) {
    if (!BACKENDS.includes(name)) problems.push(`x-undocumented-routes names unknown backend "${name}"`);
  }
  return { operations, undocumented, problems };
}

/**
 * Compares one backend's routes with the contract. Returns human-readable errors; empty means no drift.
 * `routes` is the backend's dump: [{ method, path }], with full paths such as /api/v1/jobs.
 */
export function findDrift(contract, backend, routes) {
  if (!BACKENDS.includes(backend)) return [`Unknown backend "${backend}". Expected one of ${BACKENDS.join(', ')}.`];
  const { operations, undocumented, problems } = readContract(contract);
  const errors = problems.map(problem => `contract: ${problem}`);

  const served = new Map();
  const catchAlls = [];
  for (const { method, path } of routes) {
    if (!['GET', 'PUT', 'POST', 'DELETE', 'PATCH'].includes(method.toUpperCase())) continue;
    if (path !== API_PREFIX && !path.startsWith(`${API_PREFIX}/`)) continue;
    const relative = path.slice(API_PREFIX.length) || '/';
    if (relative.endsWith('/*')) {
      catchAlls.push({ method: method.toUpperCase(), prefix: normalizePath(relative.slice(0, -2) || '/') });
      continue;
    }
    const key = routeKey(method, relative);
    if (!served.has(key)) served.set(key, `${method.toUpperCase()} ${path}`);
  }
  const caughtBy = key => {
    const [method, path] = key.split(' ');
    return catchAlls.some(c => c.method === method && (path === c.prefix || path.startsWith(`${c.prefix}/`)));
  };

  const allowedExtras = new Map();
  for (const entry of undocumented[backend] ?? []) {
    const [method, path] = String(entry).trim().split(/\s+/);
    allowedExtras.set(routeKey(method ?? '', path ?? ''), entry);
  }

  for (const [key, label] of served) {
    if (operations.has(key)) continue;
    if (allowedExtras.has(key)) continue;
    errors.push(`${backend} serves ${label}, which shared/contracts/openapi.yaml does not document. ` +
      'Add it to the contract (with x-missing-in for the backends that lack it) or remove the route.');
  }

  for (const [key, operation] of operations) {
    const listedMissing = operation.missingIn.includes(backend);
    const serves = served.has(key) || caughtBy(key);
    if (!serves && !listedMissing) {
      errors.push(`${backend} does not serve contract operation ${operation.label} (under ${API_PREFIX}). ` +
        `Implement it, or add ${backend} to that operation's x-missing-in.`);
    }
    if (serves && listedMissing) {
      errors.push(`${backend} now serves ${operation.label}; remove ${backend} from that operation's x-missing-in.`);
    }
  }

  for (const [key, entry] of allowedExtras) {
    if (operations.has(key)) {
      errors.push(`x-undocumented-routes.${backend} lists "${entry}", which the contract now documents; remove it from the list.`);
    } else if (!served.has(key) && !caughtBy(key)) {
      errors.push(`x-undocumented-routes.${backend} lists "${entry}", which ${backend} no longer serves; remove it from the list.`);
    }
  }
  return errors;
}

function loadYaml(file) {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const requireFrom = createRequire(pathToFileURL(`${root}.openapi-runtime/`).href);
  let YAML;
  try {
    YAML = requireFrom('yaml');
  } catch {
    try {
      YAML = createRequire(import.meta.url)('yaml');
    } catch {
      throw new Error('The "yaml" package is missing. Run: npm install --prefix .openapi-runtime --no-save yaml@2');
    }
  }
  return YAML.parse(readFileSync(file, 'utf8'));
}

function main(argv) {
  let contractFile = fileURLToPath(new URL('../shared/contracts/openapi.yaml', import.meta.url));
  const targets = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--contract') contractFile = argv[++i];
    else if (argv[i].includes('=')) {
      const [backend, file] = argv[i].split(/=(.*)/s);
      targets.push({ backend, file });
    } else throw new Error(`Unexpected argument "${argv[i]}". Pass backend=routes.json.`);
  }
  if (!targets.length) throw new Error('Pass at least one backend=routes.json, for example express-api=routes.json.');

  const contract = loadYaml(contractFile);
  let failed = false;
  for (const { backend, file } of targets) {
    const routes = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(routes) || routes.length === 0) {
      console.error(`::error::${backend}: ${file} holds no routes; the route dump failed.`);
      failed = true;
      continue;
    }
    const errors = findDrift(contract, backend, routes);
    if (errors.length) {
      failed = true;
      for (const error of errors) console.error(`::error::OpenAPI drift: ${error}`);
    } else {
      const inScope = routes.filter(r => r.path === API_PREFIX || r.path.startsWith(`${API_PREFIX}/`)).length;
      console.log(`${backend}: ${inScope} ${API_PREFIX} routes match shared/contracts/openapi.yaml.`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}

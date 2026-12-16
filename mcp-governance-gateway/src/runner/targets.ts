import type { ConformanceTarget } from '../schemas/tools.js';

export type NetworkMode = 'none' | 'internal';

export interface TargetSpec {
  id: ConformanceTarget;
  description: string;
  image: string;
  /** Exact command executed inside the sandbox container (no user interpolation). */
  command: string;
  defaultTimeoutSeconds: number;
  memoryLimit: string;
  cpuLimit: string;
  pidsLimit: number;
  networkMode: NetworkMode;
  requiresPostgresSidecar: boolean;
}

const DEFAULT_SANDBOX_IMAGE =
  process.env.SANDBOX_IMAGE ?? 'servicing-crm-sandbox:latest';

export const CONFORMANCE_TARGET_SPECS: Record<ConformanceTarget, TargetSpec> = {
  'conformance-self-tests': {
    id: 'conformance-self-tests',
    description: 'Root conformance runner and adapter unit self-tests (offline)',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'pytest -q tests/test_root_scripts.py tests/conformance/ -k "not live"',
    defaultTimeoutSeconds: 120,
    memoryLimit: '1g',
    cpuLimit: '1.5',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'database-contracts': {
    id: 'database-contracts',
    description: 'Replay canonical SQL migrations against PGlite',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'node scripts/verify-migrations.mjs',
    defaultTimeoutSeconds: 120,
    memoryLimit: '1g',
    cpuLimit: '1.5',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'lint-schemas': {
    id: 'lint-schemas',
    description: 'CI gate policy checks, merge-conflict scan, and schema lint',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'node --test tests/ci-gate.test.mjs tests/docker-runtime-smoke.test.mjs',
    defaultTimeoutSeconds: 90,
    memoryLimit: '1g',
    cpuLimit: '1.0',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'unit-tests-js': {
    id: 'unit-tests-js',
    description: 'Express API and Tech Portal Node/TypeScript unit tests',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'npm --prefix apps/tech-portal test && npm --prefix backends/express-api test',
    defaultTimeoutSeconds: 180,
    memoryLimit: '2g',
    cpuLimit: '2.0',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'unit-tests-gql': {
    id: 'unit-tests-gql',
    description: 'GraphQL Apollo 4 API unit tests',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'npm --prefix backends/graphql-api test',
    defaultTimeoutSeconds: 180,
    memoryLimit: '2g',
    cpuLimit: '2.0',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'unit-tests-php': {
    id: 'unit-tests-php',
    description: 'Laravel PHP 8.2 API PHPUnit suite',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'backends/laravel-api/vendor/bin/phpunit -c backends/laravel-api/phpunit.xml',
    defaultTimeoutSeconds: 180,
    memoryLimit: '2g',
    cpuLimit: '1.5',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'unit-tests-python': {
    id: 'unit-tests-python',
    description: 'FastAPI Python async unit tests',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'pytest -q backends/fastapi-api/tests',
    defaultTimeoutSeconds: 180,
    memoryLimit: '2g',
    cpuLimit: '1.5',
    pidsLimit: 256,
    networkMode: 'none',
    requiresPostgresSidecar: false,
  },
  'canonical-cross-backend': {
    id: 'canonical-cross-backend',
    description: 'Full 4-backend canonical conformance + PostgreSQL 16 E2E suite',
    image: DEFAULT_SANDBOX_IMAGE,
    command: 'python3 tests/run_conformance.py --backend all --e2e',
    defaultTimeoutSeconds: 420,
    memoryLimit: '2g',
    cpuLimit: '2.0',
    pidsLimit: 512,
    networkMode: 'internal',
    requiresPostgresSidecar: true,
  },
};

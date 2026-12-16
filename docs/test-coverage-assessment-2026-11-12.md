# Test coverage assessment — November 12, 2026

## Assessment

Coverage has useful depth in selected domain rules, session security, and newer CRM workflows, but is incomplete across the product. It is not sufficient to treat a green build as evidence that the four backends and three portals work together correctly. The largest gaps are CI enforcement, executable database integration, customer-facing workflows, and full business lifecycle tests.

This assessment combines source/configuration review with fresh local runs. It evaluates the current working trees, including existing uncommitted changes. No application code or test expectations were changed. Historical results in `backend-feature-coverage-audit.md` are context, not substitutes for these runs.

## Fresh results

| Area | Result | Interpretation |
| --- | --- | --- |
| Express/Fastify | 111 passed, 3 failed; 16 suites | Two legacy job tests receive 503; one survey test expects the old unrestricted user include |
| GraphQL | 101 passed; 11 suites | Good focused regressions; large areas remain unexecuted |
| FastAPI | 74 passed, 1 failed; 11 test files | Legacy job test accepts 200/500 but receives 503 |
| Root Python adapter/auth tests | 64 passed | Useful identity, error mapping, commit/rollback checks against fake database adapters |
| Laravel standalone domain runners | 107 checks passed across billing, CRM and sales | These are custom checks, not 107 PHPUnit test cases |
| Laravel native PHPUnit | Not run | Local `vendor/bin/phpunit` is absent |
| Admin portal | 55 passed, 3 failed; 12 suites | Two inventory failures and one campaign form failure |
| Technician portal | 181 passed; 28 suites | Strongest frontend breadth by test inventory; no measured line/branch percentage |
| Customer portal | No test files or test script found | Customer UI behavior has no dedicated automated regression suite |
| Cross-backend conformance | 80 skipped, 0 executed | All four configured backend targets were reported offline |
| Eight canonical SQL integration scripts | Migration replay fails before domain assertions | Migration 038 references a column absent from the replayed schema |

Restricted local connections initially produced backend errors and stalled Python runs. Successful reruns with local connections enabled supersede those initial results. The technician suite completed in approximately 204 seconds. The local Node version is a v27 alpha, while CI selects Node 22; results should also be reproduced on the CI runtime. No dependency versions were changed.

## Measured TypeScript backend coverage

Measurements explicitly included `src/**/*.ts` and expanded Jest's search roots beyond `tests`. This matters: both checked-in Jest configurations restrict roots to the tests directory and lack `collectCoverageFrom`, so their default coverage can omit untouched source files.

| Backend | Lines | Branches | Functions | Statements |
| --- | ---: | ---: | ---: | ---: |
| Express/Fastify | 38.39% (1,069/2,784) | 29.85% | 36.43% | 37.32% |
| GraphQL | 29.41% (746/2,536) | 25.12% | 25.22% | 27.22% |

GraphQL appeared to have 76.35% line coverage in the initial restricted-root run; expanding the source denominator reduced it to 29.41%. That illustrates a measurement problem, rather than a sudden loss of tests. Express's old `coverage/coverage-final.json` covers only ten files and should not be presented as current whole-application coverage.

These percentages measure TypeScript execution by the native Jest suites. They do not measure shared SQL functions, actual database correctness, Python/PHP, or browser workflows. Express also has three failing tests, so its percentage is a baseline rather than a passing coverage gate. No defensible repository-wide percentage can be calculated from the available evidence.

## What is well covered

- Billing, CRM and sales domain suites check meaningful rules: partial payments and overpayment rejection, invalid values, agreement state changes, events, and calculations. These domain directories have substantially better execution coverage than most transport/controller directories.
- Session tests exercise malformed/expired tokens, changed or deleted identities, role policies, customer tenant filters and tenant-partitioned events. This establishes useful regression protection for those specific paths.
- Newer catalog, device, inspection, recurring, commercial and profitability suites include denied permissions, foreign resources, optimistic versions, immutable history, request keys and validation. The SQL test design is substantively stronger than a simple endpoint-status smoke test, although the current migration failure prevents executing it.
- Newer UI tests cover actionable empty states, disabled features, permission denials, interrupted writes and reuse of original request keys. Technician tests also cover value objects, field components and offline queue behavior.
- Schema compatibility tests protect mappings and selected storage contracts. They complement behavioral tests but do not prove workflows or deployment correctness.

## Material gaps and evidence

### 1. CI does not enforce the full test estate

`.github/workflows/ci.yml` runs Express tests and portal tests/builds. It has no GraphQL, FastAPI, Laravel, canonical SQL, conformance or Playwright job. Customer portal uses `npm test --if-present`, so its absent test script is silently accepted. No line/branch coverage thresholds or coverage artifact uploads are configured.

Root `tests/**` changes are absent from the path filters. Checkout does not request recursive submodules, and availability checks can skip missing backend/portal directories. Consequently, a passing workflow is weaker evidence than its name suggests. Repository branch-protection settings were not inspected; no claim is made that existing jobs are required for merge.

### 2. Database integration currently cannot reach its assertions

`shared/database/038_missing_fk_indexes_pt5.sql:10` creates an index on `warranty_policy_versions(warranty_policy_id)`. Migration 022 defines that table without this column; line 11 also targets `source_job_id`, which is absent there. The canonical scripts replay the migration directory into a disposable PGlite instance, so this error blocks their behavioral checks. This is a real reproducibility failure, not a local connection restriction.

The failure must be fixed before older passing SQL assertion counts can describe current protection. Then add a required migration replay gate against disposable real PostgreSQL, including the application's actual database roles. PGlite checks cannot establish production RLS, connection behavior or concurrent transaction correctness by themselves.

### 3. Conformance can succeed without validating interoperability

`tests/conftest.py:99` skips offline backends. The fresh run exited successfully with all 80 cases skipped. Its HTTP client sends a tenant header without signed Authorization, so the fixture also needs updating for authenticated APIs.

Most tests validate one backend's response shape rather than compare equivalent results across implementations. Invoice, quote and contract schema checks are conditional on a nonempty list. `test_analytics_conformance.py:39` explicitly permits HTTP 500 for a property prediction. Empty fixtures and server errors can therefore conceal regressions.

### 4. End-to-end business coverage is mostly absent

`tests/e2e/test_lifecycle_sales_to_settlement.py` creates a pin and inventory item, requests scheduling, and reads reports/heatmap data. It does not sign an agreement, execute a treatment, create and pay an invoice, process a payment webhook, or verify final settlement. Its final `len(heatmap_data) >= 0` assertion is always true for a list.

The three admin Playwright cases mock their APIs, are excluded from Vitest, and are not invoked by CI. The test titled "clock in and out" only clocks in. They are limited browser component flows, not proof of a persisted business lifecycle. They were reviewed but not executed in this audit.

### 5. Frontend protection is uneven

The customer portal has no tests for booking, signing, payment methods, account management, surveys, chat or callbacks. Admin has no colocated unit/component tests in finance, sales, HR, customer management, communications, analytics, dashboard or dispatch; three mocked browser cases touch parts of analytics/dispatch only.

Admin inventory tests mock `fetch` despite the component using the authenticated Axios client; one submission test ends in an assertion-free `waitFor`. The campaign test looks for a "Name" label while the UI shows "Campaign Name" and does not associate its labels with inputs. These need reviewing as test and accessibility defects, rather than simply suppressing the failures.

### 6. Mocks leave important boundaries unproven

Native Node tests commonly mock Prisma; FastAPI's autouse fixture replaces database sessions, and legacy handler tests replace authentication. Laravel booking tests disable middleware and mock database operations. This is appropriate for isolated tests, but leaves real SQL functions, persisted authorization, migrations, transactions and middleware wiring to integration suites that are currently missing or blocked.

No dedicated executable tests were found for payment-provider webhook signature/replay handling, ERP reconciliation, SMS/email delivery failures, or genuine concurrent writes. Existing sequential request-key/version checks should not be mistaken for concurrency coverage. Offline queue unit tests likewise do not prove browser/service-worker restart and recovery behavior.

## Recommended order

1. **Restore a trustworthy baseline:** repair migration 038 and replay the full schema; resolve the three Express, one FastAPI and three admin failures; make Laravel tests reproducible. Review job fixtures and signing-key setup rather than weakening expected security behavior.
2. **Require existing protection in CI:** check out all required source, run every native suite and the eight canonical SQL scripts, include root test changes in triggers, and fail on missing required sources/services or zero executed conformance cases.
3. **Measure honestly:** include untested source, publish line and branch reports, establish per-component baselines and prevent regression. Extend measurement to Python/PHP/frontends and separately track SQL command scenarios. Raising a global percentage alone is insufficient.
4. **Add authenticated PostgreSQL integration scenarios:** two tenants, representative roles, persisted writes/readback, foreign IDs, validation, rollback, duplicate requests, stale versions and concurrent submissions. Compare equivalent behavior across all four implementations.
5. **Cover customer and financial journeys:** booking to scheduled job; agreement signing and consent; technician completion/chemical records; invoice to verified payment webhook and settlement; callback recovery. Add browser coverage for all three portals using the real application API and disposable fixtures.
6. **Broaden resilience and access checks:** external-service timeouts/retries, webhook replay, scheduling/timezone boundaries, accessible form interactions, and offline reload/reconnect behavior.

Success means required suites execute and pass, migration replay succeeds, coverage cannot silently omit untouched code, and the highest-risk user journeys are verified through persisted outcomes. Current tests provide a useful foundation, but do not yet meet that standard.

## Reproduction and artifacts

For each TypeScript backend:

```text
node node_modules/jest/bin/jest.js --runInBand --forceExit --coverage --roots . --collectCoverageFrom=src/**/*.ts --coverageDirectory=coverage-audit --coverageReporters=json-summary --coverageReporters=text-summary
```

Coverage JSON is in each backend's `coverage-audit/coverage-summary.json`; native backend logs are in `coverage-audit-run.log`. Python adapter and conformance logs are under `tests/reports/coverage-audit-*.log`. Portal commands were their existing `npm test`; FastAPI used `python -m pytest -q`. Canonical SQL scripts were invoked individually through Node; Laravel custom checks used each domain's `run_tests.php`.

Jest's existing test scripts force process exit, and the audit retained that behavior on reruns. Passing results therefore do not establish clean shutdown or absence of leaked handles. Live conformance services, Playwright, Laravel PHPUnit, load tests and production integrations remain unverified in this assessment.

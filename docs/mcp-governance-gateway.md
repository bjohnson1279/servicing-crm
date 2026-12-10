# MCP Governance Gateway & Automated Eval Harness

The **MCP Governance Gateway** (`mcp-governance-gateway/`) exposes governed, capability-ring-enforced developer tools for `bjohnson1279/servicing-crm` over both **stdio** and **Streamable HTTP/SSE** (`@modelcontextprotocol/sdk`).

## Capability Rings

| Ring | Tools | Controls |
| :--- | :--- | :--- |
| `RING_0_READ_ONLY` | `inspect_ci_failures`, `read_repo_file`, `generate_pr_summary` | Repo allowlist, `fs.realpath` jail, `.env`/key denylist, 500-line cap, secret redactor |
| `RING_1_SANDBOX_MUTATION` | `propose_patch_plan`, `run_conformance_suite` | Dry-run diff audit, SHA-256 `planId` TTL registry, detached `git worktree`, hardened non-root Docker (`--cap-drop=ALL`, `--read-only`, `--network=none` / `--internal`) |
| `RING_2_BLOCKED` | Policy violations | Blocks `@ts-ignore`, `eslint-disable`, skipped tests, wildcard IAM, destructive shell flags, conflict markers, CI tampering, unauthorized `pnpm-lock.yaml`/`yarn.lock`, >15-line protected schema deletions |

## Connecting Claude Code / IDE MCP Clients

### Option A: Stdio Transport (Recommended for Local IDE / CLI)

```json
{
  "mcpServers": {
    "servicing-crm-governance": {
      "command": "node",
      "args": ["mcp-governance-gateway/dist/transports/stdio.js"],
      "env": {
        "SERVICING_CRM_REPO_ROOT": "/absolute/path/to/servicing-crm",
        "GITHUB_READONLY_TOKEN": "<fine-grained-read-only-pat>",
        "ALLOWED_REPOS": "bjohnson1279/servicing-crm"
      }
    }
  }
}
```

### Option B: Streamable HTTP/SSE Transport

```bash
cd mcp-governance-gateway
npm run build
PORT=3190 HOST=127.0.0.1 npm start
# MCP Streamable HTTP endpoint: http://127.0.0.1:3190/mcp
# Health check:                 http://127.0.0.1:3190/health
```

## Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `SERVICING_CRM_REPO_ROOT` | No | Absolute path to `servicing-crm` checkout (defaults to parent of `mcp-governance-gateway/`) |
| `GITHUB_READONLY_TOKEN` | For live CI | Read-only GitHub PAT (`actions:read`, `checks:read`, `pull_requests:read`) |
| `ALLOWED_REPOS` | No | Comma-separated allowlist (defaults to `bjohnson1279/servicing-crm` + backend submodules) |
| `SANDBOX_IMAGE` | No | Docker sandbox image tag (defaults to `servicing-crm-sandbox:latest`) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | No | OTLP HTTP collector URL (e.g. `http://127.0.0.1:4318/v1/traces`) |

## Common Commands

```bash
cd mcp-governance-gateway
npm run typecheck    # Strict TypeScript check
npm run build        # Emit dist/
npm test             # Run all Vitest suites
npm run eval:replay  # Run 15-task deterministic + adversarial eval benchmark
```

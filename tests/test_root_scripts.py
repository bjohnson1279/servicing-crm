"""Unit tests for root automation scripts (sync_submodules.py & docker_orchestrate.py)."""
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
import pytest

from scripts import sync_submodules, docker_orchestrate


def test_sync_submodules_success_and_failure():
    with patch("subprocess.run", return_value=SimpleNamespace(returncode=0)) as mock_run:
        sync_submodules.main()
        mock_run.assert_called_once_with(
            ["git", "submodule", "update", "--init", "--recursive"], check=False
        )

    with patch("subprocess.run", return_value=SimpleNamespace(returncode=2)):
        with pytest.raises(SystemExit) as exc:
            sync_submodules.main()
        assert exc.value.code == 2


def test_docker_orchestrate_compose_cmd_and_helpers():
    assert docker_orchestrate.get_compose_cmd() == ["docker", "compose"]
    assert docker_orchestrate.get_compose_cmd(prod=True, profile="all") == [
        "docker",
        "compose",
        "-f",
        "docker-compose.yml",
        "-f",
        "docker-compose.prod.yml",
        "--profile",
        "all",
    ]

    with patch("subprocess.run", return_value=SimpleNamespace(returncode=0)):
        assert docker_orchestrate.run_config(prod=False) == 0
        assert docker_orchestrate.run_status() == 0
        assert docker_orchestrate.run_up(profile="express", prod=True, detach=True) == 0
        assert docker_orchestrate.run_down(volumes=True) == 0
        assert docker_orchestrate.run_stats() == 0

    with patch("subprocess.run", return_value=SimpleNamespace(returncode=1)):
        assert docker_orchestrate.run_config(prod=True) == 1
        assert docker_orchestrate.run_up(profile="all", prod=False, detach=False) == 1


def test_docker_orchestrate_tcp_health_and_cli_dispatch():
    with patch("socket.create_connection") as mock_conn:
        mock_conn.return_value.__enter__.return_value = MagicMock()
        assert docker_orchestrate.is_tcp_open("127.0.0.1", 3182) is True

    with patch("socket.create_connection", side_effect=OSError("refused")):
        assert docker_orchestrate.is_tcp_open("127.0.0.1", 3182) is False

    # Exercise all probe branches in run_test_health()
    def fake_tcp(_host, port):
        return port != 3181  # laravel closed, others open

    def fake_get(url):
        if ":3182" in url:
            r = MagicMock(status_code=200)
            r.json.return_value = {"service": "express-api"}
            return r
        if ":3183" in url:
            r = MagicMock(status_code=200)
            r.json.return_value = {"service": "other"}
            return r
        if ":3184" in url:
            r = MagicMock(status_code=200)
            r.json.side_effect = ValueError("not json")
            return r
        if ":3100" in url:
            return MagicMock(status_code=200)
        if ":3101" in url:
            return MagicMock(status_code=503, text="Service Unavailable")
        raise RuntimeError("timeout")

    fake_client = MagicMock()
    fake_client.__enter__.return_value.get.side_effect = fake_get

    with patch.object(docker_orchestrate, "is_tcp_open", side_effect=fake_tcp), \
         patch("httpx.Client", return_value=fake_client):
        docker_orchestrate.run_test_health()

    # CLI subcommands
    for argv in [
        ["docker_orchestrate.py", "status"],
        ["docker_orchestrate.py", "config", "--prod"],
        ["docker_orchestrate.py", "up", "--profile", "all"],
        ["docker_orchestrate.py", "down", "-v"],
        ["docker_orchestrate.py", "stats"],
    ]:
        with patch("sys.argv", argv), patch("subprocess.run", return_value=SimpleNamespace(returncode=0)):
            with pytest.raises(SystemExit) as exc:
                docker_orchestrate.main()
            assert exc.value.code == 0

    with patch("sys.argv", ["docker_orchestrate.py", "test-health"]), \
         patch.object(docker_orchestrate, "run_test_health") as mock_th:
        docker_orchestrate.main()
        mock_th.assert_called_once()

    with patch("sys.argv", ["docker_orchestrate.py"]):
        docker_orchestrate.main()


def test_prepare_model_scripts_fresh_and_idempotent(tmp_path):
    """Execute all four prepare_*_models.py scripts against an isolated temp repo tree."""
    import runpy
    from pathlib import Path

    repo_root = Path(__file__).resolve().parents[1]
    scripts_dir = tmp_path / "scripts"
    scripts_dir.mkdir(parents=True)

    # Seed minimal contracts & shared UI sources
    contracts = tmp_path / "shared" / "contracts"
    contracts.mkdir(parents=True)
    (contracts / "callbacks.prisma").write_text(
        "// Scalar mappings;\nmodel WarrantyPolicyVersion { id String @id }\n", encoding="utf-8"
    )
    (contracts / "callbacks.graphql").write_text(
        "scalar CallbackJSON\ntype CallbackCase { id: ID! }\n", encoding="utf-8"
    )
    (contracts / "catalog.prisma").write_text("model CatalogProduct { id String @id }\n", encoding="utf-8")
    (contracts / "devices.prisma").write_text("model PropertyDevice { id String @id }\n", encoding="utf-8")
    (contracts / "inspections.prisma").write_text(
        "// Scalar inspection mappings.\nmodel Inspection { id String @id }\n", encoding="utf-8"
    )

    shared_ui = tmp_path / "shared" / "ui"
    shared_ui.mkdir(parents=True)
    for fname in (
        "CallbackWorkspace.tsx", "callbackApi.ts",
        "CatalogWorkspace.tsx", "catalogApi.ts",
        "DeviceWorkspace.tsx", "deviceApi.ts",
        "InspectionWorkspace.tsx", "inspectionApi.ts",
    ):
        (shared_ui / fname).write_text(f"// {fname}\n", encoding="utf-8")

    base_schema = "model Tenant {\n  id String @id\n}\nmodel ServiceContract {\n  id String @id\n}\nmodel Job {\n  id String @id\n}\n"
    for backend in ("express-api", "graphql-api"):
        p = tmp_path / "backends" / backend / "prisma"
        p.mkdir(parents=True)
        (p / "schema.prisma").write_text(base_schema, encoding="utf-8")
        crm = tmp_path / "backends" / backend / "src" / "domains" / "crm"
        crm.mkdir(parents=True)
        (crm / "callbackRoutes.ts").write_text(
            "const actions = { 'visit-cost': 'visit_cost', decision: 'decision' };\n", encoding="utf-8"
        )

    gql_src = tmp_path / "backends" / "graphql-api" / "src"
    gql_src.mkdir(parents=True, exist_ok=True)
    (gql_src / "typeDefs.ts").write_text("export const typeDefs = `\ntype Query { ok: Boolean }\n`;\n", encoding="utf-8")
    (tmp_path / "backends" / "laravel-api" / "app" / "Models").mkdir(parents=True)

    for script_name in (
        "prepare_callback_models.py",
        "prepare_catalog_models.py",
        "prepare_device_models.py",
        "prepare_inspection_models.py",
    ):
        copied = scripts_dir / script_name
        copied.write_text((repo_root / "scripts" / script_name).read_text(encoding="utf-8"), encoding="utf-8")
        # Run twice: first exercises insertion branches, second exercises idempotent/update branches
        runpy.run_path(str(copied))
        runpy.run_path(str(copied))

    schema = (tmp_path / "backends" / "express-api" / "prisma" / "schema.prisma").read_text(encoding="utf-8")
    assert "callbacksEnabled" in schema
    assert "callbackTimezone" in schema
    assert "catalogEnabled" in schema
    assert "devicesEnabled" in schema
    assert "inspectionsEnabled" in schema
    assert "model WarrantyPolicyVersion" in schema
    assert "model CatalogProduct" in schema
    assert "model PropertyDevice" in schema
    assert "model Inspection" in schema
    assert (tmp_path / "backends" / "laravel-api" / "app" / "Models" / "CallbackAttachment.php").exists()
    assert (tmp_path / "apps" / "admin-portal" / "src" / "features" / "callbacks" / "CallbackWorkspace.tsx").exists()
    assert (tmp_path / "apps" / "tech-portal" / "src" / "components" / "inspections" / "InspectionWorkspace.tsx").exists()


def test_run_conformance_runner_all_branches(tmp_path):
    """Cover 100% of tests/run_conformance.py helpers, report generator, and CLI dispatch."""
    import json
    from tests import run_conformance as rc

    # is_tcp_open: open, closed, localhost->127.0.0.1, https default port 443
    with patch("socket.create_connection") as mock_conn:
        mock_conn.return_value.__enter__.return_value = MagicMock()
        assert rc.is_tcp_open("http://localhost:3182") is True
        mock_conn.assert_called_with(("127.0.0.1", 3182), timeout=0.1)
        assert rc.is_tcp_open("https://example.test") is True
        mock_conn.assert_called_with(("example.test", 443), timeout=0.1)

    with patch("socket.create_connection", side_effect=OSError("refused")):
        assert rc.is_tcp_open("http://localhost:3182") is False

    # check_backend_health: matching service, non-matching/error, closed ports
    fake_client = MagicMock()
    resp_ok = MagicMock(status_code=200)
    resp_ok.json.return_value = {"service": "express-api"}
    resp_wrong = MagicMock(status_code=200)
    resp_wrong.json.return_value = {"service": "other-api"}
    fake_client.__enter__.return_value.get.side_effect = [resp_wrong, resp_ok]

    with patch.object(rc, "is_tcp_open", return_value=True), patch("httpx.Client", return_value=fake_client):
        ok, url = rc.check_backend_health("express", rc.BACKEND_CONFIGS["express"])
        assert ok is True
        assert url == rc.BACKEND_CONFIGS["express"]["primary_url"]

    with patch.object(rc, "is_tcp_open", return_value=False):
        ok, url = rc.check_backend_health("laravel", rc.BACKEND_CONFIGS["laravel"])
        assert ok is False

    fake_err_client = MagicMock()
    fake_err_client.__enter__.return_value.get.side_effect = RuntimeError("timeout")
    with patch.object(rc, "is_tcp_open", return_value=True), patch("httpx.Client", return_value=fake_err_client):
        ok, _ = rc.check_backend_health("fastapi", rc.BACKEND_CONFIGS["fastapi"])
        assert ok is False

    # run_preflight
    with patch.object(rc, "check_backend_health", side_effect=[
        (True, "http://localhost:3182"),
        (False, "http://localhost:3184"),
        (False, "http://localhost:3183"),
        (False, "http://localhost:3181"),
    ]):
        status = rc.run_preflight()
        assert status["express"] is True
        assert status["laravel"] is False

    # generate_markdown_report: valid JSON, malformed JSON, missing JSON
    reports_dir = tmp_path / "reports"
    reports_dir.mkdir()
    with patch.object(rc, "REPORTS_DIR", reports_dir):
        valid_json = reports_dir / "conformance_report.json"
        valid_json.write_text(json.dumps({"summary": {"passed": 10, "failed": 0, "skipped": 2, "total": 12}}), encoding="utf-8")
        rc.generate_markdown_report(valid_json, 1.23, {"express": True, "fastapi": False, "graphql": False, "laravel": False})
        md = (reports_dir / "conformance_matrix.md").read_text(encoding="utf-8")
        assert "**Passed**: `10`" in md
        assert "🟢 Online" in md

        bad_json = reports_dir / "bad.json"
        bad_json.write_text("{not-json", encoding="utf-8")
        rc.generate_markdown_report(bad_json, 0.5, {})
        rc.generate_markdown_report(reports_dir / "missing.json", 0.5, {})

    # run_conformance fails with code 2 when required backend is offline (strict default)
    with patch.object(rc, "REPORTS_DIR", reports_dir), \
         patch.object(rc, "run_preflight", return_value={"express": False, "fastapi": False, "graphql": False, "laravel": False}), \
         patch("subprocess.run", return_value=SimpleNamespace(returncode=0)) as mock_sub:
        code = rc.run_conformance(backend="express", domain="dispatch", run_e2e=True)
        assert code == 2
        mock_sub.assert_not_called()

    # run_conformance with allow_offline=True executes pytest with backend & domain filters
    with patch.object(rc, "REPORTS_DIR", reports_dir), \
         patch.object(rc, "run_preflight", return_value={"express": False, "fastapi": False, "graphql": False, "laravel": False}), \
         patch("subprocess.run", return_value=SimpleNamespace(returncode=0)) as mock_sub:
        code = rc.run_conformance(backend="express", domain="dispatch", run_e2e=True, allow_offline=True)
        assert code == 0
        invoked = mock_sub.call_args[0][0]
        assert "-k" in invoked and "express and dispatch" in invoked
        assert str(rc.TESTS_DIR / "e2e") in invoked
        assert mock_sub.call_args[1]["env"]["CONFORMANCE_ALLOW_OFFLINE"] == "1"

    # check_backend_health accepts fastify-api for express target
    fastify_client = MagicMock()
    resp_fastify = MagicMock(status_code=200)
    resp_fastify.json.return_value = {"service": "fastify-api"}
    fastify_client.__enter__.return_value.get.return_value = resp_fastify
    with patch.object(rc, "is_tcp_open", return_value=True), patch("httpx.Client", return_value=fastify_client):
        ok, _ = rc.check_backend_health("express", rc.BACKEND_CONFIGS["express"])
        assert ok is True

    # main() CLI dispatch: --preflight and default conformance run
    with patch("sys.argv", ["run_conformance.py", "--preflight"]), \
         patch.object(rc, "run_preflight", return_value={}):
        with pytest.raises(SystemExit) as exc:
            rc.main()
        assert exc.value.code == 0

    with patch("sys.argv", ["run_conformance.py", "--domain", "billing", "--e2e", "--allow-offline"]), \
         patch.object(rc, "run_conformance", return_value=0) as mock_rc:
        with pytest.raises(SystemExit) as exc:
            rc.main()
        assert exc.value.code == 0
        mock_rc.assert_called_once_with(backend="all", domain="billing", run_e2e=True, allow_offline=True)


@pytest.mark.asyncio
async def test_e2e_sales_to_settlement_chains_all_six_stages():
    """Verify the 6-stage E2E lifecycle chains IDs from canvass pin through payment settlement and pest risk."""
    from unittest.mock import AsyncMock
    from tests.e2e.test_lifecycle_sales_to_settlement import test_full_business_lifecycle

    def make_resp(payload, status_code=200):
        r = MagicMock(status_code=status_code, text=str(payload))
        r.json.return_value = payload
        return r

    calls = []

    async def fake_post(url, **kwargs):
        calls.append(("POST", url, kwargs.get("json")))
        if url == "/api/v1/sales/pins":
            return make_resp({"id": "pin-1", "status": "SOLD"}, 201)
        if url == "/api/v1/agreements/generate":
            return make_resp({"id": "agr-1", "status": "DRAFT"}, 201)
        if url == "/api/v1/agreements/agr-1/sign":
            return make_resp({"id": "agr-1", "status": "SIGNED", "contractId": "ctr-1"}, 200)
        if url == "/api/v1/inventory/items":
            return make_resp({"id": "inv-item-1"}, 201)
        if url == "/api/v1/jobs":
            return make_resp({"id": "job-1", "status": "scheduled"}, 201)
        if url == "/api/v1/dispatch/auto-schedule":
            return make_resp({"scheduled": 1}, 200)
        if url == "/api/v1/jobs/job-1/clock-in":
            return make_resp({"id": "job-1", "status": "in_progress"}, 200)
        if url == "/api/v1/jobs/job-1/chemical-logs":
            assert kwargs["json"]["inventoryItemId"] == "inv-item-1"
            return make_resp({"id": "chem-1"}, 201)
        if url == "/api/v1/jobs/job-1/clock-out":
            return make_resp({"id": "job-1", "status": "completed"}, 200)
        if url == "/api/v1/finance/invoices":
            assert kwargs["json"]["jobId"] == "job-1"
            return make_resp({"id": "invoice-1", "status": "unpaid"}, 201)
        if url == "/api/v1/finance/payments":
            assert kwargs["json"]["invoiceId"] == "invoice-1"
            return make_resp({"id": "pay-1", "status": "completed"}, 201)
        if url == "/api/v1/analytics/pest-risk/recalculate":
            return make_resp({"success": True, "count": 1}, 200)
        raise AssertionError(f"Unexpected POST {url}")

    async def fake_get(url, **kwargs):
        calls.append(("GET", url, None))
        if url == "/api/v1/inventory/epa-report":
            return make_resp({"totalApplications": 1}, 200)
        if url == "/api/v1/finance/report":
            return make_resp({"mrr": 175.0, "arr": 2100.0}, 200)
        if url == "/api/v1/analytics/pest-risk/heatmap":
            return make_resp([{"propertyId": "prop-1", "overallRiskScore": 42}], 200)
        raise AssertionError(f"Unexpected GET {url}")

    fake_client = MagicMock()
    fake_client.post = AsyncMock(side_effect=fake_post)
    fake_client.get = AsyncMock(side_effect=fake_get)

    await test_full_business_lifecycle(fake_client, {"customerId": "cust-1", "propertyId": "prop-1"})
    assert len(calls) == 15

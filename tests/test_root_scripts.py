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

"""Unit tests for root automation scripts (sync_submodules.py & docker_orchestrate.py)."""
from types import SimpleNamespace
from unittest.mock import patch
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

    with patch("subprocess.run", return_value=SimpleNamespace(returncode=1)):
        assert docker_orchestrate.run_config(prod=True) == 1

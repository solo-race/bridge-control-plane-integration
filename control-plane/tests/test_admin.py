from __future__ import annotations

import io
import json
import os
import unittest
from contextlib import chdir, redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from codex_control_plane_mcp import admin
from codex_control_plane_mcp.config import ServerConfig
from codex_control_plane_mcp.tools import _config_fingerprint


class AdminTests(unittest.TestCase):
    def setUp(self) -> None:
        home = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.enterContext(patch.object(Path, "home", return_value=home))
        self.root = home / "approved"
        self.root.mkdir()
        other = home / "not approved"
        other.mkdir()
        self.enterContext(chdir(other))
        self.path = home / "bridge config.json"
        self.command = str(home / "installed server")
        self.document = {
            "repos": [{"repo_id": "app", "root": str(self.root), "writes": {"enabled": True}}],
            "delegation_runner": {
                "enabled": True, "repos": ["app"], "control_plane": {"executable": self.command},
            },
        }
        self.path.write_text(json.dumps(self.document), encoding="utf-8")
        self.enterContext(patch.dict(os.environ, {
            "CODEX_WORKSPACE_BRIDGE_CONFIG": str(self.path),
            "CODEX_HOME": str(home / ".codex"),
            "CODEX_ALLOWED_ROOTS": str(other),
            "CODEX_PROJECTS_ROOT": str(other),
            "CODEX_MCP_EXECUTION_MODE": "worker",
        }, clear=True))

    def invoke(self, *args: str, expected: int = 0) -> dict:
        with redirect_stdout(io.StringIO()) as stdout:
            code = admin.main(list(args))
        self.assertEqual(code, expected, stdout.getvalue())
        return json.loads(stdout.getvalue())

    def test_print_and_init_derive_client_from_worker_not_cwd(self) -> None:
        worker = ServerConfig.load()
        printed = self.invoke("print-config")["mcpClientConfig"]
        initialized = self.invoke("init", "--skip-hooks", "--skip-smoke")
        self.assertEqual(initialized["mcpClientConfig"], printed)
        self.assertEqual(initialized["stateDb"], str(worker.state_db_path))
        server = printed["mcpServers"]["codex-control-plane-mcp"]
        self.assertEqual(server["command"], self.command)
        self.assertNotIn("CODEX_ALLOWED_ROOTS", server["env"])
        self.assertNotIn("CODEX_PROJECTS_ROOT", server["env"])
        with patch.dict(os.environ, server["env"], clear=True):
            client = ServerConfig.load()
            self.assertEqual(client.execution_mode, "client")
            self.assertEqual(client.bound_projects, {"app": self.root})
            self.assertEqual(_config_fingerprint(client), _config_fingerprint(worker))
            self.path.unlink()
            with self.assertRaises(FileNotFoundError):
                ServerConfig.load()
            self.assertFalse(self.invoke("print-config", expected=1)["ok"])

    def test_hooks_and_protocol_smoke_use_selected_runtime(self) -> None:
        state = self.path.parent / "explicit.sqlite"
        os.environ["CODEX_MCP_STATE_DB"] = str(state)
        with patch.object(admin.subprocess, "run") as run:
            run.return_value.returncode = 0
            run.return_value.stdout = json.dumps({"result": {"serverInfo": {"name": "codex-control-plane-mcp"}}})
            result = self.invoke("init")
        self.assertEqual(result["hooks"]["stateDb"], str(state))
        self.assertEqual(run.call_args.args[0], [self.command])
        self.assertEqual(run.call_args.kwargs["env"]["CODEX_MCP_EXECUTION_MODE"], "client")
        self.assertEqual(self.invoke("doctor", "--skip-smoke")["status"]["stateDb"], str(state))

    def test_falls_back_to_the_installed_server_without_copying_ambient_vars(self) -> None:
        del self.document["delegation_runner"]["control_plane"]
        self.path.write_text(json.dumps(self.document), encoding="utf-8")
        install = self.path.parent / "custom bin"
        os.environ.update({
            "CODEX_WORKSPACE_PLANE_BIN": str(install),
            "CODEX_MCP_DEFAULT_SANDBOX": "workspace-write",
            "OTHER_SETTING": "unrelated",
        })
        result = self.invoke("print-config")
        server = result["mcpClientConfig"]["mcpServers"]["codex-control-plane-mcp"]
        name = "codex-control-plane-mcp.exe" if os.name == "nt" else "codex-control-plane-mcp"
        self.assertEqual(server["command"], str(install / name))
        self.assertEqual(server["env"]["CODEX_MCP_DEFAULT_SANDBOX"], "workspace-write")
        self.assertNotIn("OTHER_SETTING", server["env"])

    def test_rejects_unified_overrides_and_relative_executable(self) -> None:
        for flag in ("--projects-root", "--allowed-root", "--state-db", "--codex-home"):
            with self.subTest(flag=flag), redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as exc:
                admin.main(["init", flag, "."])
            self.assertEqual(exc.exception.code, 2)
        self.document["delegation_runner"]["control_plane"]["executable"] = "./other"
        self.path.write_text(json.dumps(self.document), encoding="utf-8")
        self.assertFalse(self.invoke("init", expected=1)["ok"])
        self.assertFalse(Path(os.environ["CODEX_HOME"]).exists())

    def test_standalone_admin_preserves_explicit_roots_and_state(self) -> None:
        del os.environ["CODEX_WORKSPACE_BRIDGE_CONFIG"]
        output = self.invoke("print-config", "--state-db", "db", "--projects-root", ".", "--allowed-root", str(self.root))
        server = output["mcpClientConfig"]["mcpServers"]["codex-control-plane-mcp"]
        self.assertEqual(server["command"], "codex-control-plane-mcp")
        self.assertEqual(server["env"]["CODEX_ALLOWED_ROOTS"], str(self.root))
        self.assertEqual(server["env"]["CODEX_PROJECTS_ROOT"], str(Path.cwd()))
        self.assertEqual(server["env"]["CODEX_MCP_STATE_DB"], str(Path.cwd() / "db"))

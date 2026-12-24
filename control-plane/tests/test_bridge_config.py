from __future__ import annotations

import json
import os
import tempfile
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

from codex_control_plane_mcp.catalog import ProjectChatCatalog
from codex_control_plane_mcp.config import ServerConfig
from codex_control_plane_mcp.storage import McpStorage
from codex_control_plane_mcp.tools import ToolService, _config_fingerprint
from codex_control_plane_mcp.worker import CentralWorker


class BridgeConfigTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.enterContext(patch.object(Path, "home", return_value=self.home))
        self.path = self.home / "bridge config.json"
        self.enterContext(patch.dict(os.environ, {
            "CODEX_WORKSPACE_BRIDGE_CONFIG": str(self.path),
            "CODEX_HOME": str(self.home / ".codex"),
            "CODEX_PROJECTS_ROOT": str(self.home),
            "CODEX_ALLOWED_ROOTS": str(self.home),
            "CODEX_PROJECTS_REGISTRY": str(self.home / "ambient.json"),
        }, clear=True))
        self.repos = []
        for name in ("alpha", "beta", "other"):
            root = self.home / name
            root.mkdir()
            self.repos.append({
                "repo_id": name, "display_name": name, "root": str(root), "writes": {"enabled": True},
            })
        self.repos[1]["pi_project_id"] = " pi-beta "
        self.runner = {"enabled": True, "repos": ["beta", "alpha"]}
        self.document = {"repos": self.repos, "delegation_runner": self.runner}
        self.write_config()

    def write_config(self) -> None:
        self.path.write_text(json.dumps(self.document), encoding="utf-8")

    def test_config_must_stay_outside_every_grant_including_nonmembers(self) -> None:
        for repo in self.repos:
            with self.subTest(repo=repo["repo_id"]):
                self.path = Path(repo["root"]) / "operator.json"
                self.write_config()
                os.environ["CODEX_WORKSPACE_BRIDGE_CONFIG"] = str(self.path)
                with self.assertRaisesRegex(ValueError, "outside all exposed repositories"):
                    ServerConfig.load()
        self.assertFalse((self.home / ".local").exists())

    def test_exposed_config_via_symlinks_is_also_rejected(self) -> None:
        alias = self.home / "alias"
        root = self.home / "other"
        try:
            alias.symlink_to(root, target_is_directory=True)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows symlink privilege unavailable")
            raise
        self.repos[2]["root"] = str(alias)
        (root / "inside.json").write_text(json.dumps(self.document), encoding="utf-8")
        (self.home / "in.json").symlink_to(root / "inside.json")
        (root / "out.json").symlink_to(self.path)
        for path in (alias / "inside.json", self.home / "in.json", alias / "out.json"):
            with self.subTest(path=path):
                os.environ["CODEX_WORKSPACE_BRIDGE_CONFIG"] = str(path)
                with self.assertRaisesRegex(ValueError, "outside all exposed repositories"):
                    ServerConfig.load()

    def test_pi_provider_preserves_repository_grants(self) -> None:
        self.runner["provider"] = "pi_rpc"
        self.write_config()
        self.assertEqual(ServerConfig.load().bound_projects, {"alpha": self.home / "alpha", "pi-beta": self.home / "beta"})

    def test_only_runner_members_are_bound_instead_of_ambient_projects(self) -> None:
        (self.home / "ambient.json").write_text(json.dumps([{
            "project_id": "old-registry", "root_path": str(self.home / "other"),
        }]))
        config = ServerConfig.load()
        self.assertEqual(config.bound_projects, {"alpha": self.home / "alpha", "pi-beta": self.home / "beta"})
        self.assertEqual(config.allowed_roots, [self.home / "alpha", self.home / "beta"])
        storage = McpStorage(config.state_db_path)
        self.addCleanup(storage.close)
        catalog = ProjectChatCatalog(config, storage)
        self.assertEqual({p.project_id for p in catalog.list_projects()}, {"alpha", "pi-beta"})
        self.assertEqual(catalog.get_project(str(self.home / "beta")).project_id, "pi-beta")
        self.assertEqual(catalog.get_registered_project("pi-beta").path, str(self.home / "beta"))
        for ref in ("other", "beta", "old-registry", str(self.home / "other")):
            self.assertIsNone(catalog.get_project(ref))

    def test_private_state_follows_config_not_cwd_or_local_worktree(self) -> None:
        with chdir(self.home / "alpha"):
            first = ServerConfig.load()
        with chdir(self.home / "beta"):
            second = ServerConfig.load()
        self.assertEqual(first.state_db_path, second.state_db_path)
        self.assertTrue(first.state_db_path.is_relative_to(self.home / ".local" / "state" / "codex-workspace" / "bridge"))
        self.assertEqual(first.projects_root, first.state_db_path.parent)
        if os.name != "nt":
            self.assertEqual(first.state_db_path.parent.stat().st_mode & 0o777, 0o700)
        self.path = self.home / "second.json"
        self.write_config()
        os.environ["CODEX_WORKSPACE_BRIDGE_CONFIG"] = str(self.path)
        self.assertNotEqual(first.state_db_path, ServerConfig.load().state_db_path)

    def test_explicit_database_and_runtime_options_are_preserved_but_not_ambient_roots(self) -> None:
        runtime = self.home / "runtime.json"
        runtime.write_text(json.dumps({
            "state_db_path": str(self.home / "runtime.sqlite"),
            "default_model": "custom",
            "allowed_roots": [str(self.home / "other")],
        }))
        os.environ["CODEX_CONTROL_PLANE_MCP_CONFIG"] = str(runtime)
        config = ServerConfig.load()
        self.assertEqual(config.default_model, "custom")
        self.assertEqual(config.state_db_path, self.home / "runtime.sqlite")
        self.assertNotIn(self.home / "other", config.allowed_roots)
        os.environ["CODEX_MCP_STATE_DB"] = str(self.home / "override.sqlite")
        self.assertEqual(ServerConfig.load().state_db_path, self.home / "override.sqlite")

    def test_fingerprint_matches_reordered_grants_but_not_remapped_ids(self) -> None:
        client = ServerConfig.load()
        client.execution_mode = "client"
        expected = _config_fingerprint(client)
        self.runner["repos"].reverse()
        self.document["repos"] = list(reversed(self.repos))
        self.repos[0]["display_name"] = "New name"
        self.write_config()
        worker = ServerConfig.load()
        worker.execution_mode = "worker"
        self.assertEqual(expected, _config_fingerprint(worker))

        # Same set of roots, different project identity.
        with patch.dict(self.repos[1], {"pi_project_id": "changed"}):
            self.write_config()
            changed = ServerConfig.load()
            self.assertEqual(client.allowed_roots, changed.allowed_roots)
            self.assertNotEqual(expected, _config_fingerprint(changed))
        # Same Pi ID and directory, but a different Bridge runner membership.
        self.repos[1]["repo_id"] = "replacement"
        self.runner["repos"] = ["alpha", "replacement"]
        self.write_config()
        replacement = ServerConfig.load()
        self.assertEqual(client.bound_projects, replacement.bound_projects)
        self.assertNotEqual(expected, _config_fingerprint(replacement))

    async def test_worker_skips_queued_grant_after_revocation_even_in_standalone_recovery_mode(self) -> None:
        config = ServerConfig.load()
        config.execution_mode = "client"
        client = ToolService(config)
        self.addAsyncCleanup(client.close)
        submitted = await client.call("codex_submit_task", {
            "operation_type": "start_chat", "project_id": "pi-beta", "message": "test delivery",
        })
        self.assertEqual("queued", submitted["status"])

        os.environ["CODEX_MCP_ALLOW_CROSS_CONFIG_RECOVERY"] = "1"
        for members, should_dispatch in ((["alpha"], False), (["alpha", "beta"], True)):
            self.runner["repos"] = members
            self.write_config()
            config = ServerConfig.load()
            config.execution_mode = "worker"
            service = ToolService(config)
            self.addAsyncCleanup(service.close)
            with patch.object(service, "_schedule_operation_if_needed") as dispatch:
                await CentralWorker(service)._schedule_startable_operations()
                self.assertEqual(should_dispatch, dispatch.called)

    def test_relative_or_missing_config_never_falls_back_to_discovery(self) -> None:
        with chdir(self.home):
            for setting, path in (
                ("CODEX_WORKSPACE_BRIDGE_CONFIG", ""),
                ("CODEX_WORKSPACE_BRIDGE_CONFIG", self.path.name),
                ("CODEX_WORKSPACE_BRIDGE_CONFIG", str(self.home / "missing.json")),
                ("CODEX_CONTROL_PLANE_MCP_CONFIG", self.path.name),
                ("CODEX_MCP_STATE_DB", "central.sqlite"),
            ):
                with self.subTest(setting=setting, path=path), patch.dict(os.environ, {setting: path}):
                    with self.assertRaises((ValueError, FileNotFoundError)):
                        ServerConfig.load()
        self.assertFalse((self.home / "central.sqlite").exists())

    def test_invalid_or_ambiguous_grants_fail_closed(self) -> None:
        for section, key, invalid in (
            (self.document, "delegation_runner", [None, {}]),
            (self.document, "repos", [None, {}, [], [None]]),
            (self.runner, "enabled", [False, 1, "true"]),
            (self.runner, "provider", ["unknown"]),
            (self.runner, "repos", [[], "alpha", [False], ["missing"], ["alpha", "alpha"]]),
            (self.repos[0], "writes", [None, {}, {"enabled": False}, {"enabled": 1}]),
            (self.repos[1], "pi_project_id", [None, " ", "x\ny", "alpha", str(self.home / "alpha")]),
            (self.repos[2], "repo_id", ["", "alpha", 1]),
            (self.repos[2], "root", [None, "other", str(self.home / "missing"), str(self.home / "alpha")]),
        ):
            for value in invalid:
                with self.subTest(key=key, value=value), patch.dict(section, {key: value}):
                    self.write_config()
                    with self.assertRaises(ValueError):
                        ServerConfig.load()

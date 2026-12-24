from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import chdir
from pathlib import Path
from unittest.mock import patch

from codex_control_plane_mcp.catalog import ProjectChatCatalog, project_id_for_path
from codex_control_plane_mcp.config import ServerConfig
from codex_control_plane_mcp.errors import CodexMcpError
from codex_control_plane_mcp.local_workspace import local_config
from codex_control_plane_mcp.storage import McpStorage


class BoundProjectTests(unittest.TestCase):
    def test_exact_projects_replace_discovery_ambient_cache_and_registry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            first, second = root / "first", root / "second"
            child = first / "unapproved"
            child.mkdir(parents=True)
            second.mkdir()
            registry = root / "registry.json"
            registry.write_text(json.dumps([{"root_path": str(child), "project_id": "registry"}]))
            config = ServerConfig(
                projects_root=root, projects_registry_path=registry, allowed_roots=[first],
                codex_state_db=root / "state", sessions_dir=root / "sessions",
                archived_sessions_dir=root / "archived", kb_history_projects_root=root / "kb",
            )
            storage = McpStorage(root / "cache.sqlite")
            storage.connect()
            try:
                # Seed a legitimate cached project under a now-bound parent.
                ProjectChatCatalog(config, storage).refresh()
                config.bind_projects({"one": first, "two": second})
                catalog = ProjectChatCatalog(config, storage)
                self.assertEqual(config.allowed_roots, [first, second])
                for projects in (catalog.load_cached_projects(), catalog.list_projects()):
                    self.assertEqual({p.project_id for p in projects}, {"one", "two"})
                catalog.refresh()
                for key, path in (("one", first), ("two", second)):
                    self.assertEqual(catalog.get_project(key).path, str(path))
                    self.assertEqual(catalog.get_registered_project(key).path, str(path))
                    self.assertEqual(catalog.get_project(str(path)).project_id, key)
                    self.assertIsNone(catalog.get_registered_project(str(path)))
                for ref in ("registry", project_id_for_path(str(child)), str(child), str(child / ".."), "first", "ONE"):
                    self.assertIsNone(catalog.get_project(ref))
                    self.assertIsNone(catalog.get_registered_project(ref))
                config.bind_projects({})
                self.assertEqual(config.allowed_roots, [])
                self.assertEqual(catalog.list_projects(), [])
                self.assertIsNone(catalog.get_registered_project("one"))
            finally:
                storage.close()

    @unittest.skipIf(os.name == "nt", "directory symlinks may require administrator privileges")
    def test_bound_path_rechecked_before_pi_launch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            project = root / "project"
            project.mkdir()
            config = ServerConfig()
            config.bind_projects({"repo": project})
            catalog = ProjectChatCatalog(config, McpStorage(root / "cache.sqlite"))
            self.assertIsNotNone(catalog.get_project("repo"))
            project.rmdir()
            project.symlink_to(root, target_is_directory=True)
            self.assertIsNone(catalog.get_registered_project("repo"))
            self.assertIsNone(catalog.get_project("repo"))
            self.assertIsNone(catalog.get_project(str(project)))
            self.assertEqual(catalog.list_projects(), [])

    def test_invalid_project_bindings_fail_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            config = ServerConfig()
            for invalid in (
                {"a": Path(".")}, {"a": root / "missing"}, {"a": root, "b": root},
                {str(root / "other"): root}, {"": root},
            ):
                with self.assertRaises(ValueError):
                    config.bind_projects(invalid)


class LocalWorkspaceTests(unittest.TestCase):
    def setUp(self) -> None:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.repo = self.root / "repo"
        self.remote = self.root / "remote"
        self.remote.mkdir()
        self.state = self.root / "state"
        self.env = {
            **{key: value for key, value in os.environ.items() if not key.startswith(("GIT_", "CODEX_"))},
            "XDG_STATE_HOME": str(self.state),
            "CODEX_HOME": str(self.root / ".codex"),
            "CODEX_PROJECTS_ROOT": str(self.remote),
            "CODEX_ALLOWED_ROOTS": str(self.remote),
            "CODEX_MCP_STATE_DB": str(self.remote / "central.sqlite"),
            "CODEX_CONTROL_PLANE_MCP_CONFIG": str(self.remote / "not-a-config"),
            "CODEX_WORKSPACE_BRIDGE_CONFIG": str(self.remote / "not-a-config"),
            "CODEX_MCP_PERMISSION_MODE": "inherit",
        }
        self.enterContext(patch.dict(os.environ, self.env, clear=True))
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)

    def commit(self) -> None:
        subprocess.run(
            ["git", "-c", "user.name=fixture", "-c", "user.email=fixture@example.org",
             "commit", "--allow-empty", "-qm", "fixture"],
            cwd=self.repo, check=True,
        )

    def linked_worktree(self) -> Path:
        self.commit()
        linked = self.root / "linked"
        subprocess.run(["git", "worktree", "add", "--detach", "-q", str(linked)], cwd=self.repo, check=True)
        return linked

    def test_root_nested_linked_worktree_and_foreign_git_overrides(self) -> None:
        nested = self.repo / "subdir"
        nested.mkdir()
        other = self.linked_worktree()
        with chdir(other):
            linked = local_config()
        with chdir(self.repo):
            repo = local_config()
        with chdir(nested), patch.dict(os.environ, {"GIT_DIR": str(other / ".git"), "GIT_WORK_TREE": str(other)}):
            local = local_config()
        self.assertEqual(local.allowed_roots, [self.repo])
        self.assertEqual(local.projects_root, self.repo)
        self.assertEqual(local.bound_projects, {project_id_for_path(str(self.repo)): self.repo})
        self.assertFalse(local.inherit_permissions)
        self.assertEqual(local.default_sandbox_policy["type"], "readOnly")
        self.assertTrue(local.state_db_path.is_relative_to(self.state))
        self.assertEqual(local.state_db_path, repo.state_db_path)
        self.assertNotEqual(local.state_db_path, linked.state_db_path)
        self.assertEqual(list(self.remote.iterdir()), [])

    def test_no_checkout_or_local_config_override(self) -> None:
        with chdir(self.remote), self.assertRaises(CodexMcpError):
            local_config()
        with chdir(self.repo):
            for settings in ({"XDG_STATE_HOME": str(self.repo)}, {"CODEX_MCP_PI_BINARY": "./pi"}):
                with patch.dict(os.environ, settings), self.assertRaises(CodexMcpError):
                    local_config()

    def test_checkout_keeps_queue_across_commits_but_not_git_directory_replacement(self) -> None:
        with chdir(self.repo):
            first = local_config()
        task = self.cli("submit", "from checkout A", "--sandbox", "workspace-write")["operationId"]
        self.commit()
        subprocess.run(["git", "checkout", "-q", "-b", "new-branch"], cwd=self.repo, check=True)
        self.assertEqual(self.cli("status", task)["status"], "queued")
        (self.repo / ".git").rename(self.root / "previous-git")
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        self.assertEqual(self.cli("list")["operations"], [])
        self.assertFalse(self.cli("status", task, code=2)["ok"])
        # The worker's pre-dispatch check must also reject a stale in-memory binding.
        catalog = ProjectChatCatalog(first, McpStorage(first.state_db_path))
        project_id = project_id_for_path(str(self.repo))
        self.assertIsNone(catalog.get_registered_project(project_id))
        with self.assertRaises(CodexMcpError):
            catalog.require_recorded_project(project_id, str(self.repo))

    def test_replacing_a_linked_worktree_does_not_inherit_its_queue(self) -> None:
        linked = self.linked_worktree()
        task = self.cli("submit", "linked", "--runner", "pi_rpc", cwd=linked)["operationId"]
        linked.rename(self.root / "old-linked")
        subprocess.run(["git", "init", "-q", str(linked)], check=True)
        self.assertEqual(self.cli("list", cwd=linked)["operations"], [])
        self.assertFalse(self.cli("wait", task, cwd=linked, code=2)["ok"])

    @unittest.skipIf(os.name == "nt", "Windows locks the running worker's current directory")
    def test_live_worker_stops_when_its_checkout_is_replaced(self) -> None:
        active = self.cli("submit", "hold", "--sandbox", "workspace-write")["operationId"]
        worker = self.start("worker")
        self.poll("status", active, until=lambda status: status.get("turnId"))
        # The previous write owns the project lock, so this one must remain queued.
        queued = self.cli("submit", "from checkout A", "--sandbox", "workspace-write")["operationId"]
        self.assertEqual(self.cli("status", queued)["status"], "queued")
        old = self.repo.rename(self.root / "old")
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        stdout, stderr = worker.communicate(timeout=10)
        self.assertEqual(worker.returncode, 1, (stdout, stderr))
        self.assertIn("worktree changed", json.loads(stdout)["error"]["message"])
        self.assertEqual(self.cli("list")["operations"], [])
        self.assertFalse(self.cli("status", queued, code=2)["ok"])
        self.repo.rename(self.root / "replacement")
        old.rename(self.repo)
        self.assertEqual(self.cli("status", queued)["status"], "queued")

    def cli(self, *args, cwd=None, stdin=None, code=0):
        result = subprocess.run(
            self.command(*args), cwd=cwd or self.repo, input=stdin, text=True,
            capture_output=True, timeout=20, env=self.env,
        )
        self.assertEqual(result.returncode, code, (args, result.stdout, result.stderr))
        return json.loads(result.stdout)

    def command(self, *args):
        fixture = self.root / ("runtime.cmd" if os.name == "nt" else "runtime")
        if not fixture.is_file():
            source = Path(__file__).resolve().with_name("fixtures") / "local_runtime.py"
            if os.name == "nt":
                fixture.write_text(f'@echo off\n"{sys.executable}" "{source}" %*\n')
            else:
                fixture.write_text(f"#!{sys.executable}\n" + source.read_text())
                fixture.chmod(0o700)
            self.env.update(
                CODEX_BINARY_PATH=str(fixture), CODEX_MCP_PI_BINARY=str(fixture),
                GIT_DIR=str(self.remote), GIT_WORK_TREE=str(self.remote),
                PYTHONPATH=str(Path(__file__).resolve().parents[1]),
            )
        return [sys.executable, "-m", "codex_control_plane_mcp.local_cli", *args]

    def start(self, *args):
        process = subprocess.Popen(
            self.command(*args), cwd=self.repo, env=self.env, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )

        def stop():
            if process.poll() is None:
                if os.name == "nt":
                    # Terminate the worker and its runtime.cmd/Python descendants
                    # before TemporaryDirectory removes the checkout.
                    subprocess.run(
                        ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                        check=True, capture_output=True, timeout=10,
                    )
                else:
                    process.terminate()
            process.communicate(timeout=10)

        self.addCleanup(stop)
        return process

    def poll(self, *args, until):
        deadline = time.monotonic() + 10
        while True:
            result = self.cli(*args)
            if until(result):
                return result
            if time.monotonic() > deadline:
                self.fail(f"{args} did not reach requested state: {result}")
            time.sleep(0.05)

    def test_run_from_subdirectory_isolated_from_other_workspace_and_remote(self) -> None:
        nested = self.repo / "nested"
        nested.mkdir()
        (nested / "projects.json").write_text("not a registry")
        result = self.cli("run", "-", "--timeout", "10", cwd=nested, stdin="plain response")
        self.assertEqual(result["result"], "readOnly: plain response")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["sessionResult"], {"source": "assistant", "produced": True})
        self.assertEqual(result["projectId"], project_id_for_path(str(self.repo)))
        operation = result["operationId"]
        self.assertEqual(self.cli("status", operation)["result"], result["result"])
        self.assertEqual(self.cli("wait", operation), result)
        self.assertEqual([op["operationId"] for op in self.cli("list")["operations"]], [operation])
        self.assertEqual(list(self.remote.iterdir()), [])
        self.assertEqual(set(self.repo.iterdir()), {self.repo / ".git", nested})
        other = self.root / "different" / "repo"
        subprocess.run(["git", "init", "-q", str(other)], check=True)
        self.assertEqual(self.cli("list", cwd=other)["operations"], [])
        for action in ("status", "cancel", "wait", "pending"):
            self.assertFalse(self.cli(action, operation, cwd=other, code=2)["ok"])

    def test_full_access_and_long_local_deadlines_are_explicit_options(self) -> None:
        result = self.cli("run", "explicit", "--sandbox", "danger-full-access", "--timeout", "10800")
        self.assertEqual(result["result"], "dangerFullAccess: explicit")
        self.assertEqual(self.cli("wait", result["operationId"], "--timeout", "10800"), result)

    def test_pi_execution_uses_the_requested_timeout_for_run_and_submit(self) -> None:
        with chdir(self.repo):
            db = McpStorage(local_config().state_db_path)
        db.connect()
        self.addCleanup(db.close)
        for action in ("run", "submit"):
            result = self.cli(action, action, "--runner", "pi_rpc", "--timeout", "10800")
            row = db.get_operation(result["operationId"])
            self.assertEqual(json.loads(row["request_json"])["timeout_seconds"], 10800)

    def test_pi_uses_the_same_local_workspace_without_a_project_registry(self) -> None:
        result = self.cli("run", "no JSON", "--runner", "pi_rpc", "--timeout", "10")
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["runner"], "pi_rpc")
        self.assertEqual(result["result"], "Pi: no JSON")
        self.assertEqual(result["sessionResult"], {"source": "assistant", "produced": True})
        self.assertEqual(self.cli("status", result["operationId"])["result"], result["result"])
        self.assertEqual(list(self.remote.iterdir()), [])

    def test_pi_distinguishes_empty_failed_and_command_only_runs(self) -> None:
        empty = self.cli("run", "empty", "--runner", "pi_rpc", "--timeout", "5", code=1)
        self.assertEqual(empty["lastError"], "no_session_result")
        self.assertFalse(empty["sessionResult"]["produced"])
        failed = self.cli("run", "failed", "--runner", "pi_rpc", "--timeout", "5", code=1)
        self.assertEqual(failed["status"], "failed")
        self.assertTrue(failed["sessionResult"]["produced"])
        handled = self.cli("run", "handled", "--runner", "pi_rpc", "--timeout", "5")
        self.assertEqual(handled["promptDisposition"], "handled")
        self.assertIsNone(handled["sessionResult"])

    def test_submit_and_wait_do_not_execute_and_foreground_does_not_take_queued_work(self) -> None:
        queued = self.cli("submit", "later")
        self.assertEqual(queued["status"], "queued")
        operation = queued["operationId"]
        result = self.cli("wait", operation, "--timeout", "1", code=124)
        self.assertEqual(result["status"], "queued")
        self.assertFalse(result["ok"])
        self.assertEqual(self.cli("run", "now", "--sandbox", "workspace-write")["result"], "workspaceWrite: now")
        self.assertEqual(self.cli("status", operation)["status"], "queued")
        self.assertEqual(self.cli("pending", operation)["interactions"], [])
        self.assertEqual(self.cli("cancel", operation)["status"], "interrupted")
        self.assertFalse(self.cli("wait", operation, code=1)["ok"])

    def test_pending_and_reply_use_live_foreground_executor(self) -> None:
        foreground = self.start("run", "ask", "--timeout", "15")
        pending = self.poll("pending", until=lambda result: result["interactions"])
        interaction_id = pending["interactions"][0]["interactionId"]
        self.assertFalse(self.cli("reply", interaction_id, '{"interaction_id":"other"}', code=2)["ok"])
        self.assertTrue(self.cli("reply", interaction_id, stdin='{"answers":{"q":["work.txt"]}}')["answered"])
        stdout, stderr = foreground.communicate(timeout=10)
        self.assertEqual(foreground.returncode, 0, (stdout, stderr))
        self.assertEqual(json.loads(stdout)["result"], "work.txt")

    def test_worker_executes_queued_work_steers_and_cancels(self) -> None:
        operation = self.cli("submit", "hold")["operationId"]
        self.start("worker")
        self.poll("status", operation, until=lambda result: result.get("turnId"))
        self.assertFalse(self.cli("run", "busy", code=1)["ok"])
        steer = self.cli("steer", operation, "adjust")
        self.assertEqual(steer["operationType"], "steer_turn")
        self.assertEqual(self.cli("wait", operation, "--timeout", "10")["result"], "adjust")
        active = self.cli("submit", "hold")["operationId"]
        self.poll("status", active, until=lambda result: result.get("turnId"))
        self.assertTrue(self.cli("cancel", active)["interrupted"])
        self.assertEqual(self.cli("wait", active, "--timeout", "5", code=1)["status"], "interrupted")

    def test_pi_cancel_routes_to_the_live_foreground_runner(self) -> None:
        foreground = self.start("run", "hold", "--runner", "pi_rpc", "--timeout", "15")
        operations = self.poll("list", until=lambda r: r["operations"] and r["operations"][0]["status"] == "running")
        operation_id = operations["operations"][0]["operationId"]
        self.assertFalse(self.cli("steer", operation_id, "adjust", code=2)["ok"])
        interrupted = self.cli("cancel", operation_id)
        self.assertTrue(interrupted["interrupted"])
        self.assertEqual(interrupted["status"], "interrupted")
        stdout, stderr = foreground.communicate(timeout=10)
        self.assertEqual(foreground.returncode, 1, (stdout, stderr))
        self.assertEqual(json.loads(stdout)["status"], "interrupted")

    def test_session_evidence_does_not_require_a_final_message(self) -> None:
        for source, text in (("plan", "Only a plan"), ("artifact", None)):
            result = self.cli("run", source, "--timeout", "5")
            self.assertEqual(result["sessionResult"], {"source": source, "produced": True})
            self.assertEqual(result["result"], text)

    def test_empty_task_fails_and_timed_out_startup_is_never_requeued(self) -> None:
        empty = self.cli("run", "empty", "--timeout", "5", code=1)
        self.assertEqual(empty["lastError"], "no_session_result")
        for prompt in ("stall before acceptance", "hold"):
            timed_out = self.cli("run", prompt, "--timeout", "1", code=124)
            self.assertFalse(timed_out["ok"])
            self.assertEqual(timed_out["status"], "interrupted")
            self.assertEqual(self.cli("status", timed_out["operationId"])["status"], "interrupted")

    def test_rejects_malformed_or_foreign_inputs_before_queueing(self) -> None:
        for args in (
            ("submit", " "), ("run", "--cwd", str(self.remote)), ("run", "--runner", "unknown"),
            ("submit", "--runner", "pi_rpc", "--sandbox", "workspace-write", "no"),
            ("submit", "--runner", "pi_rpc", "--provider", "no-model", "no"),
            ("submit", "no", "--timeout", "10"), ("run", "no", "--timeout", "-1"),
            ("submit", "--model-id", "not-Codex", "no"), ("reply", "missing", "[1]"),
            ("list", "--limit", "1000"), ("status",), ("wait", "a", "--timeout", "0"),
        ):
            self.assertEqual(self.cli(*args, code=2)["error"]["code"], "INVALID_ARGUMENT")
        self.assertFalse(self.cli("run", "no repo", cwd=self.remote, code=2)["ok"])
        self.assertFalse(self.cli("submit", "-", stdin="a" * 200_001, code=2)["ok"])
        self.assertEqual(self.cli("list")["operations"], [])

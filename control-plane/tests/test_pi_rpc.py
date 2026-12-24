from __future__ import annotations

import asyncio
import json
import os
import shlex
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from codex_control_plane_mcp.catalog import project_id_for_path
from codex_control_plane_mcp.tools import ToolService
from codex_control_plane_mcp.worker import CentralWorker

from .helpers import FakeAppServer, _search_service_config


class PiRpcTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        # Use the same canonical path as the RPC session directory on Windows.
        self.root = Path(tmp.name).resolve()
        self.project = self.root / "Project"
        self.project.mkdir()
        self.project_id = project_id_for_path(str(self.project))
        self.registry = self.root / "projects.json"
        self.register(self.project)
        environment = patch.dict(os.environ, {"PI_CODING_AGENT_DIR": str(self.root / "selected-pi-agent")})
        environment.start()
        self.addCleanup(environment.stop)
        self.binary = self.root / ("pi.cmd" if os.name == "nt" else "pi")
        fixture = Path(__file__).resolve().with_name("fixtures") / "pi_rpc.py"
        if os.name == "nt":
            self.binary.write_text(f'@echo off\n"{sys.executable}" "{fixture}" %*\n')
        else:
            command = shlex.join([sys.executable, str(fixture)])
            self.binary.write_text(f'#!/bin/sh\nexec {command} "$@"\n')
            self.binary.chmod(0o700)
        self.client = self.service("client")
        self.worker_service = self.service("worker")
        self.worker = CentralWorker(self.worker_service)

    def register(self, path: Path) -> None:
        self.registry.write_text(json.dumps([{"project_id": self.project_id, "root_path": str(path)}]))

    def service(self, mode: str, *, enabled: bool = True, binary: Path | None = None) -> ToolService:
        config = _search_service_config(self.root, self.root / ".codex" / "state_5.sqlite")
        config.execution_mode = mode
        config.pi_binary_path = (binary or self.binary) if enabled else None
        service = ToolService(config)
        self.addAsyncCleanup(service.close)
        return service

    async def submit(self, message: str, **args: object) -> dict:
        return await self.client.call("codex_submit_task", {
            "runner": "pi_rpc", "operation_type": "start_chat", "project_id": self.project_id,
            "message": message, **args,
        })

    async def status(self, operation_id: str) -> dict:
        return await self.client.call("codex_get_operation_status", {"operation_id": operation_id})

    async def wait_status(self, operation_id: str, status: str, *, progress: bool = False) -> dict:
        async with asyncio.timeout(4):
            while True:
                result = await self.status(operation_id)
                if result.get("status") == status and (not progress or result.get("progressEvents")):
                    return result
                if result.get("status") in {"completed", "failed", "interrupted"}:
                    self.fail(f"Expected {status}, got {result.get('status')}: {result.get('lastError')}")
                await asyncio.sleep(0.01)

    async def wait_fixture(self, name: str) -> None:
        async with asyncio.timeout(4):
            while not (self.root / name).exists():
                await asyncio.sleep(0.01)

    def commands(self) -> list[dict]:
        return [json.loads(line) for line in (self.root / "commands").read_text().splitlines()]

    async def test_turn_timeout_can_exceed_two_hours(self) -> None:
        task = await self.submit("long budget", timeout_seconds=10800)
        runner = self.worker_service._pi_runner
        with patch.object(runner, "run", wraps=runner.run) as run:
            await self.worker._schedule_startable_operations()
            await self.wait_status(task["operationId"], "completed")
            self.assertEqual(run.await_args.kwargs["timeout"], 10800)

    async def test_durable_dispatch_completion_followup_and_restart(self) -> None:
        first = await self.submit("first", client_request_id="pi-first", resource_keys=["sample.py"])
        operation = first["operationId"]
        self.assertEqual("queued", first["status"])
        self.assertEqual("pi_rpc", first["runner"])
        self.assertFalse((self.root / "launches").exists())
        duplicate = await self.submit("first", client_request_id="pi-first")
        self.assertEqual(operation, duplicate["operationId"])
        self.assertTrue(duplicate["idempotent"])
        wrong_runner = await self.submit("first", client_request_id="pi-first", runner="codex_app_server")
        self.assertEqual("INVALID_ARGUMENT", wrong_runner["error"]["code"])

        await self.worker._schedule_startable_operations()
        await self.wait_fixture("agent-ended")
        running = await self.wait_status(operation, "running", progress=True)
        self.assertEqual("poll_operation_status", running["nextRecommendedAction"])
        self.assertTrue(running["runnerState"]["promptAcceptedAt"])
        self.assertEqual(
            {"provider": "fixture", "modelId": "default", "thinkingLevel": "low"},
            running["runnerState"]["prePromptSelection"],
        )
        self.assertEqual("fixture progress", running["progressEvents"][0]["text"])
        self.assertFalse(running.get("finalReport"))
        self.assertNotIn("terminalEvidence", running["turnStatus"])
        self.assertNotIn("sessionResult", running)
        self.assertEqual({f"thread:{first['chatId']}:active-turn", f"pi-project:{self.project_id}:write"}, {
            lock["lock_key"] for lock in self.worker_service.storage.list_resource_locks(operation_id=operation)
        })
        self.assertIsNone(self.worker_service._app_server)

        (self.root / "finish-first").touch()
        done = await self.wait_status(operation, "completed")
        self.assertTrue(done["turnStatus"]["terminalEvidence"]["trusted"])
        self.assertEqual("pi_rpc.agent_settled", done["turnStatus"]["terminalEvidence"]["source"])
        chat_id = done["chatId"]
        self.assertEqual(first["chatId"], chat_id)
        pid = (self.root / "launches").read_text().strip()
        self.assertEqual(f"{pid}:first", done["finalReport"]["text"])
        self.assertTrue(done["latestReportHash"])
        self.assertEqual([], self.worker_service.storage.list_resource_locks(operation_id=operation))

        second = await self.submit("second", operation_type="send_message", chat_id=chat_id)
        await self.worker._schedule_startable_operations()
        done = await self.wait_status(second["operationId"], "completed")
        self.assertEqual(chat_id, done["chatId"])
        self.assertNotEqual(running["turnId"], done["turnId"])
        self.assertEqual(f"{pid}:first|second", done["finalReport"]["text"])
        self.assertEqual(["get_state", "prompt", "get_state", "prompt"], [c["type"] for c in self.commands()])

        # The worker service normally closes on shutdown; construct a new one using the same DB.
        await self.worker_service.close()
        restarted = self.service("worker")
        third = await self.submit("third", operation_type="send_message", chat_id=chat_id)
        await CentralWorker(restarted)._schedule_startable_operations()
        done = await self.wait_status(third["operationId"], "completed")
        old_pid, new_pid = (self.root / "launches").read_text().splitlines()
        self.assertNotEqual(old_pid, new_pid)
        self.assertEqual(f"{new_pid}:first|second|third", done["finalReport"]["text"])
        sessions = list((self.root / "pi-rpc" / "sessions").glob("*.jsonl"))
        self.assertEqual(1, len(sessions))
        sessions[0].unlink()
        fourth = await self.submit("fourth", operation_type="send_message", chat_id=chat_id)
        await CentralWorker(restarted)._schedule_startable_operations()
        failed = await self.wait_status(fourth["operationId"], "failed")
        self.assertIn("persisted Pi session is missing", failed["lastError"])
        self.assertEqual(["first", "second", "third"], [
            c["message"] for c in self.commands() if c["type"] == "prompt"
        ])

    async def test_native_selection_is_applied_before_prompt_and_inherited_on_resume(self) -> None:
        chat = {}
        offset = 0
        for overrides, expected_model, expected_thinking, expected_commands in (
            ({"provider": " fixture ", "model_id": " chosen "}, "chosen", "low",
             ["get_state", "set_model", "get_state", "prompt"]),
            ({"thinking_level": "high"}, "chosen", "high",
             ["get_state", "set_thinking_level", "get_state", "prompt"]),
            ({"provider": "fixture", "model_id": "limited", "thinking_level": "medium"}, "limited", "medium",
             ["get_state", "set_model", "set_thinking_level", "get_state", "prompt"]),
            ({}, "limited", "medium", ["get_state", "prompt"]),
        ):
            with self.subTest(overrides=overrides):
                submitted = await self.submit("selection turn", **chat, **overrides)
                await self.worker._schedule_startable_operations()
                done = await self.wait_status(submitted["operationId"], "completed")
                chat = {"operation_type": "send_message", "chat_id": done["chatId"]}
                self.assertEqual(submitted["chatId"], chat["chat_id"])
                self.assertEqual(
                    {"provider": "fixture", "modelId": expected_model, "thinkingLevel": expected_thinking},
                    done["runnerState"]["prePromptSelection"],
                )
                commands = self.commands()[offset:]
                self.assertEqual(expected_commands, [command["type"] for command in commands])
                for command in commands:
                    if command["type"] == "set_model":
                        self.assertEqual(("fixture", expected_model), (command["provider"], command["modelId"]))
                    if command["type"] == "set_thinking_level":
                        self.assertEqual(expected_thinking, command["level"])
                offset += len(commands)
        self.assertEqual(1, len((self.root / "launches").read_text().splitlines()))

        await self.worker_service.close()
        restarted = self.service("worker")
        resumed = await self.submit("resume saved selection", **chat)
        await CentralWorker(restarted)._schedule_startable_operations()
        done = await self.wait_status(resumed["operationId"], "completed")
        self.assertEqual({"provider": "fixture", "modelId": "limited", "thinkingLevel": "medium"},
                         done["runnerState"]["prePromptSelection"])
        self.assertEqual(["get_state", "prompt"], [command["type"] for command in self.commands()[offset:]])

    async def test_rejected_or_clamped_selection_never_prompts_or_retries(self) -> None:
        offset = 0
        for overrides, detail, expected_commands in (
            ({"provider": "fixture", "model_id": "missing", "thinking_level": "high"},
             "Synthetic model not found", ["get_state", "set_model"]),
            ({"provider": "fixture", "model_id": "mismatch", "thinking_level": "high"},
             "state did not confirm the requested provider/model",
             ["get_state", "set_model", "set_thinking_level", "get_state"]),
            ({"thinking_level": "max"},
             "Synthetic thinking level not supported", ["get_state", "set_thinking_level"]),
            ({"provider": "fixture", "model_id": "limited", "thinking_level": "xhigh"},
             "did not apply the requested thinking level xhigh",
             ["get_state", "set_model", "set_thinking_level", "get_state"]),
        ):
            with self.subTest(overrides=overrides):
                submitted = await self.submit("must not be sent", **overrides)
                await self.worker._schedule_startable_operations()
                failed = await self.wait_status(submitted["operationId"], "failed")
                self.assertIn(detail, failed["lastError"])
                self.assertEqual(1, failed["attemptCount"])
                self.assertIsNone(failed["runnerState"]["promptAcceptedAt"])
                self.assertNotIn("prePromptSelection", failed["runnerState"])
                self.assertNotIn("terminalEvidence", failed["turnStatus"])
                commands = self.commands()[offset:]
                self.assertEqual(expected_commands, [command["type"] for command in commands])
                offset += len(commands)
        await self.worker._schedule_startable_operations()
        self.assertEqual(offset, len(self.commands()))

    async def test_selection_validated_and_bound_to_idempotent_request(self) -> None:
        for overrides in (
            {"provider": "fixture"}, {"model_id": "chosen"},
            {"provider": "  ", "model_id": "chosen"}, {"thinking_level": "unsupported"},
            {"runner": "codex_app_server", "provider": "fixture", "model_id": "chosen"},
            {"runner": "codex_app_server", "thinking_level": "high"},
        ):
            with self.subTest(overrides=overrides):
                result = await self.submit("must not dispatch", **overrides)
                self.assertEqual("INVALID_ARGUMENT", result["error"]["code"])
        initial = await self.submit(
            "one request", client_request_id="pi-choice", thinking_level="high",
            provider=" fixture ", model_id=" chosen ",
        )
        duplicate = await self.submit(
            "one request", client_request_id="pi-choice", thinking_level="high",
            provider="fixture", model_id="chosen",
        )
        self.assertEqual(initial["operationId"], duplicate["operationId"])
        self.assertTrue(duplicate["idempotent"])
        changed = await self.submit(
            "one request", client_request_id="pi-choice", thinking_level="medium",
            provider="fixture", model_id="chosen",
        )
        self.assertEqual("INVALID_ARGUMENT", changed["error"]["code"])
        self.assertIn("different Pi selection", changed["error"]["message"])
        self.assertFalse((self.root / "launches").exists())

    async def test_native_repository_work_and_same_session_followup(self) -> None:
        await self._exercise_native_followup(self.project)

    async def test_native_repository_work_and_followup_via_symlink(self) -> None:
        alias = self.root / "alias"
        try:
            alias.symlink_to(self.project, target_is_directory=True)
        except OSError as exc:
            if getattr(exc, "winerror", None) == 1314:
                self.skipTest("Windows symlink privilege unavailable")
            raise
        self.register(alias)
        await self._exercise_native_followup(alias)

    async def _exercise_native_followup(self, cwd: Path) -> None:
        target = self.project / "sample.py"
        target.write_text("VALUE = 1\n")
        (self.project / "test_sample.py").write_text(
            "import unittest\nfrom sample import VALUE\n\n"
            "class SampleTest(unittest.TestCase):\n"
            "    def test_value(self):\n        self.assertEqual(VALUE, 2)\n"
        )
        submitted = await self.submit("edit and test", cwd=str(cwd))
        await self.worker._schedule_startable_operations()
        done = await self.wait_status(submitted["operationId"], "completed")
        self.assertEqual("read VALUE = 1; changed VALUE = 2; focused test passed", done["finalReport"]["text"])
        self.assertEqual("VALUE = 2\n", target.read_text())
        following = await self.submit("verify edit", operation_type="send_message", chat_id=submitted["chatId"])
        await self.worker._schedule_startable_operations()
        done = await self.wait_status(following["operationId"], "completed")
        self.assertEqual(submitted["chatId"], done["chatId"])
        self.assertEqual("VALUE = 2", done["finalReport"]["text"])
        self.assertEqual(1, len((self.root / "launches").read_text().splitlines()))
        self.assertFalse(any(c["type"] == "extension_ui_response" for c in self.commands()))

    async def test_disappearing_session_file_is_not_treated_as_never_saved(self) -> None:
        initial = await self.submit("save a session")
        await self.worker._schedule_startable_operations()
        await self.wait_status(initial["operationId"], "completed")

        active = await self.submit("first", operation_type="send_message", chat_id=initial["chatId"])
        await self.worker._schedule_startable_operations()
        await self.wait_fixture("agent-ended")
        path, = (self.root / "pi-rpc" / "sessions").glob("*.jsonl")
        path.unlink()
        (self.root / "finish-first").touch()
        await self.wait_status(active["operationId"], "completed")

        following = await self.submit("must not dispatch", operation_type="send_message", chat_id=initial["chatId"])
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(following["operationId"], "failed")
        self.assertIn("persisted Pi session is missing", failed["lastError"])
        self.assertEqual(["save a session", "first"], [
            command["message"] for command in self.commands() if command["type"] == "prompt"
        ])

    async def assert_mixed_writer_serialization(self, *, first_is_pi: bool) -> None:
        config = self.worker_service.config
        config.max_active_turns_global = 5
        config.max_active_turns_per_project = 5
        config.max_active_turns_per_agent = 5
        config.max_active_write_turns_per_project = 5
        fake = FakeAppServer(self.worker_service.storage, first_message=None)
        self.worker_service._app_server = fake  # type: ignore[assignment]
        other = self.root / "Another"
        other.mkdir()
        other_project = project_id_for_path(str(other))
        self.registry.write_text(json.dumps([
            {"project_id": self.project_id, "root_path": str(self.project)},
            {"project_id": other_project, "root_path": str(other)},
        ]))
        codex_write = {"runner": "codex_app_server", "sandbox": "workspace-write", "resource_keys": ["sample.py"]}
        first = await self.submit("first", **({} if first_is_pi else codex_write))
        await self.worker._schedule_startable_operations()
        await self.wait_status(first["operationId"], "running")

        blocked = await self.submit("overlap", **(codex_write if first_is_pi else {}))
        reader = await self.submit("read only", runner="codex_app_server", sandbox="read-only")
        other_writer = await self.submit("different project", project_id=other_project, **codex_write)
        await self.worker._schedule_startable_operations()
        queued = await self.status(blocked["operationId"])
        self.assertEqual("queued", queued["status"])
        self.assertEqual("resource_lock_conflict", queued["queueState"]["queuedReason"])
        await self.wait_status(reader["operationId"], "running")
        await self.wait_status(other_writer["operationId"], "running")
        if first_is_pi:
            (self.root / "finish-first").touch()
            await self.wait_status(first["operationId"], "completed")
        else:
            self.assertFalse((self.root / "launches").exists())

    async def test_pi_writer_blocks_resource_keyed_codex_writer(self) -> None:
        await self.assert_mixed_writer_serialization(first_is_pi=True)

    async def test_resource_keyed_codex_writer_blocks_pi_writer(self) -> None:
        await self.assert_mixed_writer_serialization(first_is_pi=False)

    async def test_handled_session_remains_reusable_without_fake_settlement(self) -> None:
        first = await self.submit("handled")
        for submitted, status in ((first, "completed"), (None, "failed")):
            if submitted is None:
                submitted = await self.submit("handled error", operation_type="send_message", chat_id=first["chatId"])
            await self.worker._schedule_startable_operations()
            done = await self.wait_status(submitted["operationId"], status)
            self.assertEqual("handled", done["runnerState"]["promptDisposition"])
            self.assertNotIn("sessionResult", done)
            self.assertTrue(done["runnerState"]["promptAcceptedAt"])
            self.assertFalse(done.get("finalReport"))
            self.assertNotIn("terminalEvidence", done["turnStatus"])
            if status == "failed":
                self.assertIn("Synthetic command failure", done["lastError"])
        self.assertFalse(list((self.root / "pi-rpc" / "sessions").glob("*.jsonl")))
        following = await self.submit("second", operation_type="send_message", chat_id=first["chatId"])
        await self.worker._schedule_startable_operations()
        done = await self.wait_status(following["operationId"], "completed")
        launches = (self.root / "launches").read_text().splitlines()
        self.assertEqual(1, len(launches))
        self.assertEqual(f"{launches[0]}:second", done["finalReport"]["text"])

    async def test_handled_rebind_is_not_reported_as_success(self) -> None:
        first = await self.submit("handled rebind")
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(first["operationId"], "failed")
        self.assertIn("not bound to the requested idle session", failed["lastError"])
        self.assertNotIn("terminalEvidence", failed["turnStatus"])
        following = await self.submit("second", operation_type="send_message", chat_id=first["chatId"])
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(following["operationId"], "failed")
        self.assertIn("persisted Pi session is missing", failed["lastError"])
        self.assertEqual(["handled rebind"], [c["message"] for c in self.commands() if c["type"] == "prompt"])

    async def test_settled_result_is_scoped_to_current_prompt_not_preview_or_prior_session(self) -> None:
        first = await self.submit("previous result")
        await self.worker._schedule_startable_operations()
        previous = await self.wait_status(first["operationId"], "completed")
        self.assertEqual({"produced": True, "source": "assistant"}, previous["sessionResult"])
        for case in ("blank", "empty", "no response", "ignored"):
            with self.subTest(case=case):
                queued = await self.submit("receipt " + case, operation_type="send_message", chat_id=first["chatId"])
                await self.worker._schedule_startable_operations()
                result = await self.wait_status(queued["operationId"], "failed")
                self.assertEqual("no_session_result", result["lastError"])
                self.assertEqual({"produced": False, "source": None}, result["sessionResult"])
                self.assertTrue(result["turnStatus"]["terminalEvidence"]["trusted"])
                self.assertEqual("failed", result["queueState"]["queueStatus"])
                self.assertFalse(result.get("finalReport"))
                self.assertEqual("fixture progress", result["progressEvents"][0]["text"])
        self.assertEqual(previous["sessionResult"], (await self.status(first["operationId"]))["sessionResult"])

    async def test_results_survive_blank_last_message_or_tool_only_delivery_but_not_runtime_failure(self) -> None:
        for case, status, source, report in (
            ("earlier", "completed", "assistant", "Not JSON, but a result."),
            ("declared failure", "completed", "assistant", '{"status":"failed","ok":false}'),
            ("tool", "completed", "tool", None),
            ("tool result", "completed", "tool", None),
            ("failed", "failed", "assistant", None),
            ("aborted", "interrupted", "assistant", None),
        ):
            with self.subTest(case=case):
                queued = await self.submit("receipt " + case)
                await self.worker._schedule_startable_operations()
                settled = await self.wait_status(queued["operationId"], status)
                self.assertEqual({"produced": True, "source": source}, settled["sessionResult"])
                self.assertEqual(report, settled.get("finalReport", {}).get("text"))
                if status == "failed":
                    self.assertEqual("model failed", settled["lastError"])
                # A new client must get the durable result, even with no preview.
                result = await self.service("client").call("codex_get_operation_status", {
                    "operation_id": queued["operationId"], "progress_events": 0,
                })
                self.assertEqual(settled["sessionResult"], result["sessionResult"])
                self.assertEqual(status, result["status"])
                self.assertFalse(result.get("progressEvents"))

    async def test_long_result_uses_normal_report_truncation(self) -> None:
        submitted = await self.submit("long result")
        operation = submitted["operationId"]
        await self.worker._schedule_startable_operations()
        done = await self.wait_status(operation, "completed")
        report = done["finalReport"]
        self.assertTrue(report["truncated"])
        self.assertEqual(200_011, report["originalChars"])
        self.assertLess(report["returnedChars"], report["originalChars"])
        stored = json.loads(self.worker_service.storage.get_operation(operation)["final_report_json"])
        self.assertEqual("x" * 200_000 + "fixture end", stored["text"])

    async def test_cancel_waits_for_settle_after_abort_receipt(self) -> None:
        started = await self.submit("cancel")
        operation = started["operationId"]
        await self.worker._schedule_startable_operations()
        await self.wait_status(operation, "running", progress=True)
        command = await self.client.call("codex_interrupt_turn", {"operation_id": operation})
        interrupt = asyncio.create_task(self.worker._process_worker_commands())
        try:
            await self.wait_fixture("abort-received")
            self.assertEqual("running", (await self.status(operation))["status"])
            self.assertFalse(interrupt.done())
        finally:
            (self.root / "finish-abort").touch()
            await interrupt
        self.assertEqual("completed", (await self.client.call(
            "codex_get_worker_command_status", {"command_id": command["commandId"]},
        ))["status"])
        canceled = await self.wait_status(operation, "interrupted")
        self.assertTrue(canceled["turnStatus"]["terminalEvidence"]["trusted"])
        self.assertFalse(canceled.get("finalReport"))
        self.assertEqual(["get_state", "prompt", "abort"], [c["type"] for c in self.commands()])

    async def test_no_replay_on_startup_protocol_or_provider_failure(self) -> None:
        missing = self.service("worker", binary=self.root / "nonexistent-pi")
        start_failure = await self.submit("no executable")
        operation = start_failure["operationId"]
        await CentralWorker(missing)._schedule_startable_operations()
        failed = await self.wait_status(operation, "failed")
        self.assertEqual(1, failed["attemptCount"])
        self.assertIsNone(failed["runnerState"]["promptAcceptedAt"])
        self.assertFalse((self.root / "launches").exists())

        for message, detail, settled in (
            ("invalid", "invalid or oversized JSONL", False),
            ("approval", "interaction blocked (confirm)", False),
            ("unknown interaction", "interaction blocked (unsupported request)", False),
            ("provider error", "Synthetic provider failure", True),
        ):
            with self.subTest(message=message):
                submitted = await self.submit(message)
                operation = submitted["operationId"]
                await self.worker._schedule_startable_operations()
                failed = await self.wait_status(operation, "failed")
                self.assertEqual(1, failed["attemptCount"])
                self.assertIn(detail, failed["lastError"])
                self.assertTrue(failed["runnerState"]["promptAcceptedAt"])
                self.assertEqual(settled, "terminalEvidence" in failed["turnStatus"])
                self.assertEqual([], failed["pendingInteractions"])
                self.assertFalse(failed.get("finalReport"))
        await self.worker._schedule_startable_operations()
        self.assertEqual(["invalid", "approval", "unknown interaction", "provider error"], [
            c["message"] for c in self.commands() if c["type"] == "prompt"
        ])
        self.assertFalse(any(c["type"] == "extension_ui_response" for c in self.commands()))

    async def test_startup_interaction_blocks_before_prompt_without_a_reply(self) -> None:
        (self.root / "startup-approval").touch()
        submitted = await self.submit("must not be sent")
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(submitted["operationId"], "failed")
        self.assertIn("Pi interaction blocked (select)", failed["lastError"])
        self.assertIn("no response was sent", failed["lastError"])
        self.assertIsNone(failed["runnerState"]["promptAcceptedAt"])
        self.assertNotIn("terminalEvidence", failed["turnStatus"])
        self.assertEqual(["get_state"], [c["type"] for c in self.commands()])

    async def test_registry_revalidated_before_launch_and_followup(self) -> None:
        self.registry.unlink()
        result = await self.submit("unregistered")
        self.assertEqual("CODEX_PROJECT_NOT_FOUND", result["error"]["code"])
        self.register(self.project)
        queued = await self.submit("original binding", client_request_id="pi-bound")
        another = self.root / "Another"
        another.mkdir()
        self.register(another)
        retry = await self.submit("original binding", client_request_id="pi-bound")
        self.assertEqual(queued["operationId"], retry["operationId"])
        self.assertTrue(retry["idempotent"])
        wrong_target = await self.submit("wrong binding", client_request_id="pi-bound", cwd=str(another))
        self.assertEqual("INVALID_ARGUMENT", wrong_target["error"]["code"])
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(queued["operationId"], "failed")
        self.assertIn("cwd no longer matches the session binding", failed["lastError"])
        self.assertFalse((self.root / "launches").exists())

        self.register(self.project)
        first = await self.submit("first turn")
        await self.worker._schedule_startable_operations()
        await self.wait_status(first["operationId"], "completed")
        followup = {"operation_type": "send_message", "chat_id": first["chatId"], "client_request_id": "pi-followup"}
        accepted = await self.submit("follow-up", **followup)
        self.register(another)
        retry = await self.submit("follow-up", **followup)
        self.assertEqual(accepted["operationId"], retry["operationId"])
        self.assertTrue(retry["idempotent"])
        result = await self.submit("wrong workdir", operation_type="send_message", chat_id=first["chatId"])
        self.assertEqual("INVALID_ARGUMENT", result["error"]["code"])
        self.assertIn("cwd no longer matches the session binding", result["error"]["message"])

    async def test_unbound_or_malformed_session_header_rejected_before_relaunch(self) -> None:
        first = await self.submit("save a session")
        await self.worker._schedule_startable_operations()
        await self.wait_status(first["operationId"], "completed")
        await self.worker_service.close()
        path, = (self.root / "pi-rpc" / "sessions").glob("*.jsonl")
        header, *entries = path.read_bytes().splitlines(keepends=True)
        foreign = json.dumps({**json.loads(header), "cwd": str(self.root)}).encode() + b"\n"
        for label, content, error in (
            ("foreign cwd", foreign + b"".join(entries), "not bound to the registered project cwd"),
            ("truncated header", header.rstrip()[:-1], "could not validate"),
        ):
            with self.subTest(label=label):
                path.write_bytes(content)
                following = await self.submit(f"do not send {label}", operation_type="send_message", chat_id=first["chatId"])
                await CentralWorker(self.service("worker"))._schedule_startable_operations()
                failed = await self.wait_status(following["operationId"], "failed")
                self.assertIn(error, failed["lastError"])
                self.assertEqual(1, len((self.root / "launches").read_text().splitlines()))

    async def test_opt_in_and_codex_only_controls_are_rejected_before_dispatch(self) -> None:
        disabled = self.service("client", enabled=False)
        result = await disabled.call("codex_submit_task", {
            "runner": "pi_rpc", "operation_type": "start_chat", "project_id": self.project_id, "message": "disabled",
        })
        self.assertEqual("INVALID_ARGUMENT", result["error"]["code"])
        for opts, code in (
            ({"timeout_seconds": 0}, "INVALID_ARGUMENT"),
            ({"timeout_seconds": 1.5}, "INVALID_ARGUMENT"),
            ({"sandbox": "workspace-write"}, "INVALID_ARGUMENT"),
            ({"approval_policy": "never"}, "INVALID_ARGUMENT"),
            ({"model": "codex-model"}, "INVALID_ARGUMENT"),
            ({"reasoning_effort": "high"}, "INVALID_ARGUMENT"),
            ({"operation_type": "send_message", "chat_id": "/untrusted/session.jsonl"}, "CODEX_THREAD_NOT_FOUND"),
        ):
            self.assertEqual(code, (await self.submit("must not dispatch", **opts))["error"]["code"])
        await self.worker._schedule_startable_operations()
        self.assertFalse((self.root / "launches").exists())

    async def test_queued_cancel_and_expired_attempt_do_not_send_prompts(self) -> None:
        queued = await self.submit("cancel me before dispatch")
        operation = queued["operationId"]
        await self.client.call("codex_interrupt_turn", {"operation_id": operation})
        await self.worker._process_worker_commands()
        canceled = await self.wait_status(operation, "interrupted")
        self.assertEqual(0, canceled["attemptCount"])

        previously_attempted = await self.submit("the worker disappeared mid-turn")
        operation = previously_attempted["operationId"]
        self.worker_service.storage.update_operation(
            operation, status="running", phase="running", attempt_count=1,
            turn_id=f"pi:{operation}", lease_owner="crashed-worker", lease_expires_at="2000-01-01T00:00:00+00:00",
        )
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(operation, "failed")
        self.assertEqual(1, failed["attemptCount"])
        self.assertIn("prompt was not retried", failed["lastError"])
        self.assertFalse((self.root / "launches").exists())

    async def test_inline_status_recovers_expired_pi_lease_once(self) -> None:
        inline = self.service("inline")
        for public_dispatch in (True, False):
            started = await self.submit("expired inline turn")
            operation = started["operationId"]
            inline.storage.update_operation(
                operation, status="running", phase="running", attempt_count=1,
                turn_id=f"pi:{operation}", lease_owner="crashed-worker", lease_expires_at="2000-01-01T00:00:00+00:00",
            )
            args = {"operation_id": operation}
            with patch.object(inline.storage, "fail_expired_pi_operations", wraps=inline.storage.fail_expired_pi_operations) as recover:
                status = (
                    await inline.call("codex_get_operation_status", args)
                    if public_dispatch else inline.codex_get_operation_status(args)
                )
            self.assertEqual("failed", status["status"])
            recover.assert_called_once()
        self.assertFalse((self.root / "launches").exists())

    async def test_empty_recovery_ticks_do_not_write_and_null_lease_is_not_replayed(self) -> None:
        submitted = await self.submit("partial lease then crash")
        operation = submitted["operationId"]
        storage = self.worker_service.storage
        trace: list[str] = []
        storage.update_operation(
            operation, status="running", phase="running", attempt_count=1,
            lease_owner="crashed-worker", lease_expires_at=None,
        )
        await self.worker._schedule_startable_operations()
        failed = await self.wait_status(operation, "failed")
        self.assertEqual(1, failed["attemptCount"])
        self.assertIn("prompt was not retried", failed["lastError"])
        storage.connection.set_trace_callback(trace.append)
        try:
            for _ in range(3):
                await self.worker._schedule_startable_operations()
        finally:
            storage.connection.set_trace_callback(None)
        self.assertEqual(3, sum("attempt_count > 0" in sql for sql in trace))
        self.assertFalse(any(sql.lstrip().split()[0] in {"BEGIN", "UPDATE", "COMMIT"} for sql in trace), trace)
        self.assertFalse((self.root / "launches").exists())

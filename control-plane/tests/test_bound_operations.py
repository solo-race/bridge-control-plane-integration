from __future__ import annotations

import hashlib
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from codex_control_plane_mcp.errors import CodexMcpError
from codex_control_plane_mcp.pi_rpc import PiTurnResult
from codex_control_plane_mcp.tools import ToolService

from .helpers import FakeAppServer, _search_service_config


class BoundOperationTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.first, self.second = self.root / "work tree", self.root / "second"
        self.child = self.first / "child"
        self.child.mkdir(parents=True)
        self.second.mkdir()
        self.config = _search_service_config(self.root, self.root / ".codex" / "state_5.sqlite")
        self.config.bind_projects({"first": self.first, "pi-override": self.second})
        self.config.execution_mode = "client"
        self.config.pi_binary_path = self.root / "pi"
        self.service = ToolService(self.config)
        self.addAsyncCleanup(self.service.close)

    def use_fake_server(self) -> FakeAppServer:
        fake = FakeAppServer(self.service.storage, first_message=None)
        self.service._app_server = fake
        return fake

    async def test_preflight_resolves_only_exact_grants(self) -> None:
        for target in ({"project_id": "first"}, {"cwd": str(self.first)},
                       {"project_id": str(self.first), "cwd": str(self.first)}):
            with self.subTest(target=target):
                report = await self.service.codex_preflight_project_run(target)
                self.assertEqual("first", report["projectId"])
                self.assertEqual(str(self.first), report["cwd"])
        for target in ({}, {"cwd": str(self.child)}, {"project_id": "first", "cwd": str(self.second)},
                       {"project_id": "unknown", "cwd": str(self.first)}, {"cwd": str(self.child / "..")}):
            with self.subTest(target=target), self.assertRaises(CodexMcpError):
                await self.service.codex_preflight_project_run(target)
        self.assertEqual([], self.service.storage.list_operations())

    async def test_bridge_aliases_and_idempotency_are_bound_to_one_project(self) -> None:
        for runner in ("codex_app_server", "pi_rpc"):
            args = {
                "operation_type": "start_chat", "message": f"start {runner}", "runner": runner,
                "cwd": str(self.second), "client_request_id": f"request-{runner}",
            }
            if runner == "codex_app_server":
                args["project_id"] = str(self.second)
            submitted = await self.service.call("codex_submit_task", args)
            self.assertEqual("queued", submitted["status"])
            self.assertEqual("pi-override", submitted["projectId"])
            if runner == "pi_rpc":
                self.assertEqual(hashlib.sha256(str(self.second).encode()).hexdigest(), submitted["acceptedCwdSha256"])
            duplicate = self.service.codex_submit_task({**args, "project_id": "pi-override"})
            self.assertTrue(duplicate["idempotent"])
            self.assertEqual(submitted["operationId"], duplicate["operationId"])
            with self.assertRaises(CodexMcpError):
                self.service.codex_submit_task({**args, "project_id": "first", "cwd": str(self.first)})
        self.assertEqual(2, len(self.service.storage.list_operations()))

    async def test_unknown_nested_or_mismatched_targets_never_queue(self) -> None:
        for runner in ("codex_app_server", "pi_rpc"):
            for target in ({"project_id": "unknown", "cwd": str(self.first)},
                           {"project_id": "first", "cwd": str(self.second)},
                           {"project_id": "first", "cwd": str(self.child)},
                           {"project_id": "first", "cwd": "work tree"},
                           {"cwd": str(self.child)}, {"cwd": str(self.root)}, {}):
                with self.subTest(runner=runner, target=target), self.assertRaises(CodexMcpError):
                    self.service.codex_submit_task({
                        "runner": runner, "operation_type": "start_chat", "message": "start", **target,
                    })
        self.assertEqual([], self.service.storage.list_operations())

    async def test_codex_resumes_a_managed_thread_only_in_its_original_project(self) -> None:
        fake = self.use_fake_server()
        first = self.service.codex_submit_task({
            "operation_type": "start_chat", "project_id": str(self.first), "message": "start",
        })
        await self.service._run_operation(first["operationId"])
        thread = self.service.storage.get_operation(first["operationId"])
        fake.tracker.mark_turn_interrupted(thread["turn_id"], reason="finished")
        resume = {
            "operation_type": "send_message", "message": "continue", "chat_id": thread["thread_id"],
            "project_id": str(self.first), "cwd": str(self.first), "client_request_id": "resume",
        }
        for override in (
            {"project_id": "pi-override", "cwd": str(self.second)}, {"chat_id": "unknown"},
            {"cwd": str(self.child)}, {"_resolved_thread_id": "unrelated"},
        ):
            with self.subTest(override=override), self.assertRaises(CodexMcpError):
                self.service.codex_submit_task({**resume, **override})
        continued = self.service.codex_submit_task(resume)
        self.assertTrue(self.service.codex_submit_task(resume)["idempotent"])
        with self.assertRaises(CodexMcpError):
            self.service.codex_submit_task({**resume, "chat_id": "unrelated"})
        await self.service._run_operation(continued["operationId"])
        self.assertEqual(1, len(fake.thread_resume_calls))
        self.assertEqual(str(self.first), fake.thread_resume_calls[0]["cwd"])
        self.assertEqual("first", fake.turn_start_calls[-1]["project_id"])
        self.assertEqual(thread["thread_id"], fake.turn_start_calls[-1]["thread_id"])

    async def test_stale_or_unattributed_thread_cannot_be_relabelled(self) -> None:
        fake = self.use_fake_server()
        for index, (project, path) in enumerate((
            ("old-id", self.first), ("first", self.child), ("first", self.second),
            ("pi-override", self.second), (None, self.first), ("first", None),
        )):
            thread_id = f"stale-{index}"
            fake.tracker.register_turn(
                turn_id=f"turn-{index}", thread_id=thread_id, chat_id=thread_id,
                project_id=project, project_path=str(path) if path else None, status="completed",
            )
            for kind, field in (("send_message", "chat_id"), ("execute_plan", "chat_id"),
                                ("fork_thread", "source_thread_id")):
                with self.subTest(kind=kind, project=project, path=path), self.assertRaises(CodexMcpError):
                    self.service.codex_submit_task({
                        "operation_type": kind, field: thread_id, "message": "resume",
                        "project_id": "first", "cwd": str(self.first),
                    })
        self.assertEqual([], self.service.storage.list_operations())
        self.assertEqual([], fake.thread_resume_calls)

    async def test_direct_operations_and_steering_cannot_switch_roots(self) -> None:
        self.config.execution_mode = "worker"
        fake = self.use_fake_server()
        fake.tracker.register_turn(
            turn_id="active", thread_id="thread", chat_id="thread", project_id="first",
            project_path=str(self.first),
        )
        with self.assertRaises(CodexMcpError):
            self.service.codex_submit_task({
                "operation_type": "steer_turn", "thread_id": "thread", "expected_turn_id": "active",
                "message": "steer", "project_id": "pi-override",
            })
        with self.assertRaises(CodexMcpError):
            await self.service.codex_start_chat({
                "project_id": "first", "cwd": str(self.second), "message": "new",
            })
        fake.tracker.mark_turn_interrupted("active", reason="finished")
        with self.assertRaises(CodexMcpError):
            await self.service.codex_send_message({
                "chat_id": "thread", "project_id": "first", "cwd": str(self.second), "message": "direct",
            })
        self.assertEqual([], fake.turn_start_calls)
        self.assertEqual([], fake.thread_resume_calls)
        self.assertEqual([], fake.thread_start_calls)

    async def test_message_free_fork_proves_ownership_before_its_first_turn(self) -> None:
        fake = self.use_fake_server()
        fake.tracker.register_turn(
            turn_id="original", thread_id="source", chat_id="source",
            project_id="first", project_path=str(self.first), status="completed",
        )
        fork = self.service.codex_submit_task({"operation_type": "fork_thread", "source_thread_id": "source"})
        await self.service._run_operation(fork["operationId"])
        result = self.service.codex_get_operation_status({"operation_id": fork["operationId"]})
        self.assertEqual("completed", result["status"])
        self.assertIsNone(result["turnId"])
        resume = {"operation_type": "send_message", "chat_id": result["threadId"], "message": "begin"}
        with self.assertRaises(CodexMcpError):
            self.service.codex_submit_task({**resume, "project_id": "pi-override"})
        queued = self.service.codex_submit_task(resume)
        await self.service._run_operation(queued["operationId"])
        self.assertEqual(result["threadId"], fake.thread_resume_calls[0]["thread_id"])
        self.assertEqual(str(self.first), fake.turn_start_calls[0]["cwd"])

    async def test_codex_rechecks_binding_after_starting_or_resuming_thread(self) -> None:
        fake = self.use_fake_server()
        fake.tracker.register_turn(
            turn_id="original", thread_id="thread", chat_id="thread",
            project_id="first", project_path=str(self.first), status="completed",
        )

        async def revoke(*args, **kwargs):
            self.config.bind_projects({})
            return {"threadId": "thread-new"}

        for method, args in (
            ("thread_start", {"operation_type": "start_chat", "project_id": "first"}),
            ("thread_resume", {"operation_type": "send_message", "chat_id": "thread"}),
        ):
            self.config.bind_projects({"first": self.first})
            with self.subTest(method=method), patch.object(fake, method, side_effect=revoke) as setup:
                submitted = self.service.codex_submit_task({**args, "message": method})
                await self.service._run_operation(submitted["operationId"])
                setup.assert_awaited_once()
                self.assertEqual([], fake.turn_start_calls)

    async def test_pi_rechecks_binding_after_session_setup(self) -> None:
        submitted = self.service.codex_submit_task({
            "operation_type": "start_chat", "runner": "pi_rpc", "cwd": str(self.first), "message": "start",
        })

        async def revoke(path):
            self.config.bind_projects({})
            return {}

        runner = self.service._pi_runner
        with patch.object(runner, "_start"), patch.object(runner, "_turn") as send, patch(
            "codex_control_plane_mcp.pi_rpc._Session.check_idle", side_effect=revoke,
        ) as setup:
            await self.service._run_operation(submitted["operationId"])
            setup.assert_awaited_once()
            send.assert_not_awaited()
        self.assertEqual("failed", self.service.storage.get_operation(submitted["operationId"])["status"])

    async def test_worker_rechecks_thread_owner_after_queueing(self) -> None:
        fake = self.use_fake_server()
        fake.tracker.register_turn(
            turn_id="original", thread_id="thread", chat_id="thread",
            project_id="first", project_path=str(self.first), status="completed",
        )
        args = {
            "operation_type": "send_message", "chat_id": "thread", "message": "continue", "client_request_id": "resume",
        }
        queued = self.service.codex_submit_task(args)
        fake.tracker.register_turn(
            turn_id="different", thread_id="thread", chat_id="thread",
            project_id="pi-override", project_path=str(self.second), status="completed",
        )
        with self.assertRaises(CodexMcpError):
            self.service.codex_submit_task(args)
        await self.service._run_operation(queued["operationId"])
        failed = self.service.storage.get_operation(queued["operationId"])
        self.assertEqual("failed", failed["status"])
        self.assertEqual([], fake.thread_resume_calls)
        self.assertEqual([], fake.turn_start_calls)

    async def test_workflow_cannot_redirect_a_queued_plan_to_another_thread(self) -> None:
        fake = self.use_fake_server()
        for thread in ("original", "other"):
            fake.tracker.register_turn(
                turn_id=f"turn-{thread}", thread_id=thread, chat_id=thread,
                project_id="first", project_path=str(self.first), status="completed",
            )
        self.service.storage.create_workflow({
            "workflow_id": "plan", "client_request_id": "plan-start", "project_id": "first",
            "thread_id": "original", "plan_turn_id": "turn-original", "phase": "planned",
            "status": "planned", "created_at": "2026-01-01", "updated_at": "2026-01-01",
        })
        args = {"operation_type": "execute_plan", "workflow_id": "plan", "message": "execute",
                "client_request_id": "execute-plan"}
        with self.assertRaises(CodexMcpError):
            self.service.codex_submit_task({**args, "chat_id": "other"})
        queued = self.service.codex_submit_task(args)
        self.assertTrue(self.service.codex_submit_task(args)["idempotent"])
        with self.assertRaises(CodexMcpError):
            self.service.codex_submit_task({**args, "chat_id": "other"})
        self.service.storage.update_workflow("plan", thread_id="other")
        await self.service._run_operation(queued["operationId"])
        self.assertEqual("failed", self.service.storage.get_operation(queued["operationId"])["status"])
        self.assertEqual([], fake.thread_resume_calls)

    async def test_queued_pi_session_change_is_rejected_before_launch(self) -> None:
        queued = self.service.codex_submit_task({
            "operation_type": "start_chat", "runner": "pi_rpc", "cwd": str(self.first), "message": "start",
        })
        self.service.storage.update_operation(queued["operationId"], thread_id="pi:another")
        with patch.object(self.service._pi_runner, "run") as launch:
            await self.service._run_operation(queued["operationId"])
            launch.assert_not_awaited()
        self.assertEqual("failed", self.service.storage.get_operation(queued["operationId"])["status"])

    async def test_pi_followup_requires_the_same_project_and_original_session(self) -> None:
        async def complete(**kwargs):
            kwargs["on_accepted"]("queued")
            return PiTurnResult("completed", text="output", settled=True, result_source="assistant")

        with patch.object(self.service._pi_runner, "run", side_effect=complete) as run:
            original = self.service.codex_submit_task({
                "operation_type": "start_chat", "runner": "pi_rpc", "cwd": str(self.first), "message": "start",
            })
            await self.service._run_operation(original["operationId"])
            args = {"operation_type": "send_message", "runner": "pi_rpc", "chat_id": original["chatId"],
                    "message": "continue", "cwd": str(self.first)}
            for override in ({"cwd": str(self.second)}, {"chat_id": "pi:unknown"}, {"runner": "codex_app_server"}):
                with self.subTest(override=override), self.assertRaises(CodexMcpError):
                    self.service.codex_submit_task({**args, **override})
            queued = self.service.codex_submit_task(args)
            await self.service._run_operation(queued["operationId"])
            self.assertEqual("completed", self.service.codex_get_operation_status({"operation_id": queued["operationId"]})["status"])
            self.assertEqual(2, run.await_count)
            self.assertTrue(run.await_args.kwargs["resume"])
            self.assertEqual(self.first, run.await_args.kwargs["cwd"])
            self.assertEqual(original["operationId"], run.await_args.kwargs["session_id"])

    async def test_revocation_or_reassignment_stops_old_queued_work_and_replay(self) -> None:
        pending = []
        for runner in ("codex_app_server", "pi_rpc"):
            for project in ("first", "pi-override"):
                args = {
                    "operation_type": "start_chat", "project_id": project, "runner": runner,
                    "message": "start", "client_request_id": f"{runner}-{project}",
                }
                pending.append((self.service.codex_submit_task(args)["operationId"], args))
        # Simulate a worker with the same historical state DB after access changed.
        self.config.bind_projects({"first": self.second})
        with patch.object(self.service._pi_runner, "run") as launch:
            for operation_id, args in pending:
                with self.subTest(operation=operation_id):
                    await self.service._run_operation(operation_id)
                    operation = self.service.storage.get_operation(operation_id)
                    self.assertEqual("failed", operation["status"])
                    self.assertIsNone(operation["lease_owner"])
                    self.assertEqual("failed", self.service.storage.get_operation_scheduling(operation_id)["queue_status"])
                    with self.assertRaises(CodexMcpError):
                        self.service.codex_submit_task(args)
                    with self.assertRaises(CodexMcpError):
                        self.service.codex_get_operation_status({"operation_id": operation_id})
            launch.assert_not_awaited()
        self.assertIsNone(self.service._app_server)

    @unittest.skipIf(os.name == "nt", "directory symlinks may require administrator privileges")
    async def test_worker_rejects_a_root_replaced_by_a_link(self) -> None:
        queued = self.service.codex_submit_task({
            "operation_type": "start_chat", "project_id": "first", "message": "start",
        })
        self.first.rename(self.root / "moved")
        self.first.symlink_to(self.second, target_is_directory=True)
        await self.service._run_operation(queued["operationId"])
        self.assertEqual("failed", self.service.storage.get_operation(queued["operationId"])["status"])
        self.assertIsNone(self.service._app_server)

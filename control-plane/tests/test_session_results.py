from __future__ import annotations

import asyncio
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from codex_control_plane_mcp.storage import McpStorage
from codex_control_plane_mcp.tools import ToolService
from codex_control_plane_mcp.transcript_importer import import_transcript_to_tracking
from codex_control_plane_mcp.turn_tracker import TurnTracker
from tests.helpers import FakeAppServer, _search_service_config, _storage_operation_row, _write_kb_turn, record_payload


class SessionTrackingTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.storage = McpStorage(Path(tmp.name) / "state.sqlite3")
        self.storage.connect()
        self.addCleanup(self.storage.close)
        self.tracker = TurnTracker(self.storage)
        self.tracker.register_turn(
            turn_id="one", thread_id="thread", chat_id=None, project_id=None, project_path=None,
        )

    def event(self, method: str, **params) -> None:
        self.tracker.record_event({"method": method, "params": {"threadId": "thread", "turnId": "one", **params}})

    def status(self, turn_id="one") -> dict:
        return self.tracker.get_turn_status(turn_id, last_messages=1, message_max_chars=1, progress_events=0)

    def test_delivery_survives_blank_final_text_and_tiny_read_budget(self) -> None:
        self.event("item/completed", item={"type": "agentMessage", "text": "    not JSON"})
        self.event("item/completed", item={"type": "agentMessage", "text": "\n "})
        self.assertNotIn("sessionResult", self.status())
        self.event("turn/completed")
        self.assertEqual({"produced": True, "source": "assistant"}, self.status()["sessionResult"])
        self.assertEqual("    not JSON", self.storage.get_tracked_turn("one")["final_message"])

    def test_cross_attempt_items_progress_and_input_are_not_output(self) -> None:
        self.event("item/completed", item={"type": "agentMessage", "text": "other"}, turnId="other")
        self.event("item/completed", item={"type": "agentMessage", "text": "foreign"}, threadId="other")
        self.event("item/completed", item={"type": "plan", "text": "foreign", "turnId": "other"})
        self.event("turn/plan/updated", plan={"threadId": "another", "status": "completed", "text": "foreign"})
        self.event("item/completed", item={"type": "plan", "status": "inProgress", "text": "preview"})
        self.event("item/completed", item={"type": "userMessage", "text": "prompt"})
        self.event("item/agentMessage/delta", delta="preview", item={"type": "agentMessage", "text": "preview"})
        self.event("item/started", item={"type": "agentMessage", "text": "still streaming"})
        self.tracker.record_thread_snapshot({"id": "thread", "turns": [{
            "id": "one", "status": "inProgress", "items": [{"type": "agentMessage", "text": "partial"}],
        }]})
        self.event("item/plan/delta", delta="preview")
        self.event("thread/tokenUsage/updated", tokenUsage={"outputTokens": 42})
        self.event("item/created", item={"type": "commandExecution", "command": "pwd"})
        self.event("item/completed", item={"type": "commandExecution", "exitCode": 1, "aggregatedOutput": "error"})
        self.event("item/completed", item={"type": "mcpToolCall", "result": {"content": [{"type": "text", "text": " "}]}})
        self.event("turn/completed")
        self.assertEqual({"produced": False, "source": None}, self.status()["sessionResult"])
        self.assertIsNone(self.status()["finalMessage"])
        self.assertFalse(self.storage.list_hook_messages(thread_id="thread"))

    def test_snapshot_and_settlement_items_are_complete_evidence(self) -> None:
        self.event("turn/completed", turn={"id": "one", "items": [{"type": "assistantMessage", "text": "plain text"}]})
        self.assertEqual("assistant", self.status()["sessionResult"]["source"])
        self.assertEqual("plain text", self.storage.get_tracked_turn("one")["final_message"])
        for i, (source, item) in enumerate([
            ("assistant", {"type": "agentMessage", "text": "done"}),
            ("plan", {"type": "plan", "text": "    actual plan"}),
            ("artifact", {"type": "fileChange", "status": "completed", "changes": [{"path": "file.txt"}]}),
            ("tool", {"type": "mcpToolCall", "result": {"content": [{"type": "text", "text": "done"}]}}),
            ("tool", {"type": "commandExecution", "aggregatedOutput": "built", "exitCode": 0}),
            (None, {"type": "agentMessage", "text": " "}),
            (None, {"type": "agentMessage", "turnId": "one", "text": "earlier turn"}),
        ]):
            with self.subTest(item=item):
                self.tracker.record_thread_snapshot({"thread": {"id": "thread", "turns": [{
                    "id": str(i), "status": "completed", "completedAt": 1779667205000, "items": [item],
                }]}})
                self.assertEqual(source, self.status(str(i))["sessionResult"]["source"])

    def test_output_marker_is_durable_not_derived_from_progress_preview(self) -> None:
        self.event("item/completed", item={"type": "commandExecution", "aggregatedOutput": "built"})
        self.event("turn/completed")
        self.assertEqual({"produced": True, "source": "tool"}, self.status()["sessionResult"])
        self.assertIsNone(self.status()["finalMessage"])
        self.assertNotIn("progressEvents", self.status())

    def test_identified_turn_diff_counts_as_artifact(self) -> None:
        self.event("turn/diff/updated", diff="diff --git a/x b/x\n+text")
        self.event("turn/completed")
        self.assertEqual({"produced": True, "source": "artifact"}, self.status()["sessionResult"])

    def test_late_preview_does_not_hide_the_completed_plan_on_a_live_client(self) -> None:
        self.event("item/completed", item={"id": "finished", "type": "plan", "text": "actual plan"})
        self.event("item/plan/delta", itemId="preview", delta="not yet ready")
        self.event("turn/completed")
        self.assertEqual("finished", self.status()["latestPlan"]["itemId"])
        self.assertEqual("plan", self.status()["sessionResult"]["source"])

    def test_migration_restores_only_assistant_output_from_legacy_transcript_cache(self) -> None:
        # The previous importer put the last message (even a user prompt) in
        # last_assistant_message. An app-server snapshot must not promote it.
        self.tracker.register_turn(turn_id="two", thread_id="thread", chat_id=None, project_id=None, project_path=None)
        self.storage.connection.execute("ALTER TABLE tracked_turns DROP COLUMN result_source")
        self.storage.connection.execute(
            "UPDATE tracked_turns SET source='transcript', last_assistant_message='the request'"
        )
        self.storage.connection.executemany(
            "INSERT INTO tracked_turn_messages (event_hash, turn_id, thread_id, role, text) VALUES (?, ?, 'thread', ?, ?)",
            [("e1", "one", "user", "the request"), ("e2", "two", "assistant", "answer"), ("e3", "two", "user", "the request")],
        )
        self.storage.commit()
        self.storage.close()
        self.storage.connect()
        self.tracker.record_thread_snapshot({"id": "thread", "turns": [
            {"id": turn, "status": "completed", "completedAt": 1779667205000} for turn in ("one", "two")
        ]})
        self.assertEqual({"produced": False, "source": None}, self.status()["sessionResult"])
        self.assertIsNone(self.status()["finalMessage"])
        self.assertEqual("assistant", self.status("two")["sessionResult"]["source"])
        self.assertEqual("answer", self.storage.get_tracked_turn("two")["final_message"])

    def test_replayed_snapshots_cannot_reopen_or_reassign_a_settled_turn(self) -> None:
        self.tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread"}})
        self.assertEqual("running", self.status()["status"])
        self.tracker.record_thread_snapshot({"id": "thread", "turns": [
            {"id": "one", "threadId": "other", "status": "completed", "completedAt": 1779667205000,
             "items": [{"type": "agentMessage", "text": "wrong thread"}]},
            {"id": "one", "status": "in_progress", "items": [
                {"type": "commandExecution", "status": "completed", "aggregatedOutput": "result"},
            ]},
        ]})
        self.assertNotIn("sessionResult", self.status())
        self.event("turn/completed")
        self.tracker.record_thread_snapshot({"id": "thread", "turns": [{"id": "one", "status": "running"}]})
        self.assertEqual("completed", self.status()["status"])
        self.assertEqual("tool", self.status()["sessionResult"]["source"])
        with self.assertRaisesRegex(ValueError, "another thread"):
            self.tracker.register_turn(turn_id="one", thread_id="other", chat_id=None, project_id=None, project_path=None)
        self.assertEqual("thread", self.status()["threadId"])


class SessionRecoveryTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = _search_service_config(self.root, self.root / ".codex" / "state_5.sqlite")
        self.service = ToolService(self.config)
        self.addCleanup(lambda: asyncio.run(self.service.close()))

    def status(self, turn: str, thread: str = "thread") -> dict:
        if self.service.storage.get_operation(turn) is None:
            self.service.storage.create_operation(_storage_operation_row(
                turn, status="running", thread_id=thread, turn_id=turn, cwd=str(self.root),
            ))
        return self.service.codex_get_operation_status({
            "operation_id": turn, "last_messages": 1, "message_max_chars": 500, "progress_events": 0,
        })

    def test_imported_results_do_not_depend_on_transcript_display_options(self) -> None:
        path = self.root / "rollout.jsonl"
        rows = [{"type": "session_meta", "payload": {"id": "thread", "cwd": str(self.root)}}]
        for turn, payloads in {
            "previous": [{"type": "agent_message", "message": "Done"}],
            "repeated": [{"type": "agent_message", "message": "Done"}],
            "empty": [
                {"type": "user_message", "message": "the request"},
                {"type": "function_call", "arguments": "not a result"},
                {"type": "function_call_output", "output": " "},
                {"type": "message", "role": "system", "content": "context only"},
            ],
            "only-tool": [{"type": "function_call_output", "output": "private tool output"}],
            "artifact": [{"type": "patch_apply_end", "success": True, "changes": {"file": {}}}],
            "compact": [],
            "error": [{"type": "agent_message", "message": "partial"}, {"type": "error"}],
            "aborted": [{"type": "turn_aborted"}],
        }.items():
            rows.append({"type": "turn_context", "payload": {"turn_id": turn}})
            for payload in [*payloads, {"type": "task_complete", "last_agent_message": "plain answer" if turn == "compact" else None}]:
                rows.append({"type": "event_msg", "timestamp": "2026-05-25T00:01:00Z", "payload": payload})
        path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
        import_transcript_to_tracking(self.service.storage, path)
        empty = self.status("empty")
        self.assertEqual("failed", empty["status"])
        self.assertEqual("no_session_result", empty["lastError"])
        self.assertIsNone(self.service.storage.get_tracked_turn("empty")["last_assistant_message"])
        self.assertEqual("Done", self.status("repeated")["finalReport"]["text"])
        self.assertEqual("plain answer", self.status("compact")["finalReport"]["text"])
        tool = self.status("only-tool")
        self.assertEqual("completed", tool["status"])
        self.assertEqual("tool", tool["sessionResult"]["source"])
        self.assertNotIn("private tool output", json.dumps(tool))
        self.assertEqual("artifact", self.status("artifact")["sessionResult"]["source"])
        self.assertEqual("failed", self.status("error")["status"])
        self.assertEqual("aborted", self.status("aborted")["status"])

    def test_partial_utf8_history_does_not_break_operation_polling(self) -> None:
        tracker = TurnTracker(self.service.storage)
        tracker.register_turn(turn_id="current", thread_id="thread", chat_id=None, project_id=None, project_path=None)
        path = _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "current", [("assistant", "完成")])
        complete = path.read_bytes()
        path.write_bytes(complete[:complete.index("完".encode()) + 1])

        active = self.status("current")
        self.assertEqual("running", active["turnStatus"]["status"])
        self.assertNotIn("sessionResult", active)
        self.assertEqual(1, self.service.catalog.kb_history.parse_thread_dir(path.parent).parse_errors)

        path.write_bytes(complete)
        self.assertEqual("完成", self.status("current")["finalReport"]["text"])

    def test_history_is_bound_to_both_turn_and_thread(self) -> None:
        for thread, turn, messages in (
            ("other", "foreign", [("assistant", "not for thread")]),
            ("thread", "old", [("assistant", "other turn")]),
            ("thread", "current", [("user", "prompt"), ("assistant", "  ")]),
            ("thread", "valid", [("assistant", "work"), ("assistant", " "), ("user", "later")]),
        ):
            _write_kb_turn(self.config.kb_history_projects_root, self.root, thread, turn, messages)
        self.assertEqual("running", self.status("foreign")["status"])
        current = self.status("current")
        self.assertEqual("failed", current["status"])
        self.assertEqual("no_session_result", current["lastError"])
        self.assertNotIn("finalReport", current)
        valid = self.status("valid")
        self.assertEqual("completed", valid["status"])
        self.assertEqual("work", valid["finalReport"]["text"])

    def test_completed_plan_from_running_snapshot_survives_turn_settlement(self) -> None:
        tracker = TurnTracker(self.service.storage)
        tracker.record_thread_snapshot({"id": "thread", "turns": [{
            "id": "snapshot", "status": "inProgress", "items": [
                {"type": "plan", "id": "p", "status": "completed", "text": "the actual plan"},
            ],
        }]})
        self.assertEqual("running", self.status("snapshot")["status"])
        tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turnId": "snapshot"}})
        status = self.status("snapshot")
        self.assertEqual("completed", status["status"])
        self.assertEqual({"produced": True, "source": "plan"}, status["sessionResult"])
        self.assertEqual("the actual plan", status["turnStatus"]["latestPlan"]["text"])

    def test_completed_plan_cannot_be_replaced_by_late_partial_or_blank_events(self) -> None:
        tracker = TurnTracker(self.service.storage)
        for turn, method, update in (
            ("delta", "item/plan/delta", {"itemId": "p", "delta": "stale fragment"}),
            ("partial", "turn/plan/updated", {"itemId": "p", "plan": "partial"}),
            ("blank", "item/completed", {"item": {"id": "p", "type": "plan", "text": " \n\t"}}),
        ):
            with self.subTest(turn=turn):
                ids = {"threadId": "thread", "turnId": turn}
                tracker.record_event({"method": "item/completed", "params": {
                    **ids, "item": {"id": "p", "type": "plan", "text": "stable plan"},
                }})
                tracker.record_event({"method": method, "params": {**ids, **update}})
                tracker.record_event({"method": "turn/completed", "params": ids})
                status = self.status(turn)
                self.assertEqual("completed", status["status"])
                self.assertEqual("plan", status["sessionResult"]["source"])
                plan = status["turnStatus"]["latestPlan"]
                self.assertEqual("completed", plan["status"])
                self.assertEqual("stable plan", plan["text"])

    def test_blank_plan_does_not_promote_earlier_or_late_deltas_to_results(self) -> None:
        tracker = TurnTracker(self.service.storage)
        ids = {"threadId": "thread", "turnId": "preview", "itemId": "p"}
        tracker.record_event({"method": "item/plan/delta", "params": {**ids, "delta": "early"}})
        tracker.record_event({"method": "item/completed", "params": {
            **ids, "item": {"type": "plan", "text": "  "},
        }})
        tracker.record_event({"method": "item/plan/delta", "params": {**ids, "delta": "late"}})
        tracker.record_event({"method": "turn/completed", "params": ids})
        self.assertEqual("no_session_result", self.status("preview")["lastError"])

    def test_hook_stop_recovers_only_nonblank_same_turn_results(self) -> None:
        for turn, output, error in (
            ("empty", " " * 1000, None), ("answer", "not JSON", None), ("failed", "partial", "runtime failed"),
        ):
            record_payload({
                "hook_event_name": "Stop", "thread_id": "thread", "turn_id": turn, "cwd": str(self.root),
                "last_assistant_message": output, "error": error,
            }, state_db=self.config.state_db_path, max_text_chars=80)
        self.assertEqual("no_session_result", self.status("empty")["lastError"])
        self.assertEqual("not JSON", self.status("answer")["finalReport"]["text"])
        self.assertEqual("failed", self.status("failed")["status"])

    def test_trusted_history_failure_overrides_completed_turn_and_cached_report(self) -> None:
        tracker = TurnTracker(self.service.storage)
        for turn, failure in (("hook", "failed"), ("kb", "failed"), ("partial", "interrupted")):
            with self.subTest(turn=turn):
                ids = {"threadId": "thread", "turnId": turn}
                if turn == "partial":
                    tracker.record_event({"method": "item/completed", "params": {
                        **ids, "item": {"type": "agentMessage", "text": "looks complete"},
                    }})
                tracker.record_event({"method": "turn/completed", "params": ids})
                if turn == "partial":
                    self.assertEqual("looks complete", self.status(turn)["finalReport"]["text"])
                elif turn == "kb":
                    self.assertEqual("no_session_result", self.status(turn)["lastError"])
                if turn == "hook":
                    record_payload({
                        "hook_event_name": "Stop", "thread_id": "thread", "turn_id": turn, "cwd": str(self.root),
                        "error": "runtime failed", "last_assistant_message": "partial",
                    }, state_db=self.config.state_db_path)
                else:
                    _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", turn,
                                   [("assistant", "partial")], status=failure)
                for _ in range(2):
                    status = self.status(turn)
                    self.assertEqual(failure, status["status"])
                    self.assertEqual(failure, status["turnStatus"]["status"])
                    self.assertNotEqual("no_session_result", status["lastError"])
                    self.assertTrue(status["sessionResult"]["produced"])
                    self.assertNotIn("finalReport", status)
                    self.assertIsNone(self.service.storage.get_operation(turn)["final_report_json"])

    def test_history_error_waits_for_live_completion_even_if_hook_arrives_first(self) -> None:
        fake = FakeAppServer(self.service.storage)
        self.service._app_server = fake
        fake.tracker.register_turn(turn_id="live", thread_id="thread", chat_id=None, project_id=None, project_path=None)
        record_payload({
            "hook_event_name": "Stop", "thread_id": "thread", "turn_id": "live", "cwd": str(self.root),
            "error": "runtime failed", "last_assistant_message": "partial",
        }, state_db=self.config.state_db_path)
        active = self.status("live")
        self.assertEqual("running", active["status"])
        self.assertNotIn("sessionResult", active)
        fake.tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turnId": "live"}})
        status = self.status("live")
        self.assertEqual("failed", status["status"])
        self.assertEqual("runtime failed", status["lastError"])
        self.assertTrue(status["sessionResult"]["produced"])
        self.assertNotIn("finalReport", status)

    def test_early_history_success_does_not_hide_failed_secondary_history(self) -> None:
        tracker = TurnTracker(self.service.storage, hook_history_enabled=False)
        tracker.register_turn(turn_id="both", thread_id="thread", chat_id=None, project_id=None, project_path=None)
        record_payload({
            "hook_event_name": "Stop", "thread_id": "thread", "turn_id": "both", "cwd": str(self.root),
            "last_assistant_message": "partial output",
        }, state_db=self.config.state_db_path)
        _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "both",
                       [("assistant", "more partial output")], status="aborted")
        status = self.status("both")
        self.assertEqual("aborted", status["status"])
        self.assertTrue(status["sessionResult"]["produced"])
        self.assertNotIn("finalReport", status)

    def test_registration_never_reassigns_or_erases_an_early_hook_failure(self) -> None:
        tracker = TurnTracker(self.service.storage)
        for turn, thread, expected in (("own", "thread", "failed"), ("other", "foreign", "completed")):
            with self.subTest(turn=turn):
                record_payload({
                    "hook_event_name": "Stop", "thread_id": thread, "turn_id": turn, "cwd": str(self.root),
                    "error": "runtime failed", "last_assistant_message": "partial",
                }, state_db=self.config.state_db_path)
                tracker.register_turn(turn_id=turn, thread_id="thread", chat_id=None, project_id=None, project_path=None)
                tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turn": {
                    "id": turn, "items": [{"type": "agentMessage", "text": "result"}],
                }}})
                self.assertEqual(expected, self.status(turn)["status"])
                self.assertEqual(thread, self.service.storage.get_hook_turn(turn)["thread_id"])

    def test_live_settlement_and_storage_only_poll_agree(self) -> None:
        fake = FakeAppServer(self.service.storage)
        self.service._app_server = fake
        for turn, item, source in (
            ("text", {"type": "agentMessage", "text": '{"status":"failed","summary":"not a contract"}'}, "assistant"),
            ("tool", {"type": "commandExecution", "exitCode": 0, "aggregatedOutput": "output"}, "tool"),
            ("plan", {"type": "plan", "text": " " * 502 + "actual plan"}, "plan"),
            ("artifact", {"type": "fileChange", "changes": [{"path": "file.txt"}]}, "artifact"),
            ("blank", {"type": "agentMessage", "text": " " * 501}, None),
            ("no-output", {"type": "userMessage", "text": "prompt"}, None),
        ):
            with self.subTest(turn=turn):
                self.service._app_server = fake
                fake.tracker.register_turn(turn_id=turn, thread_id="thread", chat_id=None, project_id=None, project_path=None)
                ids = {"threadId": "thread", "turnId": turn}
                fake.tracker.record_event({"method": "item/completed", "params": {**ids, "item": item}})
                active = self.status(turn)
                self.assertEqual("running", active["status"])
                self.assertNotIn("sessionResult", active)
                fake.tracker.record_event({"method": "turn/completed", "params": ids})
                live = self.status(turn)
                self.service._app_server = None
                persisted = self.status(turn)
                for status in (live, persisted):
                    self.assertEqual("completed" if source else "failed", status["status"])
                    self.assertEqual(status["status"], status["turnStatus"]["status"])
                    self.assertEqual({"produced": bool(source), "source": source}, status["sessionResult"])
                    self.assertEqual(None if source else "no_session_result", status["lastError"])
                    self.assertFalse(status["pollRecommended"])
                    if source != "assistant":
                        self.assertNotIn("finalReport", status)
                    if source:
                        action = {"assistant": "read_final_report", "plan": "read_plan_artifact"}.get(source, "inspect_session_result")
                        self.assertEqual(action, status["nextRecommendedAction"])
                self.assertEqual(persisted["status"], self.service.storage.get_operation(turn)["status"])

    def test_empty_settlement_cannot_be_reused_as_successful_historical_work(self) -> None:
        tracker = TurnTracker(self.service.storage)
        tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turnId": "empty"}})
        self.service._create_prompt_submission(
            project_id="project", project_path_key="work", operation_type="start_chat",
            message="do it", normalized_prompt="do it", normalized_hash="same", operation_id="empty",
            thread_id="thread", turn_id="empty", status="running",
        )
        for poll in (False, True):
            if poll:
                result = self.status("empty")
                self.assertEqual("failed", result["dedupState"]["status"])
            duplicate = self.service._find_prompt_duplicate(
                project_path_key="work", normalized_prompt="do it", normalized_hash="same", allow_historical_continuation=True,
            )
            self.assertIsNone(duplicate)

    def test_explicit_error_and_interrupt_override_partial_output(self) -> None:
        tracker = TurnTracker(self.service.storage)
        for state, method, params in (
            ("failed", "turn/completed", {"turn": {"error": {"message": "launch failed"}}}),
            ("interrupted", "turn/completed", {"status": "interrupted"}),
            ("aborted", "turn/aborted", {}),
        ):
            with self.subTest(status=state):
                ids = {"threadId": "thread", "turnId": state}
                tracker.record_event({"method": "item/completed", "params": {
                    **ids, "item": {"type": "agentMessage", "text": "partial"},
                }})
                tracker.record_event({"method": method, "params": {**ids, **params}})
                result = self.status(state)
                self.assertEqual(state, result["status"])
                self.assertTrue(result["sessionResult"]["produced"])
                self.assertNotIn("finalReport", result)
                if state == "failed":
                    self.assertEqual("launch failed", result["lastError"])

    def test_recovery_combines_only_same_attempt_evidence_without_overriding_live_activity(self) -> None:
        fake = FakeAppServer(self.service.storage)
        self.service._app_server = fake
        fake.tracker.register_turn(turn_id="real", thread_id="thread", chat_id=None, project_id=None, project_path=None)
        fake.tracker.record_event({"method": "item/completed", "params": {
            "threadId": "thread", "turnId": "real", "item": {"type": "commandExecution", "aggregatedOutput": "ok"},
        }})
        _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "real", [("user", "prompt")])
        self.assertEqual("running", self.status("real")["status"])
        self.service._app_server = None
        recovered = self.status("real")
        self.assertTrue(recovered["reconciliationState"]["terminalEvidenceRecovered"])
        self.assertEqual("completed", recovered["status"])
        self.assertEqual("tool", recovered["sessionResult"]["source"])
        self.assertEqual("tool", self.status("real")["sessionResult"]["source"])

    def test_runtime_error_is_not_overridden_by_late_completion(self) -> None:
        tracker = TurnTracker(self.service.storage)
        ids = {"threadId": "thread", "turnId": "terminal"}
        tracker.record_event({"method": "turn/error", "params": {**ids, "error": "runtime disconnected"}})
        tracker.record_event({"method": "turn/completed", "params": {**ids, "turn": {
            "id": "terminal", "items": [{"type": "agentMessage", "text": "partial result"}],
        }}})
        status = self.status("terminal")
        self.assertEqual("failed", status["status"])
        self.assertEqual("runtime disconnected", status["lastError"])

    def test_failed_operation_cannot_become_a_successful_workflow_on_late_output(self) -> None:
        tracker = TurnTracker(self.service.storage)
        now = "2026-05-25T00:00:00Z"
        for stage, failure in (("plan", "failed"), ("execution", "interrupted"), ("review", "aborted")):
            with self.subTest(stage=stage):
                tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turn": {
                    "id": stage, "items": [{"type": "agentMessage", "text": "late output"}],
                }}})
                self.service.storage.create_operation({
                    **_storage_operation_row(stage, status=failure, thread_id="thread", turn_id=stage),
                    "last_error": "runtime stopped", "completed_at": now,
                })
                self.service.storage.create_workflow({
                    "workflow_id": stage, "client_request_id": stage, "project_id": "p", "thread_id": "thread",
                    "workflow_kind": "code_review" if stage == "review" else "plan_then_execute",
                    "plan_turn_id": "planning", f"{stage}_turn_id": stage, f"{stage}_operation_id": stage,
                    "phase": "running", "status": "running", "created_at": now, "updated_at": now,
                    "latest_report_hash": "cached",
                })
                workflow = self.service.codex_get_workflow_status({"workflow_id": stage})
                self.assertEqual("failed", workflow["phase"])
                self.assertEqual(failure, workflow["status"])
                self.assertEqual("runtime stopped", workflow["lastError"])
                self.assertFalse(workflow["pollRecommended"])
                self.assertIsNone(workflow["finalReport"])
                self.assertIsNone(workflow["latestReportHash"])
                self.assertEqual("inspect_diagnostics", workflow[stage + "Operation"]["nextRecommendedAction"])

    def test_transcript_replay_preserves_explicit_runtime_failure(self) -> None:
        tracker = TurnTracker(self.service.storage)
        tracker.record_event({"method": "turn/error", "params": {
            "threadId": "thread", "turnId": "failed", "error": "runtime stopped",
        }})
        path = self.root / "rollout.jsonl"
        rows = [
            {"type": "session_meta", "payload": {"id": "thread", "cwd": str(self.root)}},
            {"type": "event_msg", "timestamp": "2026-05-25T00:01:00Z", "payload": {
                "turn_id": "failed", "type": "task_complete", "last_agent_message": "partial output",
            }},
        ]
        path.write_text("\n".join(map(json.dumps, rows)), encoding="utf-8")
        import_transcript_to_tracking(self.service.storage, path)
        result = self.status("failed")
        self.assertEqual("failed", result["status"])
        self.assertEqual("runtime stopped", result["lastError"])
        self.assertNotIn("finalReport", result)

    def test_recovery_can_combine_output_with_a_separate_terminal_record(self) -> None:
        tracker = TurnTracker(self.service.storage, hook_history_enabled=False)
        tracker.record_event({"method": "item/completed", "params": {
            "threadId": "thread", "turnId": "combined", "item": {"type": "agentMessage", "text": "answer"},
        }})
        _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "combined", [("user", "prompt")])
        tracker.mark_pending_interaction("item/tool/requestUserInput", {"threadId": "thread", "turnId": "combined"})
        waiting = self.status("combined")
        self.assertEqual("waiting_for_user_input", waiting["status"])
        self.assertNotIn("sessionResult", waiting)
        tracker.mark_interaction_resolved("item/tool/requestUserInput", {"threadId": "thread", "turnId": "combined"})
        for _ in range(2):
            recovered = self.status("combined")
            self.assertEqual("completed", recovered["status"])
            self.assertEqual("assistant", recovered["sessionResult"]["source"])
            self.assertEqual("answer", recovered["finalReport"]["text"])

    def test_late_same_attempt_history_recovers_a_previously_empty_settlement(self) -> None:
        tracker = TurnTracker(self.service.storage, hook_history_enabled=False)
        tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turnId": "late"}})
        self.assertEqual("no_session_result", self.status("late")["lastError"])
        _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "late", [("assistant", "delivered")])
        recovered = self.status("late")
        self.assertEqual("completed", recovered["status"])
        self.assertIsNone(recovered["lastError"])
        self.assertEqual("delivered", self.service.storage.get_tracked_turn("late")["final_message"])
        self.assertEqual("delivered", recovered["finalReport"]["text"])

    def test_malformed_or_excessively_nested_report_cannot_change_delivery(self) -> None:
        tracker = TurnTracker(self.service.storage)
        for turn, text in {
            "number": '{"number":' + "9" * 5000 + "}",
            "deep": '{"nested":' + "[" * 600 + "1" + "]" * 600 + "}",
            "overflow": '{"value":1e400}',
            "surrogate": r'{"text":"\ud800"}',
        }.items():
            with self.subTest(turn=turn):
                tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turn": {
                    "id": turn, "items": [{"type": "agentMessage", "text": text}],
                }}})
                self.status(turn)
                output = self.service.codex_get_operation_status({"operation_id": turn, "message_max_chars": 8000})
                self.assertEqual("completed", output["status"])
                self.assertEqual(text, output["finalReport"]["text"])
                self.assertIsNone(output["finalReport"]["structured"])
                json.dumps(output, allow_nan=False).encode("utf-8")

    def test_small_poll_budget_does_not_overwrite_full_delivery_or_leak_structured_tail(self) -> None:
        tracker = TurnTracker(self.service.storage)
        text = json.dumps({"summary": "x" * 900 + "private tail"})
        tracker.record_event({"method": "turn/completed", "params": {"threadId": "thread", "turn": {
            "id": "long", "items": [{"type": "agentMessage", "text": text}],
        }}})
        preview = self.status("long")
        self.assertEqual("completed", preview["status"])
        self.assertNotIn("private tail", json.dumps(preview))
        self.assertTrue(preview["finalReport"]["truncated"])
        self.assertEqual(len(text), preview["finalReport"]["originalChars"])
        self.assertEqual(text, json.loads(self.service.storage.get_operation("long")["final_report_json"])["text"])
        full = self.service.codex_get_operation_status({"operation_id": "long", "message_max_chars": 2000})
        self.assertEqual(preview["latestReportHash"], full["latestReportHash"])
        self.assertEqual(json.loads(text), full["finalReport"]["structured"])

    def test_recovery_does_not_store_a_status_preview_as_the_result(self) -> None:
        tracker = TurnTracker(self.service.storage)
        tracker.register_turn(turn_id="long", thread_id="thread", chat_id=None, project_id=None, project_path=None)
        answer = "x" * 800 + "The end"
        _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "long", [("assistant", answer)])
        preview = self.status("long")
        self.assertEqual("completed", preview["status"])
        self.assertNotIn("The end", json.dumps(preview))
        self.assertEqual(answer, self.service.storage.get_tracked_turn("long")["final_message"])
        full = self.service.codex_get_operation_status({"operation_id": "long", "message_max_chars": 2000})
        self.assertEqual(answer, full["finalReport"]["text"])

    def test_history_only_result_is_independent_of_the_first_poll_size(self) -> None:
        answer = "x" * 800 + "The end"
        _write_kb_turn(self.config.kb_history_projects_root, self.root, "thread", "long", [("assistant", answer)])
        preview = self.status("long")
        self.assertTrue(preview["finalReport"]["truncated"])
        self.assertNotIn("The end", json.dumps(preview))
        self.assertEqual(len(answer), preview["finalReport"]["originalChars"])
        full = self.service.codex_get_operation_status({"operation_id": "long", "message_max_chars": 2000})
        self.assertEqual(preview["latestReportHash"], full["latestReportHash"])
        self.assertEqual(answer, full["finalReport"]["text"])

    def test_workflow_does_not_use_stale_reports_or_promote_failed_plan(self) -> None:
        tracker = TurnTracker(self.service.storage)
        for turn in ("error", "execution", "tool"):
            ids = {"threadId": "thread", "turnId": turn}
            if turn == "error":
                tracker.record_event({"method": "item/completed", "params": {
                    **ids, "item": {"type": "plan", "text": "<proposed_plan>Implement the request.</proposed_plan>"},
                }})
                tracker.record_event({"method": "turn/error", "params": {**ids, "error": "runtime disconnected"}})
            else:
                if turn == "tool":
                    tracker.record_event({"method": "item/completed", "params": {
                        **ids, "item": {"type": "commandExecution", "aggregatedOutput": "done"},
                    }})
                tracker.record_event({"method": "turn/completed", "params": ids})
            now = "2026-05-25T00:00:00Z"
            self.service.storage.create_workflow({
                "workflow_id": turn, "client_request_id": turn, "project_id": "p", "thread_id": "thread",
                "plan_turn_id": "error", "execution_turn_id": turn if turn != "error" else None,
                "phase": "executing", "status": "executing", "created_at": now, "updated_at": now,
                "final_report_json": '{"turnId":"previous","threadId":"thread","text":"old report"}',
            })
        error = self.service.codex_get_workflow_status({"workflow_id": "error"})
        self.assertEqual("failed", error["phase"])
        self.assertEqual("runtime disconnected", error["lastError"])
        empty = self.service.codex_get_workflow_status({"workflow_id": "execution"})
        self.assertEqual("failed", empty["status"])
        self.assertEqual("no_session_result", empty["lastError"])
        self.assertIsNone(empty["finalReport"])
        tool = self.service.codex_get_workflow_status({"workflow_id": "tool"})
        self.assertEqual("completed", tool["phase"])
        self.assertIsNone(tool["finalReport"])
        self.assertEqual("inspect_session_result", tool["nextRecommendedAction"])

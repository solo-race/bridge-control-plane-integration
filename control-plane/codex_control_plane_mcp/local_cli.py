"""Local delegation actions. No transport, server config or registry is involved."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import signal
import sqlite3
import subprocess
import sys
import time
from contextlib import closing, contextmanager, nullcontext, suppress
from pathlib import Path
from typing import Any, Iterator

from .catalog import now_iso, project_id_for_path
from .errors import CodexMcpError, invalid_argument, state_busy, timeout
from .local_workspace import local_config
from .pending_interactions import build_response_for_answer
from .statuses import OPERATION_STARTABLE_STATUSES, OPERATION_TERMINAL_STATUSES
from .tools import ToolService
from .worker import CentralWorker

MAX_CHARS = 200_000
DEFAULT_TIMEOUT = 7200


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise invalid_argument(message)


def _parse_args(argv: list[str] | None) -> argparse.Namespace:
    parser = _Parser(prog="gpt-repo delegate", description="Delegate in the current Git worktree. No MCP registration required.")
    actions = parser.add_subparsers(dest="action", required=True)
    for name, help_text in (
        ("run", "run a task in the foreground, without a worker"),
        ("submit", "queue a task for this worktree's delegate worker"),
    ):
        command = actions.add_parser(name, help=help_text, allow_abbrev=False)
        command.add_argument("prompt", nargs="?", help="prompt; omit or use - for stdin")
        command.add_argument("--runner", choices=("codex_app_server", "pi_rpc"), default="codex_app_server",
                              help="Codex (default) or native Pi tools (not sandboxed by Codex)")
        command.add_argument("--model", help="Codex model")
        command.add_argument("--reasoning-effort", help="Codex reasoning effort")
        command.add_argument("--sandbox", choices=("read-only", "workspace-write", "danger-full-access"),
                              help="Codex only; default read-only")
        command.add_argument("--provider", help="Pi provider; supply with --model-id")
        command.add_argument("--model-id", help="Pi model; supply with --provider")
        command.add_argument("--thinking-level", help="Pi thinking level")
        if name == "run":
            command.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="foreground deadline in seconds")
        else:
            command.add_argument("--timeout", type=int, help="Pi execution deadline in seconds")
    listing = actions.add_parser("list", help="list recent workspace operations")
    listing.add_argument("--limit", type=int, default=20)
    for name, help_text in (
        ("status", "inspect an operation"),
        ("wait", "wait for settlement; does not start or stop work"),
        ("cancel", "cancel a queued task or interrupt its live turn"),
        ("steer", "queue a message for the current Codex turn"),
        ("pending", "show pending input and approval requests"),
    ):
        command = actions.add_parser(name, help=help_text, allow_abbrev=False)
        command.add_argument("operation_id", nargs="?" if name == "pending" else None)
        if name == "wait":
            command.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="wait deadline in seconds")
        if name == "steer":
            command.add_argument("message", nargs="?", help="steering message; omit or use - for stdin")
    reply = actions.add_parser("reply", help="answer a pending interaction")
    reply.add_argument("interaction_id")
    reply.add_argument("answer", nargs="?", help='JSON, e.g. {"decision":"decline"}; omit or use - for stdin')
    actions.add_parser("worker", help="serve this worktree's queue until stopped")
    args = parser.parse_args(argv)
    if getattr(args, "timeout", None) is not None:
        if args.timeout < 1:
            raise invalid_argument("--timeout must be a positive number of seconds.")
        if args.action == "submit" and args.runner != "pi_rpc":
            raise invalid_argument("Only Pi submissions use an execution timeout.")
    if not 1 <= getattr(args, "limit", 1) <= 200:
        raise invalid_argument("--limit must be between 1 and 200.")
    return args


def _text(value: str | None) -> str:
    if value in (None, "-"):
        if sys.stdin.isatty():
            raise invalid_argument("Provide a prompt or answer as an argument or via stdin.")
        value = sys.stdin.read(MAX_CHARS + 1)
    if not value.strip() or len(value) > MAX_CHARS:
        raise invalid_argument(f"Input must be nonblank and at most {MAX_CHARS} characters.")
    return value


def _submit(service: ToolService, args: argparse.Namespace) -> dict[str, Any]:
    root = str(service.config.projects_root)
    options = ("model", "reasoning_effort", "sandbox", "provider", "model_id", "thinking_level")
    return service.codex_submit_task({
        "operation_type": "start_chat",
        "project_id": project_id_for_path(root),
        "cwd": root,
        "message": _text(args.prompt),
        "runner": args.runner,
        **{key: getattr(args, key) for key in options if getattr(args, key) is not None},
        **({"timeout_seconds": args.timeout or DEFAULT_TIMEOUT} if args.runner == "pi_rpc" else {}),
    })


def _status(service: ToolService, operation_id: str) -> dict[str, Any]:
    return service.codex_get_operation_status({"operation_id": operation_id, "message_max_chars": MAX_CHARS})


def _summary(status: dict[str, Any]) -> dict[str, Any]:
    # The service owns settlement. Never infer success from the report or its wording.
    report = status.get("finalReport") or {}
    if not report and (status.get("sessionResult") or {}).get("source") == "plan":
        report = (status.get("turnStatus") or {}).get("latestPlan") or {}
    return {
        "ok": True,
        "runner": status.get("runner", "codex_app_server"),
        "promptDisposition": (status.get("runnerState") or {}).get("promptDisposition"),
        **{key: status.get(key) for key in (
            "operationId", "operationType", "projectId", "threadId", "turnId", "status",
            "createdAt", "completedAt", "lastError", "sessionResult",
        )},
        "result": report.get("text"),
        "truncated": bool(report.get("truncated")),
        "pendingInteractions": status.get("pendingInteractions") or [],
    }


@contextmanager
def _execution_owner(path: Path) -> Iterator[bool]:
    # Only the app-server owner can answer a live interaction. Serialize owners,
    # not readers/submitters; SQLite releases this lock on process exit, too.
    with closing(sqlite3.connect(path.with_name("executor.sqlite3"), timeout=0)) as lock:
        try:
            lock.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError as exc:
            if exc.sqlite_errorcode != sqlite3.SQLITE_BUSY:
                raise
            yield False
        else:
            yield True


async def _foreground_tick(worker: CentralWorker, operation_id: str) -> None:
    # A foreground invocation must not drain or terminate unrelated queued work.
    service = worker.service
    row = service.storage.get_operation(operation_id)
    if row["status"] in OPERATION_STARTABLE_STATUSES:
        service._schedule_operation_if_needed(row)
    elif row["turn_id"]:
        for control in service.storage.list_startable_operations(now=now_iso()):
            if (control["operation_type"] == "steer_turn" and control["thread_id"] == row["thread_id"]
                    and control["turn_id"] == row["turn_id"]):
                service._schedule_operation_if_needed(control)
    await worker._process_worker_commands()


async def _wait(
    service: ToolService, operation_id: str, seconds: int, *, foreground: bool = False,
) -> tuple[int, dict[str, Any]]:
    deadline = time.monotonic() + seconds
    worker = CentralWorker(service) if foreground else None
    while True:
        status = _status(service, operation_id)
        if status["status"] in OPERATION_TERMINAL_STATUSES:
            ok = status["status"] == "completed"
            return (0 if ok else 1), {**_summary(status), "ok": ok}
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return 124, {
                **_summary(status), "ok": False,
                **timeout("Timed out waiting for local delegation.", operationId=operation_id).to_dict(),
            }
        if worker:
            await _foreground_tick(worker, operation_id)
        await asyncio.sleep(min(remaining, 0.25))


async def _run(service: ToolService, args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    operation_id = _submit(service, args)["operationId"]
    print(f"Local operation: {operation_id}", file=sys.stderr, flush=True)
    try:
        code, result = await _wait(service, operation_id, args.timeout, foreground=True)
    finally:
        # Cancel first: normal worker shutdown requeues unaccepted requests.
        # A stopped foreground prompt must never be replayed by a later worker.
        task = service._operation_tasks.get(operation_id)
        if task and not task.done():
            task.cancel()
            with suppress(asyncio.CancelledError):
                await task
        row = service.storage.get_operation(operation_id)
        if row["status"] not in OPERATION_TERMINAL_STATUSES:
            now = now_iso()
            reason = "Foreground delegation stopped before settlement."
            if row["turn_id"] and service._app_server:
                service._app_server.tracker.mark_turn_interrupted(row["turn_id"], reason=reason)
            service.storage.update_operation(
                operation_id, status="interrupted", phase="interrupted", updated_at=now, completed_at=now,
                last_error=reason,
            )
            service.storage.update_prompt_submission_by_operation(operation_id, status="interrupted", updated_at=now)
    if code == 124:
        result = {**result, **_summary(_status(service, operation_id)), "ok": False}
    return code, result


async def _send_control(service: ToolService, action: str, params: dict[str, Any]) -> dict[str, Any]:
    # Dispatch through the existing durable control lane to the live process.
    with _execution_owner(service.config.state_db_path) as available:
        if available:
            raise state_busy("No local executor owns this worktree.")
    receipt = await service.call(action, params)
    if "commandId" not in receipt:
        raise CodexMcpError("LOCAL_CONTROL_FAILED", "Could not queue the requested control action.")
    command_id = receipt["commandId"]
    deadline = time.monotonic() + 35
    while True:
        command = service.codex_get_worker_command_status({"command_id": command_id})
        if command["status"] == "completed":
            return {"ok": True, "commandId": command_id, "status": "completed"}
        if command["status"] not in {"running", "queued"}:
            raise CodexMcpError("LOCAL_CONTROL_FAILED", command.get("lastError") or "Control failed.", {"commandId": command_id})
        if time.monotonic() >= deadline:
            raise timeout("Timed out waiting for the local executor.", commandId=command_id)
        await asyncio.sleep(0.1)


async def _reply(service: ToolService, args: argparse.Namespace) -> dict[str, Any]:
    answer = json.loads(_text(args.answer))
    fields = {"decision", "decision_payload", "answers", "action", "content", "permissions", "scope", "strict_auto_review"}
    if not isinstance(answer, dict) or not answer or answer.keys() - fields:
        raise invalid_argument("Expected a JSON answer object using the fields shown by pending.")
    row = service.storage.get_pending_interaction(args.interaction_id)
    if not row or row["status"] != "pending":
        raise invalid_argument("No matching pending interaction in this worktree.")
    build_response_for_answer(row["method"], json.loads(row["params_json"]), answer)
    receipt = await _send_control(service, "codex_answer_pending_interaction", {"interaction_id": args.interaction_id, **answer})
    return {**receipt, "interactionId": args.interaction_id, "answered": True}


async def _control_task(service: ToolService, args: argparse.Namespace) -> dict[str, Any]:
    status = _status(service, args.operation_id)
    if status["operationType"] != "start_chat" or status["status"] in OPERATION_TERMINAL_STATUSES:
        raise invalid_argument("Expected a nonterminal task operation in this worktree.")
    if args.action == "cancel" and status["status"] == "queued":
        # This store update is conditional on queued + unleased for either runner.
        if service.storage.cancel_queued_operation(args.operation_id, now=now_iso()):
            return {**_summary(_status(service, args.operation_id)), "interrupted": True}
        status = _status(service, args.operation_id)
    if not status.get("turnId") or not status.get("threadId"):
        raise state_busy("The task has not acquired a turn yet. Retry after startup.")
    if args.action == "steer":
        if status.get("runner") == "pi_rpc":
            raise invalid_argument("Steering is only supported for Codex turns.")
        return _summary(service.codex_submit_task({
            "operation_type": "steer_turn", "thread_id": status["threadId"],
            "expected_turn_id": status["turnId"], "message": _text(args.message),
        }))
    receipt = await _send_control(service, "codex_interrupt_turn", {
        "operation_id": args.operation_id, "turn_id": status["turnId"], "thread_id": status["threadId"],
    })
    observed = _summary(_status(service, args.operation_id))
    return {**receipt, **observed, "interrupted": observed["status"] == "interrupted"}


async def _dispatch(service: ToolService, args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    if args.action == "run":
        return await _run(service, args)
    if args.action == "submit":
        return 0, _summary(_submit(service, args))
    if args.action == "wait":
        return await _wait(service, args.operation_id, args.timeout)
    if args.action == "status":
        return 0, _summary(_status(service, args.operation_id))
    if args.action == "list":
        operations = []
        for row in service.storage.list_operations(limit=args.limit):
            status = _status(service, row["operation_id"])
            operations.append({key: status[key] for key in ("operationId", "operationType", "status", "createdAt")})
        return 0, {"ok": True, "operations": operations}
    if args.action == "pending":
        if args.operation_id and not _status(service, args.operation_id).get("turnId"):
            return 0, {"ok": True, "operationId": args.operation_id, "interactions": []}
        return 0, service.codex_list_pending_interactions({"operation_id": args.operation_id})
    if args.action == "reply":
        return 0, await _reply(service, args)
    return 0, await _control_task(service, args)


async def _execute(args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    config = local_config(execution_mode="worker" if args.action in {"run", "worker"} else "client")
    with _execution_owner(config.state_db_path) if config.execution_mode == "worker" else nullcontext(True) as acquired:
        if acquired is False:
            raise state_busy("An executor is already active in this worktree. Use submit and wait with a local worker.")
        # The Codex journal hook honors this variable ahead of its installed
        # config. Keep even globally installed hooks off the remote database.
        os.environ["CODEX_MCP_STATE_DB"] = str(config.state_db_path)
        service = ToolService(config)
        if args.action == "worker":
            await CentralWorker(service, interval_seconds=0.25).run_forever()
            return 0, {"ok": True, "status": "stopped"}
        try:
            return await _dispatch(service, args)
        finally:
            await service.close()


async def _main(args: argparse.Namespace) -> tuple[int, dict[str, Any]]:
    task = asyncio.current_task()
    with suppress(NotImplementedError):
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    return await _execute(args)


def main(argv: list[str] | None = None) -> int:
    try:
        args = _parse_args(argv)
        for key in list(os.environ):
            if key.startswith("GIT_") or key in {
                "CODEX_MCP_ALLOW_CROSS_CONFIG_RECOVERY", "CODEX_WORKSPACE_BRIDGE_CONFIG",
                "CODEX_CONTROL_PLANE_MCP_CONFIG", "GPT_REPO_CONFIG", "REPO_READER_CONFIG",
                "CODEX_PROJECTS_ROOT", "CODEX_PROJECTS_REGISTRY", "CODEX_ALLOWED_ROOTS",
                "CODEX_KB_HISTORY_PROJECTS_ROOT", "CODEX_MCP_CONFIG", "CODEX_MCP_PERMISSION_MODE",
            }:
                del os.environ[key]
        code, result = asyncio.run(_main(args))
    except CodexMcpError as exc:
        code = {"INVALID_ARGUMENT": 2, "CODEX_TIMEOUT": 124}.get(exc.code, 1)
        result = {"ok": False, **exc.to_dict()}
    except ValueError as exc:
        code, result = 2, {"ok": False, **invalid_argument(str(exc)).to_dict()}
    except (OSError, sqlite3.Error, subprocess.SubprocessError, RuntimeError) as exc:
        code, result = 1, {"ok": False, "error": {"code": "LOCAL_RUNTIME_ERROR", "message": str(exc)}}
    except KeyboardInterrupt:
        return 130
    except asyncio.CancelledError:
        return 143
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return code


if __name__ == "__main__":
    raise SystemExit(main())

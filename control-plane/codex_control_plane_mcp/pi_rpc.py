from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .session_result import NO_SESSION_RESULT, has_output, nonblank


class PiRpcError(Exception):
    pass


@dataclass(slots=True)
class PiTurnResult:
    status: str
    text: str = ""
    error: str | None = None
    settled: bool = False
    result_source: str | None = None


@dataclass(slots=True)
class _Session:
    process: asyncio.subprocess.Process | None = None
    operation_id: str | None = None
    accepted: bool = False
    cancel_requested: bool = False
    abort_pending: bool = False
    persisted: bool = False

    def send(self, command: str, request_id: str, **params: Any) -> None:
        assert self.process is not None and self.process.stdin is not None
        request = {"type": command, "id": request_id, **params}
        self.process.stdin.write((json.dumps(request, ensure_ascii=False) + "\n").encode())

    async def read(self) -> dict[str, Any]:
        assert self.process is not None and self.process.stdout is not None
        while True:
            try:
                line = await self.process.stdout.readline()
                if not line:
                    raise PiRpcError("Pi RPC closed its output before the expected response.")
                record = json.loads(line)
            except ValueError as exc:
                raise PiRpcError("Pi RPC sent invalid or oversized JSONL.") from exc
            if not isinstance(record, dict) or not isinstance(record.get("type"), str):
                raise PiRpcError("Pi RPC sent an invalid record.")
            if record["type"] != "extension_ui_request":
                return record
            method = record.get("method")
            if method in ("notify", "setStatus", "setWidget", "setTitle", "set_editor_text"):
                continue
            kind = method if method in ("select", "confirm", "input", "editor") else "unsupported request"
            raise PiRpcError(f"Pi interaction blocked ({kind}): this host cannot relay the request; no response was sent.")

    async def request(self, command: str, **params: Any) -> dict[str, Any]:
        self.send(command, command, **params)
        while True:
            record = await self.read()
            if record["type"] == "extension_error":
                raise PiRpcError(_extension_error(record))
            if record["type"] == "response":
                return _response_data(record, command=command, request_id=command)

    async def check_idle(self, path: Path) -> dict[str, Any]:
        state = await self.request("get_state")
        if (
            state.get("sessionFile") != str(path)
            or state.get("isStreaming") is not False
            or state.get("isCompacting") is not False
            or state.get("pendingMessageCount") != 0
        ):
            raise PiRpcError("Pi RPC is not bound to the requested idle session.")
        return state

    async def select(
        self, path: Path, state: dict[str, Any], *,
        provider: str | None, model_id: str | None, thinking_level: str | None,
    ) -> dict[str, str]:
        if provider is not None:
            await self.request("set_model", provider=provider, modelId=model_id)
        if thinking_level is not None:
            await self.request("set_thinking_level", level=thinking_level)
        if provider is not None or thinking_level is not None:
            # Pi acknowledges thinking changes even when it clamps the level.
            state = await self.check_idle(path)
        model = state.get("model")
        selection = {}
        if isinstance(model, dict):
            if isinstance(model.get("provider"), str) and isinstance(model.get("id"), str):
                selection.update(provider=model["provider"], modelId=model["id"])
        level = state.get("thinkingLevel")
        if isinstance(level, str):
            selection["thinkingLevel"] = level
        if provider is not None and (selection.get("provider"), selection.get("modelId")) != (provider, model_id):
            raise PiRpcError("Pi RPC state did not confirm the requested provider/model.")
        if thinking_level is not None and level != thinking_level:
            raise PiRpcError(f"Pi RPC did not apply the requested thinking level {thinking_level}.")
        return selection

    def request_abort(self) -> None:
        self.cancel_requested = True
        if self.accepted and not self.abort_pending:
            self.send("abort", f"{self.operation_id}:abort")
            self.abort_pending = True

    async def close(self) -> None:
        if self.process is None:
            return
        process = self.process
        assert process.stdin is not None and process.stdout is not None
        process.stdin.close()

        # Drain the pipe so an oversized or buffered record cannot block reap.
        async def reap() -> None:
            while await process.stdout.read(65_536):
                pass
            await process.wait()

        # EOF asks a ready Pi process to dispose its runtime. SIGTERM also lets
        # Pi clean up native tools; a hard kill is only for an unresponsive child.
        for stop in (None, process.terminate):
            if stop is not None:
                with suppress(ProcessLookupError):
                    stop()
            try:
                async with asyncio.timeout(1):
                    await reap()
                return
            except TimeoutError:
                pass
        with suppress(ProcessLookupError):
            process.kill()
        await reap()


def _extension_error(record: dict[str, Any]) -> str:
    detail = record.get("error")
    return f"Pi extension failed: {detail[:500]}" if isinstance(detail, str) and detail else "Pi extension failed."


def _has_bound_session_file(path: Path, cwd: Path) -> bool:
    try:
        with path.open("rb") as file:
            header = json.loads(file.readline().decode("utf-8"))
    except FileNotFoundError:
        return False
    except (OSError, ValueError) as exc:
        raise PiRpcError("Pi RPC could not validate the persisted session header.") from exc
    # Pi uses this cwd to construct the native runtime before get_state can be sent.
    if (
        not isinstance(header, dict) or header.get("type") != "session"
        or not isinstance(header.get("id"), str)
        or header.get("cwd") != str(cwd)
    ):
        raise PiRpcError("The persisted Pi session is not bound to the registered project cwd.")
    return True


def _response_data(record: dict[str, Any], *, command: str, request_id: str) -> dict[str, Any]:
    if record["type"] != "response" or record.get("id") != request_id or record.get("command") != command:
        raise PiRpcError(f"Pi RPC sent an unexpected response to {command}.")
    if record.get("success") is not True:
        detail = record.get("error")
        detail = f": {detail[:500]}" if isinstance(detail, str) and detail else "."
        raise PiRpcError(f"Pi RPC rejected {command}{detail}")
    data = record.get("data")
    return data if isinstance(data, dict) else {}


class PiRpcRunner:
    def __init__(self, executable: Path, state_dir: Path, *, capacity: int) -> None:
        self.executable = executable.absolute()
        self.state_dir = state_dir.resolve() / "pi-rpc"
        self.capacity = max(1, capacity)
        self._sessions: dict[str, _Session] = {}

    def session_file(self, session_id: str) -> Path:
        # Callers pass a server-generated operation UUID, never a raw client path.
        return self.state_dir / "sessions" / f"{session_id}.jsonl"

    async def run(
        self,
        *,
        session_id: str,
        operation_id: str,
        cwd: Path,
        resume: bool,
        message: str,
        timeout: int,
        on_accepted: Callable[[str], None],
        on_progress: Callable[[str], None],
        on_selection: Callable[[dict[str, str]], None],
        before_prompt: Callable[[], None],
        provider: str | None = None,
        model_id: str | None = None,
        thinking_level: str | None = None,
    ) -> PiTurnResult:
        path = self.session_file(session_id)
        session = self._sessions.get(session_id)
        if session is not None and session.operation_id is not None:
            raise PiRpcError("Another Pi turn is already active in this session.")
        evicted = None
        if session is None:
            if len(self._sessions) >= self.capacity:
                idle_id = next((key for key, value in self._sessions.items() if value.operation_id is None), None)
                if idle_id is None:
                    raise PiRpcError("All Pi RPC process slots are busy.")
                evicted = self._sessions.pop(idle_id)
            session = self._sessions[session_id] = _Session()
        session.operation_id = operation_id
        session.accepted = session.cancel_requested = session.abort_pending = False
        keep = False
        try:
            if evicted is not None:
                await evicted.close()
            async with asyncio.timeout(timeout):
                live = session.process is not None and session.process.returncode is None
                persisted = _has_bound_session_file(path, cwd)
                if resume and not persisted and (not live or session.persisted):
                    raise PiRpcError("The persisted Pi session is missing; a new session was not started.")
                if not live:
                    await self._start(session, path, cwd)
                state = await session.check_idle(path)
                if not session.cancel_requested:
                    selection = await session.select(
                        path, state, provider=provider, model_id=model_id, thinking_level=thinking_level,
                    )
                    if selection:
                        on_selection(selection)
                if session.cancel_requested:
                    result = PiTurnResult("interrupted")
                else:
                    before_prompt()
                    result = await self._turn(session, path, operation_id, message, on_accepted, on_progress)
                # Remember a saved session even if its file disappears during the turn.
                session.persisted = persisted or path.is_file()
            keep = True
            return result
        finally:
            if not keep:
                del self._sessions[session_id]
                await session.close()
            else:
                session.operation_id = None

    def interrupt(self, operation_id: str) -> bool:
        for session in self._sessions.values():
            if session.operation_id == operation_id:
                session.request_abort()
                return True
        return False

    async def close(self) -> None:
        for session in self._sessions.values():
            await session.close()
        self._sessions.clear()

    async def _start(self, session: _Session, path: Path, cwd: Path) -> None:
        self.state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        path.parent.mkdir(mode=0o700, exist_ok=True)
        session.process = await asyncio.create_subprocess_exec(
            str(self.executable),
            "--mode", "rpc",
            "--session", str(path),
            cwd=cwd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=8 * 1024 * 1024,
        )

    async def _turn(
        self,
        session: _Session,
        path: Path,
        operation_id: str,
        message: str,
        on_accepted: Callable[[str], None],
        on_progress: Callable[[str], None],
    ) -> PiTurnResult:
        assert session.process is not None and session.process.stdin is not None
        session.send("prompt", operation_id, message=message)
        await session.process.stdin.drain()
        text = preview = ""
        last_update = float("-inf")
        loop = asyncio.get_running_loop()
        # Only events emitted for this prompt are evidence. The session on
        # disk and agent_end may include earlier turns, especially on resume.
        result_source = None
        settled = False
        aborted = False
        error = None
        extension_error = None
        while not (session.accepted and settled and not session.abort_pending):
            record = await session.read()
            match record["type"]:
                case "response" if record.get("id") == f"{operation_id}:abort" and session.abort_pending:
                    _response_data(record, command="abort", request_id=f"{operation_id}:abort")
                    session.abort_pending = False
                case "response" if not session.accepted:
                    data = _response_data(record, command="prompt", request_id=operation_id)
                    disposition = data.get("disposition")
                    if disposition not in ("started", "handled"):
                        raise PiRpcError("Pi RPC did not start the requested prompt.")
                    on_accepted(disposition)
                    if disposition == "handled":
                        await session.check_idle(path)
                        if extension_error:
                            return PiTurnResult("failed", error=extension_error)
                        return PiTurnResult("completed")
                    session.accepted = True
                    if session.cancel_requested and not settled:
                        session.request_abort()
                case "response":
                    raise PiRpcError("Pi RPC sent an unexpected response during the turn.")
                case "extension_error":
                    extension_error = _extension_error(record)
                case "message_update":
                    event = record.get("assistantMessageEvent")
                    if isinstance(event, dict) and event.get("type") == "text_delta" and isinstance(event.get("delta"), str):
                        preview = (preview + event["delta"])[-2000:]
                        if loop.time() - last_update >= 0.25:
                            on_progress(preview)
                            last_update = loop.time()
                case "tool_execution_end":
                    if not record.get("isError") and has_output(record.get("result")):
                        result_source = result_source or "tool"
                case "message_end":
                    message_end = record.get("message")
                    if not isinstance(message_end, dict):
                        continue
                    if message_end.get("role") == "toolResult" and has_output(message_end):
                        result_source = result_source or "tool"
                    if message_end.get("role") != "assistant":
                        continue
                    blocks = message_end.get("content")
                    if not isinstance(blocks, list):
                        raise PiRpcError("Pi RPC sent invalid assistant content.")
                    response = "".join(
                        block["text"] for block in blocks
                        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str)
                    )
                    if nonblank(response):
                        text = response
                        result_source = "assistant"
                    stop_reason = message_end.get("stopReason")
                    if stop_reason == "error":
                        detail = message_end.get("errorMessage")
                        error = detail[:500] if nonblank(detail) else "Pi reported a model error."
                    elif stop_reason == "aborted":
                        aborted = True
                case "agent_settled":
                    if not isinstance(record.get("aborted"), bool):
                        raise PiRpcError("Pi RPC sent invalid terminal run state.")
                    settled = True
                    aborted = aborted or record["aborted"]
        if aborted:
            return PiTurnResult("interrupted", text, settled=True, result_source=result_source)
        if extension_error or error:
            return PiTurnResult("failed", text, extension_error or error, settled=True, result_source=result_source)
        if result_source is None:
            return PiTurnResult("failed", error=NO_SESSION_RESULT, settled=True)
        return PiTurnResult("completed", text, settled=True, result_source=result_source)

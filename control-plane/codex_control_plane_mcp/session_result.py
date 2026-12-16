"""Evidence of session output, distinct from lifecycle, report format and review."""

from __future__ import annotations

from typing import Any

from .statuses import TURN_COMPLETION_OBSERVED_STATUSES


NO_SESSION_RESULT = "no_session_result"


def session_result(source: str | None) -> dict[str, Any]:
    return {"produced": source is not None, "source": source}


def nonblank(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def keep_settled_turn(current: dict[str, Any] | None, incoming_status: str) -> bool:
    """A stale snapshot must not reopen a settled turn or erase a real failure."""
    if not current or not current.get("completed_at") or current["status"] not in TURN_COMPLETION_OBSERVED_STATUSES:
        return False
    return current["status"] != "completed" or incoming_status not in TURN_COMPLETION_OBSERVED_STATUSES


def has_output(value: Any) -> bool:
    """Check content, not the existence of a typed block or tool response envelope."""
    if isinstance(value, list):
        return any(has_output(part) for part in value)
    if isinstance(value, dict):
        if value.get("isError") or value.get("error"):
            return False
        if "structuredContent" in value and value["structuredContent"] not in (None, "", [], {}):
            return True
        return any(has_output(value.get(key)) for key in (
            "text", "content", "data", "blob", "resource", "uri", "imageUrl", "output",
        ))
    return nonblank(value)


def execution_output_source(item: dict[str, Any]) -> str | None:
    """Only completed tools with actual output or a recorded artifact count."""
    if (
        item.get("status") not in (None, "completed", "succeeded", "success")
        or item.get("success") is False or item.get("isError") or item.get("error")
    ):
        return None
    kind = item.get("type")
    if kind == "fileChange" and any(
        isinstance(change, dict) and nonblank(change.get("path")) for change in item.get("changes") or []
    ):
        return "artifact"
    if kind == "imageGeneration" and (nonblank(item.get("result")) or nonblank(item.get("savedPath"))):
        return "artifact"
    if kind == "commandExecution" and item.get("exitCode") in (None, 0) and (
        nonblank(item.get("aggregatedOutput")) or nonblank(item.get("output"))
    ):
        return "tool"
    if kind == "mcpToolCall" and has_output(item.get("result")):
        return "tool"
    if kind == "dynamicToolCall" and has_output(item.get("contentItems")):
        return "tool"
    return None


def assistant_text(turn: dict[str, Any]) -> str | None:
    if nonblank(turn.get("final_message")):
        return turn["final_message"]
    if nonblank(turn.get("last_assistant_message")):
        return turn["last_assistant_message"]
    return None


def tracked_result(turn: dict[str, Any], plans: list[dict[str, Any]]) -> dict[str, Any]:
    """Classify from untruncated rows, not the public status preview."""
    if assistant_text(turn):
        return session_result("assistant")
    if any(
        plan.get("thread_id") == turn["thread_id"] and plan.get("status") == "completed" and nonblank(plan.get("text"))
        for plan in plans
    ):
        return session_result("plan")
    return session_result(turn.get("result_source"))

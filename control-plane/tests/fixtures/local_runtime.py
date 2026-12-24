"""CLI and worker subprocess fixture. Implements a tiny Codex/Pi runtime, not an MCP server."""
from __future__ import annotations

import json
import os
import sys
import uuid
from pathlib import Path


def emit(**payload):
    print(json.dumps(payload), flush=True)


def finish(ids, text):
    if text is not None:
        emit(method="item/completed", params={**ids, "item": {"type": "agentMessage", "text": text}})
    emit(method="turn/completed", params={**ids, "turn": {"id": ids["turnId"], "status": "completed"}})


def codex(workspace: Path):
    ids = {}
    question_run = os.environ.get("WORKER_SMOKE_QUESTION_RUN")
    for line in sys.stdin:
        request = json.loads(line)
        method = request.get("method")
        params = request.get("params", {})
        if method == "initialize":
            emit(id=request["id"], result={"userAgent": "fixture"})
        elif method == "initialized":
            continue
        elif method == "thread/start":
            assert Path(params["cwd"]) == workspace
            ids = {"threadId": str(uuid.uuid4()), "turnId": str(uuid.uuid4())}
            emit(id=request["id"], result={"thread": {"id": ids["threadId"]}})
        elif method == "thread/name/set":
            assert params["threadId"] == ids["threadId"]
            emit(id=request["id"], result={})
        elif method == "turn/start":
            assert Path(params["cwd"]) == workspace
            assert params["threadId"] == ids["threadId"]
            prompt = params["input"][0]["text"]
            if prompt == "stall before acceptance":
                continue
            emit(id=request["id"], result={"turn": {"id": ids["turnId"]}})
            if prompt == "ask" or (question_run and f"/{question_run}/PROMPT.md" in prompt):
                emit(id="question", method="item/tool/requestUserInput", params={
                    **ids, "questions": [{"id": "q", "question": "Which file?"}],
                })
            elif prompt == "hold" or (os.environ.get("WORKER_SMOKE_STEER_RUN") and
                                      f"/{os.environ['WORKER_SMOKE_STEER_RUN']}/PROMPT.md" in prompt):
                continue
            elif prompt == "empty":
                finish(ids, None)
            elif prompt in ("artifact", "plan"):
                item = (
                    {"type": "fileChange", "changes": [{"path": "output.txt"}], "status": "completed"}
                    if prompt == "artifact" else {"type": "plan", "id": "one", "text": "Only a plan"}
                )
                emit(method="item/completed", params={**ids, "item": item})
                finish(ids, None)
            else:
                finish(ids, f"{params['sandboxPolicy']['type']}: {prompt}")
        elif method == "turn/steer":
            assert params["expectedTurnId"] == ids["turnId"]
            emit(id=request["id"], result=ids)
            finish(ids, params["input"][0]["text"])
        elif method == "turn/interrupt":
            assert params["turnId"] == ids["turnId"]
            emit(id=request["id"], result={})
        elif request["id"] == "question":
            if question_run:
                assert request["result"]["answers"] == {"q": {"answers": ["README.md"]}}
            finish(ids, request["result"]["answers"]["q"]["answers"][0])
        else:
            raise AssertionError(request)


def pi():
    path = Path(sys.argv[-1])
    assert sys.argv[1:-1] == ["--mode", "rpc", "--session"]
    assert not path.is_relative_to(Path.cwd())
    for line in sys.stdin:
        request = json.loads(line)
        if request["type"] == "get_state":
            data = {"sessionFile": str(path), "isStreaming": False, "isCompacting": False, "pendingMessageCount": 0}
        elif request["type"] == "prompt":
            data = {"disposition": "handled" if request["message"] == "handled" else "started"}
        elif request["type"] == "abort":
            data = {}
        else:
            raise AssertionError(request)
        emit(type="response", id=request["id"], command=request["type"], success=True, data=data)
        if request["type"] == "abort":
            emit(type="agent_settled", aborted=True)
        elif request["type"] == "prompt" and request["message"] != "handled":
            path.write_text(json.dumps({"type": "session", "id": path.stem, "cwd": str(Path.cwd())}) + "\n")
            if request["message"] == "hold":
                continue
            if request["message"] != "empty":
                emit(type="message_end", message={
                    "role": "assistant", "content": [{"type": "text", "text": "Pi: " + request["message"]}],
                    "stopReason": "error" if request["message"] == "failed" else "stop",
                })
            emit(type="agent_settled", aborted=False)


if __name__ == "__main__":
    assert "GIT_DIR" not in os.environ and "GIT_WORK_TREE" not in os.environ
    assert "CODEX_MCP_PERMISSION_MODE" not in os.environ
    if "WORKER_SMOKE_REPO" in os.environ:
        workspace = Path(os.environ["WORKER_SMOKE_REPO"])
        assert Path.home() == workspace.parent
        assert Path(os.environ["CODEX_WORKSPACE_BRIDGE_CONFIG"]) == workspace.parent / "bridge.json"
        if sys.argv[1:] == ["app-server"]:
            assert Path(os.environ["CODEX_MCP_STATE_DB"]).is_relative_to(
                Path.home() / ".local" / "state" / "codex-workspace" / "bridge"
            )
        assert "OPENAI_API_KEY" not in os.environ and "CODEX_API_KEY" not in os.environ
    else:
        workspace = Path.cwd()
        assert "CODEX_WORKSPACE_BRIDGE_CONFIG" not in os.environ
        assert "CODEX_PROJECTS_ROOT" not in os.environ and "CODEX_ALLOWED_ROOTS" not in os.environ
        assert Path(os.environ["CODEX_MCP_STATE_DB"]).is_relative_to(os.environ["XDG_STATE_HOME"])
    if sys.argv[1:] == ["app-server"]:
        codex(workspace)
    else:
        assert Path.cwd() == workspace
        pi()

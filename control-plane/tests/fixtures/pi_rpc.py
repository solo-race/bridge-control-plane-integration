"""Deterministic subprocess fixture for Pi's stdio protocol, with file-based test gates."""
import json
import os
import subprocess
import sys
import time
from pathlib import Path


def emit(kind, **data):
    print(json.dumps({"type": kind, **data}), flush=True)


def wait_for(gate):
    while not (root / gate).exists():
        time.sleep(0.01)


def assistant(text, **fields):
    emit("message_end", message={"role": "assistant", "content": [{"type": "text", "text": text}], **fields})


args = sys.argv[1:]
path = Path(args[args.index("--session") + 1])
root = path.parents[2]
cwd = Path.cwd()
assert args == ["--mode", "rpc", "--session", str(path)]
assert cwd == root / "Project"
assert os.environ["PI_CODING_AGENT_DIR"] == str(root / "selected-pi-agent")
model = {"provider": "fixture", "id": "default"}
thinking_level = "low"
history = []
if path.is_file():
    header, *history = path.read_text().splitlines()
    saved = json.loads(header)
    model = saved["model"]
    thinking_level = saved["thinkingLevel"]
with (root / "launches").open("a") as log:
    log.write(f"{os.getpid()}\n")


def respond(request, **data):
    emit("response", id=request["id"], command=request["type"], success=True, data=data)


def reject(request, error):
    emit("response", id=request["id"], command=request["type"], success=False, error=error)


def interaction(method):
    emit("extension_ui_request", id="ui", method=method, title="Allow command?")


if (root / "startup-approval").is_file():
    interaction("select")
bound_path = path
for line in sys.stdin:
    request = json.loads(line)
    with (root / "commands").open("a") as log:
        log.write(json.dumps(request) + "\n")
    match request["type"]:
        case "get_state":
            respond(
                request, sessionFile=str(bound_path), isStreaming=False, isCompacting=False, pendingMessageCount=0,
                model=model, thinkingLevel=thinking_level,
            )
        case "set_model":
            if request["provider"] != "fixture" or request["modelId"] not in {"chosen", "limited", "mismatch"}:
                reject(request, "Synthetic model not found")
                continue
            selected = {"provider": request["provider"], "id": request["modelId"]}
            if selected["id"] != "mismatch":
                model = selected
            respond(request, **selected)
        case "set_thinking_level":
            level = request["level"]
            if level == "max":
                reject(request, "Synthetic thinking level not supported")
                continue
            thinking_level = "medium" if model["id"] == "limited" and level == "xhigh" else level
            respond(request)
        case "prompt":
            message = request["message"]
            if message in {"handled", "handled error", "handled rebind"}:
                emit("extension_ui_request", id="info", method="setStatus", statusText="Native status")
                if message == "handled error":
                    emit("extension_error", error="Synthetic command failure")
                if message == "handled rebind":
                    bound_path = path.with_name("different-session.jsonl")
                respond(request, disposition="handled")
                continue
            respond(request, disposition="started")
            if message == "invalid":
                print("not JSON", flush=True)
                break
            if message == "approval":
                interaction("confirm")
                continue
            if message == "unknown interaction":
                interaction("futurePermission")
                continue
            if message == "provider error":
                assistant("", stopReason="error", errorMessage="Synthetic provider failure")
                emit("agent_end")
                emit("agent_settled", aborted=False)
                continue
            emit("message_update", assistantMessageEvent={"type": "text_delta", "delta": "fixture progress"})
            if message == "cancel":
                continue
            if message.startswith("receipt "):
                match message:
                    case "receipt blank":
                        assistant("  \t  ")
                    case "receipt empty":
                        emit("message_end", message={"role": "assistant", "content": []})
                    case "receipt no response":
                        emit("message_end", message={"role": "user", "content": message})
                    case "receipt ignored":
                        emit("message_end", message={"role": "assistant", "content": [
                            {"type": "thinking", "thinking": "thought"},
                            {"type": "toolCall", "name": "read"},
                        ]})
                        emit("tool_execution_end", result={"content": []}, isError=False)
                        emit("tool_execution_end", result={"content": [{"text": "Oops"}]}, isError=True)
                    case "receipt earlier":
                        assistant("Not JSON, but a result.")
                        assistant("   ")
                    case "receipt tool":
                        emit("tool_execution_end", result={"content": [{"type": "text", "text": "ok"}]}, isError=False)
                    case "receipt tool result":
                        emit("message_end", message={"role": "toolResult", "content": [{"type": "image", "data": "ok"}]})
                    case "receipt failed":
                        assistant("partial", stopReason="error", errorMessage="model failed")
                        assistant("more")
                    case "receipt aborted":
                        assistant("partial", stopReason="aborted")
                    case "receipt declared failure":
                        assistant('{"status":"failed","ok":false}')
                    case _:
                        raise AssertionError(message)
                emit("agent_end", messages=[{"role": "assistant", "content": [{"text": "old output"}]}])
                emit("agent_settled", aborted=False)
                continue
            text = None
            if message == "edit and test":
                emit("extension_ui_request", id="info", method="notify", message="Starting work")
                target = Path("sample.py")
                for tool in ("read", "edit", "bash"):
                    emit("tool_execution_start", toolName=tool)
                    if tool == "read":
                        observed = target.read_text()
                    elif tool == "edit":
                        assert observed == "VALUE = 1\n"
                        target.write_text(observed.replace("1", "2"))
                    else:
                        result = subprocess.run(
                            [sys.executable, "-B", "-m", "unittest", "-q", "test_sample"],
                            check=True, capture_output=True, text=True,
                        )
                        assert "Ran 1 test" in result.stderr
                    emit("tool_execution_end", toolName=tool, isError=False)
                text = "read VALUE = 1; changed VALUE = 2; focused test passed"
            elif message == "verify edit":
                assert history == ["edit and test"]
                text = Path("sample.py").read_text().strip()
            history.append(message)
            header = json.dumps({
                "type": "session", "id": path.stem, "cwd": str(cwd), "model": model,
                "thinkingLevel": thinking_level,
            })
            path.write_text("\n".join([header, *history]) + "\n")
            if message == "long result":
                text = "x" * 200_000 + "fixture end"
            if text is None:
                text = f"{os.getpid()}:" + "|".join(history)
            assistant(text, stopReason="stop")
            emit("agent_end")
            if message == "first":
                (root / "agent-ended").touch()
                wait_for("finish-first")
            emit("agent_settled", aborted=False)
        case "abort":
            respond(request)
            (root / "abort-received").touch()
            wait_for("finish-abort")
            emit("agent_end")
            emit("agent_settled", aborted=True)
        case _:
            raise AssertionError(request)

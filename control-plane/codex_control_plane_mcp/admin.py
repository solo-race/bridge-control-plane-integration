from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from .config import ServerConfig
from .hook_installer import doctor_hooks, install_hooks, hook_status


def main(argv: list[str] | None = None) -> int:
    bridge_path = os.environ.get("CODEX_WORKSPACE_BRIDGE_CONFIG")
    parser = argparse.ArgumentParser(description="Prepare and diagnose Codex Control Plane MCP local setup.")
    sub = parser.add_subparsers(dest="command", required=True)

    init_parser = sub.add_parser("init")
    init_parser.add_argument("--skip-hooks", action="store_true")
    init_parser.add_argument("--skip-smoke", action="store_true")

    doctor_parser = sub.add_parser("doctor")
    doctor_parser.add_argument("--skip-smoke", action="store_true")

    config_parser = sub.add_parser("print-config")
    if bridge_path is None:
        # Only the standalone administrator can supply a second project list
        # or choose a database independently of the worker.
        for command in (init_parser, config_parser):
            command.add_argument("--state-db", type=Path, default=Path("state") / "codex-mcp-state.sqlite3")
            command.add_argument("--projects-root", type=Path, default=Path.cwd())
            command.add_argument("--allowed-root", action="append", type=Path, default=None)
        doctor_parser.add_argument("--state-db", type=Path, default=None)
        for command in (init_parser, doctor_parser):
            command.add_argument("--codex-home", type=Path, default=None)

    args = parser.parse_args(argv)
    try:
        bridge_server = None
        if bridge_path is not None:
            config = ServerConfig.load()
            args.state_db = config.state_db_path
            args.codex_home = config.codex_home
            bridge_server = _bridge_server(Path(bridge_path), config)
        if args.command == "doctor":
            result = _doctor(args, bridge_server)
        else:
            server = bridge_server or _standalone_server(args)
            result = _init(args, bridge_server) if args.command == "init" else {"ok": True}
            result["mcpClientConfig"] = {"mcpServers": {"codex-control-plane-mcp": server}}
    except Exception as exc:  # noqa: BLE001 - admin CLI should report structured output.
        result = {"ok": False, "error": {"type": type(exc).__name__, "message": str(exc)}}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("ok") else 1


def _init(args: argparse.Namespace, bridge_server: dict[str, Any] | None) -> dict[str, Any]:
    state_db = args.state_db if bridge_server else _absolute_path(args.state_db)
    hook_result = {"skipped": True}
    if not args.skip_hooks:
        hook_result = install_hooks(codex_home=args.codex_home, state_db=state_db)
    smoke_result = {"skipped": True}
    if not args.skip_smoke:
        smoke_result = _protocol_smoke(state_db=state_db, bridge_server=bridge_server)
    return {
        "ok": bool(hook_result.get("ok", True)) and bool(smoke_result.get("ok", True)),
        "stateDb": str(state_db),
        "hooks": hook_result,
        "protocolSmoke": smoke_result,
    }


def _doctor(args: argparse.Namespace, bridge_server: dict[str, Any] | None) -> dict[str, Any]:
    hook_result = doctor_hooks(codex_home=args.codex_home, state_db=args.state_db)
    smoke_result = {"skipped": True}
    if not args.skip_smoke:
        smoke_result = _protocol_smoke(state_db=args.state_db, bridge_server=bridge_server)
    return {
        "ok": bool(hook_result.get("ok")) and bool(smoke_result.get("ok", True)),
        "hooks": hook_result,
        "protocolSmoke": smoke_result,
        "status": hook_status(codex_home=args.codex_home),
    }


def _standalone_server(args: argparse.Namespace) -> dict[str, Any]:
    roots = args.allowed_root or [args.projects_root]
    return {
        "command": "codex-control-plane-mcp",
        "env": {
            "CODEX_MCP_STATE_DB": str(_absolute_path(args.state_db)),
            "CODEX_PROJECTS_ROOT": str(_absolute_path(args.projects_root)),
            "CODEX_ALLOWED_ROOTS": ";".join(str(_absolute_path(path)) for path in roots),
            "PYTHONUTF8": "1",
            "PYTHONIOENCODING": "utf-8",
        },
    }


def _bridge_server(path: Path, config: ServerConfig) -> dict[str, Any]:
    # Keep the binding live: never materialize grants as a second allowlist.
    runner = json.loads(path.read_text(encoding="utf-8"))["delegation_runner"]
    executable = runner.get("control_plane", {}).get("executable")
    if executable is None:
        name = "codex-control-plane-mcp.exe" if os.name == "nt" else "codex-control-plane-mcp"
        bin_dir = Path(os.environ.get("CODEX_WORKSPACE_PLANE_BIN") or Path(sys.executable).parent)
        executable = str(bin_dir / name)
    if not Path(executable).is_absolute() or not config.codex_home.is_absolute():
        raise ValueError("Bridge requires an absolute MCP executable and Codex home.")
    env = {
        "CODEX_WORKSPACE_BRIDGE_CONFIG": str(path),
        "CODEX_MCP_EXECUTION_MODE": "client",
        "CODEX_MCP_STATE_DB": str(config.state_db_path),
        "CODEX_HOME": str(config.codex_home),
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
    }
    for key in (
        "CODEX_CONTROL_PLANE_MCP_CONFIG", "CODEX_MCP_PERMISSION_MODE", "CODEX_MCP_PI_BINARY", "CODEX_BINARY_PATH",
        "CODEX_MCP_DEFAULT_MODEL", "CODEX_MCP_DEFAULT_EFFORT", "CODEX_MCP_DEFAULT_APPROVAL_POLICY",
        "CODEX_MCP_DEFAULT_SANDBOX", "CODEX_MCP_DEFAULT_SANDBOX_POLICY",
    ):
        if key in os.environ:
            env[key] = os.environ[key]
    return {"command": executable, "env": env}


def _protocol_smoke(*, state_db: Path | None, bridge_server: dict[str, Any] | None) -> dict[str, Any]:
    env = os.environ.copy()
    if bridge_server:
        command = [bridge_server["command"]]
        env.update(bridge_server["env"])
    else:
        command = [sys.executable, "-m", "codex_control_plane_mcp.server"]
        env.setdefault("PYTHONUTF8", "1")
        env.setdefault("PYTHONIOENCODING", "utf-8")
        if state_db is not None:
            env["CODEX_MCP_STATE_DB"] = str(_absolute_path(state_db))
    request = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-01-10"}}
    process = subprocess.run(
        command,
        input=json.dumps(request, separators=(",", ":")) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=env,
        timeout=15,
        check=False,
    )
    stdout = process.stdout.strip().splitlines()
    response: dict[str, Any] = {}
    if stdout:
        response = json.loads(stdout[0])
    server_info = ((response.get("result") or {}).get("serverInfo") or {}) if isinstance(response, dict) else {}
    return {
        "ok": process.returncode == 0 and server_info.get("name") == "codex-control-plane-mcp",
        "returnCode": process.returncode,
        "serverInfo": server_info,
    }


def _absolute_path(value: Path) -> Path:
    return value.expanduser().resolve(strict=False)


if __name__ == "__main__":
    raise SystemExit(main())

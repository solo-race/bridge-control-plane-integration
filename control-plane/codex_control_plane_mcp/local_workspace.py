"""Worktree-scoped local execution, independent of all MCP registries."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

from .catalog import project_id_for_path
from .config import ServerConfig, _discover_codex_binary
from .errors import invalid_argument


def current_worktree() -> Path:
    cwd = Path.cwd().resolve()
    # A parent Git process can export GIT_DIR, GIT_WORK_TREE, config overrides, etc.
    # They must not turn a command in one checkout into a grant for another.
    result = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        env={key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
        capture_output=True,
        timeout=10,
    )
    if result.returncode or not result.stdout:
        raise invalid_argument("Run local delegation inside a Git worktree.")
    root = Path(os.fsdecode(result.stdout).removesuffix("\n")).resolve(strict=True)
    if not cwd.is_relative_to(root) or not (root / ".git").exists():
        raise invalid_argument("Git did not identify the current workspace.")
    return root


def _absolute_env(name: str) -> Path | None:
    value = os.environ.get(name)
    if not value:
        return None
    path = Path(value)
    if not path.is_absolute():
        raise invalid_argument(f"{name} must be an absolute path.")
    return path


def local_config(*, execution_mode: str = "client") -> ServerConfig:
    root = current_worktree()
    project_id = project_id_for_path(str(root))
    state_home = _absolute_env("XDG_STATE_HOME") or Path.home() / ".local" / "state"
    state = (state_home / "codex-workspace" / project_id).resolve()
    if state.is_relative_to(root):
        raise invalid_argument("Set XDG_STATE_HOME to an absolute directory outside the worktree.")
    state.mkdir(mode=0o700, parents=True, exist_ok=True)

    # Deliberately do not call ServerConfig.load: it loads remote configuration,
    # project roots and the central worker database, none of which apply here.
    home = _absolute_env("CODEX_HOME") or Path.home() / ".codex"
    config = ServerConfig(
        projects_root=root,
        projects_registry_path=state / "projects.json",
        kb_history_projects_root=state / "history",
        codex_home=home,
        sessions_dir=home / "sessions",
        archived_sessions_dir=home / "archived_sessions",
        codex_state_db=home / "state_5.sqlite",
        codex_logs_db=home / "logs_2.sqlite",
        state_db_path=state / "operations.sqlite3",
        codex_binary_path=_absolute_env("CODEX_BINARY_PATH") or _discover_codex_binary({}),
        pi_binary_path=_absolute_env("CODEX_MCP_PI_BINARY"),
        deepseek_summary_enabled=False,
        execution_mode=execution_mode,
    )
    config.bind_projects({project_id: root})
    return config

# Switch an existing installation from JSON to TOML

This is an **offline switch**. Keeping JSON is supported. Build both modules
from the same checkout. Use the service account and environment, especially
HOME/USERPROFILE, CODEX_HOME, CODEX_CONTROL_PLANE_MCP_CONFIG, CODEX_MCP_STATE_DB
and permission settings. Leave unset overrides unset. Never point the check
at a new empty database.

1. Preview from the original file. Check the reported target, state ID and
   delegated IDs against `runner list`. Preview does not write.

   ```sh
   gpt-repo config migrate --config /private/config.local.json
   ```

   The default preserves actual grants, including manually authorized write
   repositories and **excluding** unlisted ship repositories. Exact presets
   become modes; custom policies remain explicit. Optional `--grant-ship` adds
   all writable ship-like repositories (including previously revoked ones).
   Preview and apply with the same flags. Adding grants can change the worker
   fingerprint; omit this option for a format-only switch.

2. Stop new submissions. Drain queued and running tasks, including pending
   answers and controls. Verify terminal results. Disconnect clients and stop
   Bridge, then Runner, then Worker. Prevent automatic restarts. Keep the old
   config and a consistent state backup. The steering route depends on
   **realpath(config) and repo ID**. Old routes are not moved or replayed;
   changing paths mid-operation can break steering even when SQLite is unchanged.

3. Confirm shutdown explicitly. Conversion checks pending Bridge runs, live
   supervisors, saved routing conflicts, active Plane operations, pending
   interactions and queued/running Worker commands. Only dispatchable runs
   need draining; historical manifests are read-only. The final check is a
   snapshot, not a service lock. It cannot rule
   out a concurrent restart or missing service overrides in your shell.
   A stale heartbeat does not clear a live local Worker PID. Expired questions
   without deferred receipts and expired running maintenance commands whose
   owner stopped or demonstrably exited locally do not block conversion.
   These rows are not modified. Reconcile outstanding delivery receipts,
   interrupts and answers using the original installation before switching.

   ```sh
   gpt-repo config migrate --config /private/config.local.json --write --confirm-idle
   gpt-repo mcp check --config /private/config.local.toml
   gpt-repo runner list --config /private/config.local.toml
   ```

   If the database is missing, conversion fails. Recheck the service account,
   home and state overrides. Only for an installation that **never initialized**
   Plane storage, add `--allow-missing-db` to the write command. This does not
   bypass any checks on an existing database.

   The CLI publishes a sibling TOML file without replacing JSON, restarting
   services, copying databases or deleting history. Publication requires a
   filesystem supporting hard links so readers cannot see partial contents
   and another file cannot be overwritten. An equivalent target is a
   no-op. On conflict compare both files and move the conflicting target aside
   manually only after review. Keep the generated `delegation_runner.state_id`:
   it pins the original default SQLite directory digest, not a new grant.
   Explicit state paths still win. Do not reuse it across installations.

4. Pin the **same absolute TOML path** with `--config` or `GPT_REPO_CONFIG`
   on all launchers. Update MCP client environments, Windows startup scripts
   and [systemd units](../bridge/docs/SETUP.md#ubuntu-short-local-service-commands)
   including the worker's `CODEX_WORKSPACE_BRIDGE_CONFIG` and Runner's
   `--config`. Fixed unit commands can override the environment file.
   With both defaults present, implicit selection fails by design.
   For an enabled runner compare `gpt-repo plane admin print-config` locally
   before and after: the state DB, project IDs, roots and runtime settings
   should match. Do not publish this private output.

5. Start Worker, then Runner, then Bridge. Check `gpt-repo plane status`,
   historical results and worker readiness before accepting new requests.
   If the DB, grants or fingerprint differ unexpectedly, stop and investigate;
   do not initialize a replacement queue. To roll back, drain and stop again,
   review subsequent grant changes (especially revocations), restore explicit
   JSON bindings everywhere and start in the same order.

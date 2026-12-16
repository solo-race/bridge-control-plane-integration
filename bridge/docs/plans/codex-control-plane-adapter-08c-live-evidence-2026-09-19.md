# Stage 8C live evidence — 2026-09-19

This record captures the real Windows execution evidence used to close Stage 8C. It records bounded run, operation, lifecycle, and review evidence without copying raw provider logs, credentials, local account data, or private environment values.

## Environment

- Feature worktree: `feature-plane-runner`, HEAD `bfdad206969d6784ca12d63b1664ee456ea739f1` during the live series.
- Disposable repository: `gpt-repo-plane-runner-p8-live-test`, baseline HEAD `787f5fe9c05d653b064ef16d87d3504c77cc3b52`.
- Runner: GPT Repo `codex_app_server` daemon.
- Upstream: external `codex-control-plane-mcp` worker and Codex app-server.
- Worker and runner were operated independently; the runner never supervised or restarted the worker.

## Live Gate 1 — real completion and deterministic review

Run: `2026-09-19T072934Z-stage-8-live-gate-1`

The run exercised the real path:

`Web Chat -> GPT Repo Delegation v3 -> runner -> control-plane MCP -> worker -> Codex app-server -> repository edit -> RESULT.json -> repo_codex_review`.

Bring-up exposed a real submission-recovery defect: preflight `projectId` was durably written before any successful upstream operation binding existed. When the canonical project identity later changed, the legacy `operation_id=null` state failed before retrying `codex_submit_task`. The feature branch was corrected so preflight identity remains provisional until a validated operation response is atomically bound; legacy unbound state may converge only through the narrow submission-binding path.

After that correction, the same run recovered without re-dispatch and bound `operation_id=bb18d2f5-962c-4e38-ac58-7fb8ee4002ae` with `project_id=gpt-repo-plane-runner-p8-live-test` and the original stable client request identity.

The run completed with one tracked implementation change, `test.txt`, containing `STAGE8_LIVE_GATE_1=PASS` and the Stage 8 Web Chat -> local Codex smoke entry. `RESULT.json` reported `completed`; Git evidence attributed only `test.txt`; deterministic `repo_codex_review` returned `technical_readiness=passed`.

Evidence paths in the disposable repository are under `.chatgpt/codex-runs/2026-09-19T072934Z-stage-8-live-gate-1/`, including `run.json`, `runner.control-plane.json`, `runner.events.jsonl`, `runner.status.json`, and `RESULT.json`.

## Runner restart evidence

### Non-qualifying trials

- `2026-09-19T090121Z-stage-8-runner-restart-gate`: the agent treated the requested confirmation gate as a blocker and emitted a blocked RESULT instead of entering a structured waiting state. This was a harness-shape failure, not an adapter failure.
- `2026-09-19T091132Z-stage-8-runner-restart-gate-2`: the operation stayed live through the read-only hold and wrote `restart-gate-2.txt`, but runner stop happened after upstream work had effectively finished. Its RESULT also omitted the required connected-change entry, so local verification correctly ended as `blocked_verification`.
- `2026-09-19T092151Z-stage-8-runner-restart-gate-3`: bound `operation_id=264b0894-281c-4f9c-b9fa-d57202ee84c4`; runner was force-terminated. Upstream continued and produced a valid RESULT and `restart-gate-3.txt`, but a new runner did not immediately take over because the old private lease remained non-stale. This matches Stage 4A: crash/non-release takeover waits for lease staleness; PID disappearance alone does not authorize stealing ownership.

The crash-style trial is retained as an operational boundary, not as the accepted runner-restart gate.

### Accepted graceful runner stop/restart

Run: `2026-09-19T094419Z-stage-8-graceful-runner-restart-gate`

- Bound operation: `eb105d68-5fea-4559-ad9c-a947d739aa5f`.
- Original runner PID: `34460`.
- Runner was stopped with Ctrl+C while the operation remained `running`; worker stayed online.
- Supervisor durably reached `status=stopped`, `active_run_id=null`, with no warning.
- New runner process started as PID `35460`.
- New runner recovered the same run and same `operation_id`; no second submit identity appeared.
- Events retained exactly one `claimed` and one `started`.
- The same operation later reached `completed`.
- `restart-gate-4.txt` contained `STAGE8_GRACEFUL_RUNNER_RESTART=PASS` and `OPERATION_RECOVERY=CONFIRMED`.
- RESULT scope was limited to `restart-gate-4.txt`.
- `repo_codex_review` returned `technical_readiness=passed`.
- Supervisor returned to `ready`, `active_run_id=null`, `warnings=[]`, `upstream_status=healthy`.

This is the accepted Stage 8C runner/client restart evidence.

## Worker stop/restart evidence

### Worker stop while runner stayed online

Run: `2026-09-19T100153Z-stage-8-worker-restart-gate`

- Bound operation: `5cfbe2b0-b33c-4752-9a6a-9754a9532f54`.
- Runner PID `35460` stayed online.
- Operator stopped only the worker while the run was `running`.
- Operation identity stayed unchanged; no second submit and no duplicate `started` event appeared.
- Upstream observation became `unknown_after_app_server_exit`.
- Runner mapped that authoritative uncertainty to immutable local `failed`, retained the control-plane binding, and did not create the marker file or RESULT.

This matches Stage 7D. Worker/app-server disappearance is not silently reopened after restart; the terminal decision is preserved.

### Worker restart post-check

After the worker restarted, runner PID `35460` remained online and a fresh run was dispatched:

Run: `2026-09-19T100729Z-stage-8-worker-restart-recovery-check`

- New operation: `c6be9036-8437-45ce-bfdb-13467ef2274f`.
- Operation bound and ran normally through the existing runner.
- `worker-restart-postcheck.txt` contained `WORKER_RESTART_POSTCHECK=PASS` and `NEW_OPERATION=CONFIRMED`.
- Run reached `completed`.
- RESULT scope and connected-change evidence were valid.
- `repo_codex_review` returned `technical_readiness=passed`.
- Supervisor returned to `ready`, `active_run_id=null`, `warnings=[]`, `upstream_status=healthy`.

The live worker restart contract is therefore: worker loss terminates the affected operation conservatively with retained identity evidence; after operator restart, subsequent fresh operations execute normally without restarting the GPT Repo runner.

## Public-artifact inspection

Retained public artifacts inspected during the series included supervisor state, run manifests/prompts, runner status/events, control-plane bindings, RESULT files, and deterministic review output. Bounded searches over `.chatgpt/codex-runs/**` found no `CODEX_HOME`, `CODEX_MCP_STATE_DB`, `auth.json`, API-key, token, or password values. Control-plane artifacts expose bounded repository/run/client/operation/project/status identities. Raw provider logs and private control artifacts are intentionally excluded from this canonical evidence record.

## Stage 8C outcome

The live Windows evidence demonstrates:

- real end-to-end completion and deterministic review;
- same-operation recovery across a graceful runner stop/restart;
- no duplicate submission or duplicate `started` lifecycle evidence during runner recovery;
- conservative terminal preservation when the worker/app-server disappears;
- successful fresh operation execution after the operator restarts the worker;
- retained evidence for non-qualifying and crash-style trials rather than rewriting history.

Known follow-up outside the Stage 8C acceptance decision: `repo_agent_runs` repeatedly reported `AGENT_RUN_RUNTIME_INVALID` with `active_runtime_ms=0` for these live runs. It did not block lifecycle completion or deterministic review, but it should be resolved or explicitly documented before Stage 8E operational closure.

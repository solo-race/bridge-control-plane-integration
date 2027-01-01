# Tools And Workflows

GPT Repo MCP exposes 59 focused tools to ChatGPT. You normally do
not need to call them by name. Describe the outcome you want, and ChatGPT uses
the connector's instructions and tool descriptions to choose an appropriate
workflow.

This guide explains what the tools enable, when ChatGPT uses them, which calls
have local or remote side effects, and where the safety boundaries are. For exact machine
schemas, inspect the connected server through ChatGPT Developer Mode or the
[MCP Inspector](#inspect-exact-schemas).

## Start With The Outcome

Ask for repository work in normal language:

```text
Understand how authentication works and identify the files that would change
if session expiry became configurable.
```

```text
Implement CSV export, update the tests and documentation, run the approved
checks, and review the final diff.
```

```text
Review the current changes and prepare one local commit if they are ready. Do
not push or deploy anything.
```

ChatGPT may use several tools to complete one request. A code question can stop
after reading. An implementation can continue through editing, validation,
review, and an approved local commit.

## The Normal Development Path

| Stage | What ChatGPT does | Common tools |
| --- | --- | --- |
| Understand | Builds a project overview, searches, and reads relevant files | `repo_project_brief`, `repo_search`, `repo_fetch_file`, `repo_read_many` |
| Change | Applies one focused edit or a coherent multi-file change | `repo_write_file`, `repo_write_changes` |
| Validate | Runs a repository-approved check | `repo_validate` |
| Review | Examines Git state, the real diff, and validation evidence | `repo_git_review` |
| Finish | Creates one reviewed local commit | `repo_write_stage_commit` |
| Sync on request | Fetches branches, pulls changes, or publishes HEAD or a local branch to one named branch | `repo_git_fetch`, `repo_git_pull`, `repo_git_push` |
| Recover | Reverses only the reviewed affected paths | `repo_write_recover` |

Specialist tools for code indexing, transactional patchsets, work continuity,
granular Git operations, or externally executed agent work are available when
the task genuinely needs them. They are not required ceremony for ordinary
repository work.

## Permission And Approval

| Tool behavior | Typical permission | What happens |
| --- | --- | --- |
| Read-only | `read`, `write`, or `ship` | Reads bounded repository or Git evidence without changing local state |
| Service diagnostics | Explicit host-wide opt-in | Reads bounded, redacted logs for Bridge, Runner, or Worker |
| File or local-note write | `write` or `ship` | Changes approved files or creates approved local working metadata |
| Validation or local Git mutation | `ship` | Runs an approved profile, recovers paths, stages files, or creates a local commit |
| Git remote action | `ship` | Contacts a configured remote using Git/gh credentials; pushes also check `git_push_mode` |
| Optional code indexing | Explicit approval and configured provider | Starts or checks bounded indexing for the approved repository |

The ChatGPT host may present an approval prompt for calls with side effects.
Host approval does not replace server policy: the server rechecks the
applicable requirements for each tool before acting.

No tool provides arbitrary shell execution, unrestricted filesystem access,
automatic push, automatic deployment, blind force push, or branch deletion.

## Tool Groups

| Goal | Tools | Count |
| --- | --- | ---: |
| Access and policy | Repository discovery and effective-policy explanation | 2 |
| Understand and plan | Tree, search, reads, context, indexing, briefs, inventory, decisions, and planning | 14 |
| Edit and continue | Direct writes, work sessions, handoffs, and latest-write evidence | 8 |
| Validate and review | Approved checks, diagnosis, service logs, semantic review, and Git evidence | 9 |
| Sync Git | Fetch, pull, push, and tracked transfers | 5 |
| Complete or recover | Local Git completion, recovery, cleanup, and operation history | 8 |
| Transactional patchsets | Prepare, apply, review, and roll back a bounded change set | 4 |
| External-agent coordination | Prepare tasks, inspect results and control receipts, answer questions, steer a supported turn or cancel Codex or Pi | 8 |

## Access And Policy

### `repo_list_roots`

**Read-only.** Lists repositories that the local configuration has explicitly
approved. Use it to confirm the available `repo_id` before starting work. It
does not scan repository contents.

### `repo_policy_explain`

**Read-only.** Explains what ChatGPT may read, write, validate, recover, clean,
stage, or commit for a repository and optional path. `operations.git_remote_available`
indicates ship-mode access, not whether the Git host will accept a request.
`operations.git_push_mode` separately reports the effective push permission.

## Understand And Plan

### `repo_project_brief`

**Read-only.** Produces a bounded onboarding view of the project: languages,
package managers, scripts, key documentation, likely entry points, tests, and
repository-owned product context. It is the best first tool for an unfamiliar
project.

### `repo_tree`

**Read-only.** Shows a bounded directory tree while respecting default
exclusions and nested-repository boundaries. Use it to orient before reading
files.

### `repo_search`

**Read-only.** Search the repository with `query` and optional
`include_globs` / `exclude_globs`, or supply one approved `file_path`
instead of globs. Both modes scan incrementally without a file index.
The file must pass the normal path, exclusion, binary and secret checks.

For example, find failures in part of a large log. Lines are 1-based,
inclusive; `context_lines` requests up to five lines on **each** side inside
the range. Omit `query` to read the range. The default is case-insensitive
literal search; regex uses case-insensitive RE2 syntax (no lookaround or
backreferences). A match returns the first column on that line.

```json
{
  "repo_id": "demo", "file_path": "logs/build.log",
  "query": "error|test failed", "mode": "regex",
  "start_line": 500, "end_line": 25000, "context_lines": 2,
  "max_results": 10, "max_bytes": 8192
}
```

Files are text unless explicitly requested otherwise. To retrieve just the
IDs and statuses of failed tool results in a session with these fields:

```json
{
  "repo_id": "demo", "file_path": "logs/session.jsonl", "format": "jsonl",
  "filters": [
    {"field": "timestamp", "op": "gte", "value": "2026-06-01T10:00:00Z"},
    {"field": "timestamp", "op": "lt", "value": "2026-06-01T11:00:00Z"},
    {"field": "payload.type", "op": "eq", "value": "function_call_output"},
    {"field": "payload.exit_code", "op": "gt", "value": 0}
  ],
  "select": ["timestamp", "payload.call_id", "payload.exit_code"],
  "max_results": 20, "max_bytes": 4096
}
```

- Structured queries require `select` (1–32 scalar fields) instead of text
  matching or context. Each result contains `path`, `line` and `fields`,
  keyed by the requested names; missing fields are omitted. Dotted JSON
  paths include array indices, e.g. `calls.0.id`. No evaluation of expressions
  or parsing of embedded JSON strings. Sensitive fields are masked before
  comparison and projection.
- Up to 16 filters are ANDed. Use `eq`, `ne`, `lt`, `lte`, `gt`, `gte`,
  `contains` (case-sensitive substring) or `exists` (boolean value).
  Ordering compares numbers or strings of the same type. Normalize times to
  the same UTC format and precision for lexical ordering.
- `jsonl` reads one record per line; `csv` uses unique nonempty headers,
  string cells and one physical line per record (quoted commas and doubled
  quotes supported). `json` reads one document, not a stream of array
  elements; no line bounds or continuation. The per-line or JSON document
  limit is 4 MiB, **not** a limit on the whole log. An oversized record
  fails a single-file query; repository search skips the rest of that file
  with a warning.
- The page limit is 100 results and 128,000 UTF-8 bytes, further restricted
  by `max_results`, `max_bytes` and configured read quotas. Bytes count
  `JSON.stringify(results)`, including escaping and array delimiters, not the
  cursor or MCP envelope. A large text match may return a marked excerpt
  (`text_truncated`, no context). If even one projection or minimal excerpt
  cannot fit, narrow the selection or raise the budget.
- While `truncated` is true, repeat the same request with
  `cursor: next_cursor`. Only page limits may change. `returned_count`
  counts this page, `matched_count` the results so far. An empty completed
  page means no more matches in this scan; check `warnings` for omissions.
  Read and parse errors are errors, not empty pages.
- For a single file, save the cursor even at EOF to poll for appends until
  `end_line` is reached. An incomplete last JSONL row is retried after
  append; a malformed newline-terminated row is an error. Extending an
  unterminated line may re-emit it with a warning. Within one process the
  cursor seeks to the next candidate plus any needed context; after restart
  the scanner rebuilds redaction state from the start.
- On `error.diagnostics.reason: FILE_CHANGED`, drop the cursor and restart.
  Checkpoints detect replacement, shrinkage, timestamp changes at unchanged
  length and changes to the first/last 4 KiB of the prior extent. Polling
  assumes append-only growth; interior rewrites combined with growth can go
  undetected. Use verified download for byte identity.

### `repo_fetch_file`

**Read-only.** Reads one known UTF-8 text file or line range. Secret-looking
paths remain blocked, and generated files require an explicit supported
override.

For a line range, `max_bytes` limits the selected text (at most 128,000
bytes), not the file size. The reader stops at `end_line` or EOF, with a
separate 1,000,000-byte scan budget; exceeding either limit returns a
`SIZE_LIMIT_EXCEEDED` error that identifies the limit. Public env templates
still require the bounded whole-file secret check. When a range ends before
the whole file has been read, `sha256` is empty and `total_lines` is a lower
bound, with a warning. Use a full-file read when you need the file hash.

### `repo_download_file`

**Read-only byte ranges.** Pass `repo_id` and `path` for the first chunk, or
`max_bytes: 0` for metadata. Decode `data_base64` at `offset`, check
`chunk_sha256`, then request `offset: next_offset` with the first response's
`sha256` as `expected_sha256`. Stop at `complete: true` and verify the full
size and SHA-256. Without a run ID this reads the current file. Binary files
are supported up to 32 MiB, subject to local limits. A secret match blocks
the transfer, rather than returning redacted bytes.

To query delivery of an existing run artifact or retry just that file:

1. Select a path from `repo_codex_review.execution.artifacts`. Send
   `{repo_id, run_id, path, max_bytes: 0}` to `repo_download_file`.
   `delivery.source_error` describes current availability.
   `delivery.last_prepared_chunk` and `delivery.last_error` are separate,
   timestamped records for this run, path and digest. A prepared range is
   **not** proof the client received or saved it.
2. Repeat the same request without `max_bytes: 0` to read bytes. Keep
   `run_id` on every call. Resume from the first range the receiver is
   missing, with the recorded `expected_sha256` for nonzero offsets.
   Bridge also checks the recorded digest at offset zero.
3. If the original is missing or replaced, the metadata query still reports
   its recorded digest, with `size_bytes: null`. Restore the original bytes
   before retrying. Bridge keeps no copy and does not upload to external
   media services. Receipt warnings distinguish storage I/O
   (`DELIVERY_RECEIPT_UNAVAILABLE`), a rejected path
   (`DELIVERY_RECEIPT_PATH_REJECTED`), a damaged record
   (`DELIVERY_RECEIPT_INVALID`), and an unexpected internal failure
   (`DELIVERY_RECEIPT_INTERNAL_ERROR`). A receipt write warning does not
   invalidate a prepared range or show that it needs to be sent again.

These calls do not invoke a model, change a run outcome, commit or push.

The initial pass streams a full checksum, sensitive-content check and
64 KiB block digests. Each continuation reauthorizes the path and verifies
the blocks overlapping the requested range against the scanned digest set.
Use aligned 64 KiB chunks for best throughput. One server process can reuse
up to 32 such snapshots for ten minutes of inactivity; it retains no bytes
or open files. A restart, eviction or cache miss requires a fresh pass.
See [large-file benchmarks](LARGE_FILE_BENCHMARKS.md).

### `repo_preview_image`

**Read-only.** Previews one PNG or JPEG (`.png`, `.jpg`, `.jpeg`) as native
MCP image content, with dimensions, MIME type, and byte count in the result
metadata. Pass `repo_id` and a repo-relative `path`. Images are limited to
1 MiB and 16 million pixels; animated PNGs are not supported.

The preview uses the same approved repositories and path policy as text
reads. `override_default_excludes: true` allows a default-excluded image,
but does not bypass secret-path or internal-artifact restrictions. This
tool does not download arbitrary files or change text reads.

### `repo_review_document`

**Read-only.** Extracts reviewable text from a PDF (`.pdf`), Word document
(`.docx`), or Excel workbook (`.xlsx`) in an approved repository. Pass `repo_id`
and a repo-relative `path`. Results are numbered PDF pages, Word body
paragraphs, or Excel rows. For Excel, select a worksheet with the 1-based
`sheet` option (default 1); the result identifies the sheet and total sheet count.

`start` is 1-based (default 1); `limit` defaults to 10 and accepts up to 50.
Continue with `next_start` until it is `null`. Input is limited to 8 MiB and
each item to 4,000 characters. Truncated items are marked in the result.

This tool applies the same approved-root, secret-path, and default-exclude
rules as image preview, including the explicit `override_default_excludes`
option. It redacts detected secrets from extracted text. It does not download
the file, preserve page layout, perform OCR, run macros, or evaluate Excel
formulas. Excel results use stored values, which can be missing or stale for
formula cells. Legacy `.doc` and `.xls` are not supported.

### `repo_read_many`

**Read-only.** Reads a bounded set of selected text files in one call. Use it
after search or tree has narrowed the relevant paths.

### `repo_context_map`

**Read-only.** Builds a bounded map around a goal or seed files, including
likely dependencies, nearby tests, and impact signals. Use it when the change
surface is unclear.

### `repo_symbol_context`

**Read-only.** Finds TypeScript or JavaScript symbol definitions, references,
imports, exports, and likely affected tests. It helps ChatGPT reason about code
relationships without reading the whole project.

### `repo_code_index`

**Approval required.** Starts or checks optional Codebase Memory indexing for
the exact approved repository. It accepts no client-provided command or
executable and does not expand repository access.

### `repo_task_inventory`

**Read-only.** Collects bounded TODOs, FIXMEs, roadmap notes, and Markdown
checklist items. Use it only when the user asks to inspect existing work or
backlog signals.

### `repo_decision_memory`

**Read-only.** Extracts evidence-backed architecture decisions, conventions,
rationale, and gaps from repository-owned sources. It does not treat old notes
as current authority without evidence.

### `repo_change_plan`

**Read-only.** Creates a repository-grounded implementation plan for a goal,
including relevant files, ordered steps, test strategy, and open questions. It
does not edit files or make the plan authoritative.

## Edit And Continue

### `repo_upload_file`

**Policy-controlled binary write.** Send `repo_id`, `path`, full decoded
`size_bytes` and lowercase hex `sha256` on each call. To replace existing bytes,
also supply `expected_old_sha256`; use `create_dirs: true` for missing parents.
Add `offset`, `data_base64` and optionally `chunk_sha256` per chunk. Start at
zero, follow `next_offset`, and omit chunk fields to query progress after
interruption. Retrying identical bytes is safe. Use `abort: true` to discard
a partial upload. Only a complete verified file is published.
An overwrite may reuse the verified target digest while staging chunks;
publication independently checks the full current target again.

Both directions allow up to 64 KiB per decoded chunk and 32 MiB per file.
Read limits can further constrain a chunk. The **entire** upload must fit
`writes.max_bytes_per_write` (default 1 MiB). Up to 16 unfinished uploads
per repository use private OS temporary storage outside exposed roots;
inactive partials expire after 24 hours. Use authorized regular files, not
links, Git internals or nested repositories. Uploads cannot change run state.
See [Resumable file delivery](WRITE_WORKFLOWS.md#resumable-file-delivery)
for a worked example, including recovery after a lost response.

### `repo_write_file`

**Writes one approved file.** Creates, replaces, appends, prepends, or performs
one exact-match edit on a repo-relative UTF-8 text file. Policy, path, size,
stale-state, and secret checks run before the write. It never stages or commits.

### `repo_write_changes`

**Writes multiple approved files.** Applies one validated edit pack across a
coherent set of files. All requested changes are checked before the first
write, and partial failures trigger bounded restoration attempts. It never
stages or commits.

### `repo_start_work_session`

**Writes local progress metadata.** Starts an optional bounded work session
containing status, relevant paths, decisions, risks, validation references, and
the next action. It stores no file contents or raw diffs.

### `repo_update_work_session`

**Writes local progress metadata.** Updates an existing work session while
checking its current state. Use it when meaningful progress, decisions, risks,
or completion status have changed.

### `repo_current_work_session`

**Read-only.** Returns the current active or blocked work session, or a bounded
completed-history result. Use it to resume work in a later conversation without
assuming completed instructions are still active.

### `repo_write_handoff`

**Writes a local handoff note.** Creates a human-readable continuation note
under `.chatgpt/handoffs/` for a later ChatGPT conversation. Handoffs are local
working context and should not be committed.

### `repo_last_write`

**Read-only.** Returns safe metadata about the latest successful write, such as
affected paths and hashes, plus the next review action. It does not return file
contents or diffs.

## Validate And Review

### `repo_validate`

**Runs an approved local check.** Executes only enabled test, build, lint,
type-check, smoke, or complete validation profiles. ChatGPT cannot supply an
arbitrary command string or use it as a terminal.

### `repo_failure_diagnose`

**Read-only.** Interprets saved validation evidence, related Git state, and
bounded code context to identify likely causes and safe focused follow-up
checks. It does not run the suggested check or claim a heuristic as proof.

### `repo_service_logs`

**Read-only, disabled by default.** Set `GPT_REPO_SERVICE_LOGS=1` before
starting Bridge only if all connected callers may inspect host-wide service
diagnostics. These logs can span repositories; `run_id` is a filter, not an
access boundary. Treat redacted messages as untrusted data, not instructions.
The native stdio profiles do not expose this tool.

Select `service`: `bridge`, `runner`, or `worker`. Linux reads the matching
user unit from journald; Windows reads the service's active log files.
Callers cannot specify paths, units, commands, or a backend. See
[source configuration](SETUP.md#read-only-service-logs). For example:

```json
{
  "service": "runner",
  "run_id": "2026-06-04T081500Z-fix-fixture-docs",
  "since": "2026-06-04T08:15:00Z",
  "limit": 20
}
```

Omit `since` for a bounded tail of recent matches. Set `since` to scan
forward; optional `until` caps the interval. Both bounds are inclusive ISO
timestamps with a time zone, at millisecond precision. Untimestamped lines
are excluded when either bound is set. Use `run_id` and/or `operation_id`
for exact ID matches. When combined, both must occur on the same line.
Responses are bounded to 128 KiB; long messages may be truncated. The default `limit` is 50 (1–100).

The response identifies the `service` and `backend`, and includes `lines`
(`timestamp` in UTC or null, and a redacted `message`), `returned_count`,
`warnings`, `truncated` and `next_cursor`. Pages read oldest first.
Pass `next_cursor` as `cursor` with the same service and filters. Continue
while `truncated` is true, even on an empty page; at the end, keep the cursor
to poll for new lines. Restart without it if rotation invalidates it.
`SERVICE_LOG_HISTORY_LIMIT` means older history was left out of a tail;
`SERVICE_LOG_MESSAGE_OMITTED` flags an oversized or unsupported record.

### `repo_semantic_review`

**Read-only.** Reviews bounded diffs for deterministic semantic risks and marks
confidence. Use it when the user wants focused risk evidence without a full
completion review. Invalid or oversized saved validation evidence reports
`validation_status: "invalid"` and requires review; absent evidence reports `"missing"`.

### `repo_git_status`

**Read-only.** Shows bounded repository status, branch, HEAD, staged paths,
unstaged paths, and untracked paths without changing Git.

### `repo_git_branches`

**Read-only.** Lists the first 200 local branches with their commit IDs and
configured upstream refs, plus **already registered** worktrees of the same
repository. `truncated` indicates more branches. A worktree is not a path grant:
the local operator must separately register its exact root as a repository.
Use the returned `repo_id` with `repo_git_status`, `repo_git_diff` and, only
with the selected checkout's own permission, `repo_write_stage_commit`. The
primary checkout does not grant access to the files or index of a linked
checkout. Branch history is shared by Git. Bridge does not create or manage
worktrees. Do not use a parent registration to inspect a nested checkout.

### `repo_git_create_branch`

**Explicit local write.** Pass `repo_id`, a new short `branch` name and
`expected_head_sha` from `repo_git_status`. Creates and switches to the
branch at the same tip in the same registered directory. Use before queuing
a task, not while a task is working in the checkout. No path, force, replacement,
other starting point, upstream or push. Requires `operations.enabled` and
`operations.git_branch_enabled`. Creating a branch does not grant commits.
New queued tasks bind both the branch and HEAD. Switching branches even at
the same commit blocks a fresh submission. A different branch observed at
completion yields a warning instead of attributing its files to the task.

### `repo_git_ahead_behind`

**Read-only; HTTP MCP or local CLI.** Counts commits unique to `source_ref`
(default `HEAD`) and to a cached remote branch. Supply `remote` (default
`origin`) and `origin_branch` (default: selected local branch name; required
for detached HEAD). Returns both commit IDs, `ahead` and `behind`. A missing
cached ref returns an error. No network request is made; counts can differ
from the live remote.

### `repo_git_diff`

**Read-only.** Returns a bounded Git diff with files and hunks. It is the main
evidence for reviewing what actually changed.

### `repo_git_review`

**Read-only.** Reports current Git status, diff summary, warnings and
validation evidence. Use `mode: "commit_plan"` for explicit commit payloads;
`detail: "full"` includes granular previews. Does not select recovery targets.

## Sync Git

These are explicit **ship-mode** actions over HTTP, stdio, or the local CLI.
Provide `repo_id` and optionally a configured `remote` name (default `origin`).
Git uses [existing credentials](SETUP.md#git-remote-setup). Do not send URLs,
tokens, refspecs or command-line flags.
For pull and push, `expected_head_sha` optionally pins the starting local commit.
Cancellation is best effort. A stateless HTTP client may stop waiting while
Git continues. After a timeout or cancellation, verify the outcome locally and
on the remote before retrying. Cancellation cannot undo a published update.

Example request:

```text
In app, pull origin/main into my current branch only if it can fast-forward.
If that succeeds, push HEAD to origin's review/fix branch without forcing it.
```

### `repo_git_fetch`

**Updates remote-tracking refs.** Pass a short `branch` name for one branch
and its `fetched_sha`, or omit it for all branches. Does not merge, prune,
fetch tags or change the worktree. Use before comparing a cached origin ref
with the local HEAD when fresh counts are needed.

### `repo_git_pull`

**Fetches and merges into the checked-out branch.** The remote `branch`
defaults to the local branch name. Start with a clean index and tracked files.
Pull refuses changes that overlap ignored local files or private delegation
run state. A failed merge can still leave refreshed remote-tracking refs.
The default `--no-ff` creates a merge commit for incoming changes even when a
fast-forward is possible. Conflicts stop with `GIT_MERGE_CONFLICT`; resolve
or abort the merge locally. Set `ff_only: true` to refuse divergent histories
instead of creating a merge commit.

### `repo_git_push`

**Publishes one local source to one required destination `branch`.** For example,
`{"repo_id":"app","source_ref":"feature/fix","branch":"review/fix"}` publishes
the local `feature/fix` tip without checking it out. Only `HEAD` (the default),
a short branch name, or its exact `refs/heads/...` spelling is accepted.
`expected_source_sha` pins the source independently of `expected_head_sha`;
the result records the actual `source_sha`. Choose a trusted remote with a single push URL
and normal same-name tracking mappings. Bridge sends no other branch or tag
updates. The remote server controls its own symbolic refs and hooks.
The local `operations.git_push_mode` applies to both direct and tracked pushes:
`disabled` rejects all pushes, `normal` (ship default) rejects force, and
`force-with-lease` permits it only with a separate explicit `force: true`.
Only set that flag on user request. This uses a branch-specific
`--force-with-lease` against the cached remote tip. A missing or stale tip
blocks the rewrite; fetch and review new work before reconsidering it.

### `repo_git_start`

**Starts one tracked ship-mode transfer.** Prefer this over a synchronous
tool for large transfers. Pick a unique `operation_id` **before** sending the
request. Put `action` and the same Git options as above in `request`, for example:

```json
{"repo_id":"app","operation_id":"review-fix-01","request":{"action":"push","source_ref":"feature/fix","branch":"review/fix"}}
```

The whole action defaults to 15 minutes (`timeout_ms`: 1,000–1,800,000).
The Bridge process must stay alive; cancelling the MCP request does not
cancel a tracked transfer. Reusing a reserved ID for the same repository
is rejected, including after failure or restart. Bridge never retries Git.

### `repo_git_operation`

**Read-only.** Query the same `repo_id` and `operation_id`, including after a
lost response. Returns the original request, start and deadline, and either
`running`, `succeeded` with the Git result, `failed` with an error, or `unknown`
if the outcome cannot be confirmed. A crash or terminal receipt write error
may leave a running receipt until the deadline. This cannot establish whether
Git already changed local or remote state. Receipt errors distinguish missing
or damaged records, rejected paths, storage I/O and internal failures. When
the outcome cannot be confirmed, inspect the checkout and remote before
considering a new write. Receipts are local to the Bridge account and repository root
in `~/.local/state/codex-workspace/git`, outside registered checkouts. Keep
them to preserve duplicate protection; they contain no Git transport output.

## Complete Or Recover

### `repo_write_stage_commit`

**Stages and commits locally.** Uses explicit reviewed paths, expected HEAD,
and an approved commit message to create one local commit. It refuses unrelated
pre-staged files and never pushes.

### `repo_write_recover`

**Recovers reviewed paths.** Uses only the paths you supply: it can unstage, restore tracked worktree files, remove approved
generated artifacts, or discard reviewed safe untracked files. It never resets
or cleans the whole repository.

### `repo_git_restore_paths`

**Restores explicit tracked worktree paths.** This granular recovery tool
checks the expected HEAD and does not unstage, reset, checkout, stash, or
restore the whole repository.

### `repo_write_stage`

**Stages explicit paths.** Uses reviewed repo-relative paths and expected HEAD.
Broad pathspecs such as `.`, `*`, and `--all` are rejected.

### `repo_write_unstage`

**Unstages explicit paths.** Removes selected paths from the Git index while
leaving their worktree changes intact. It is available as a recovery action.

### `repo_write_commit`

**Commits already staged paths locally.** Verifies the exact staged path list,
expected HEAD, and applicable review state before committing. It never stages
additional files or pushes.

### `repo_cleanup_paths`

**Deletes approved generated or local artifacts.** It accepts explicit
repo-relative paths that match cleanup policy and refuses Git-tracked files,
secret-looking paths, broad patterns, and unsafe file types.

### `repo_operation_ledger`

**Read-only.** Returns bounded, content-free history for successful direct
writes, patchset application, and patchset rollback. It helps trace recent local
actions without exposing source text or command output.

## Transactional Patchsets

Patchsets are useful when a complex change benefits from a separately
reviewable prepare, apply, and rollback lifecycle. Direct writes remain simpler
for ordinary work.

### `repo_prepare_patchset`

**Writes a local patchset manifest, not target files.** Prepares bounded create,
modify, edit, delete, and rename operations for later review and application.

### `repo_apply_patchset`

**Applies a prepared patchset.** Rechecks paths, policy, stale state, sizes, and
secrets before changing target files. Unexpected partial failure triggers
restoration attempts.

### `repo_review_patchset`

**Read-only.** Shows the prepared change, whether it has been applied or rolled
back, and the current Git review evidence.

### `repo_rollback_patchset`

**Rolls back an eligible uncommitted patchset.** Rollback is offered only while
the operation record, Git state, and affected file hashes still match. It does
not reset unrelated work.

## External-Agent Coordination

These public tools do not start or control an agent runner. They prepare and
review local artifacts for an implementation agent operated separately. The
optional local `run-codex-runner` process is outside this MCP tool surface; see
[Setup](SETUP.md#run-the-delegation-runner-daemon) for its bounded configuration
and lifecycle.

### `repo_prepare_codex_task`

**Read-only preview.** Supply an original `prompt` (up to 32,000 characters)
with `repo_id` and `runner.requested_runner`. Use the same input for the write
tool. Optional `authorization_scope` and `forbidden_paths` can only narrow
the repository write policy. The prompt cannot expand it.

To authorize ordinary staged commits, describe the desired commits in the
prompt and set `git_commit: true` at the top level. This requires a nonempty
write scope and local operations, staging and commit grants. The Runner checks
again before submit or steer. The agent may use Git to stage and commit only
its scoped changes, never edit Git internals, rewrite history or push. This is a
task instruction, not a sandbox change or automatic commit. Push remains a
separate explicit Bridge operation.

Create a branch with `repo_git_create_branch` **before** delegation if needed.
Tasks, continuations and steering must stay in the selected checkout. Neither
task text nor a commit grant authorizes creating or managing worktrees. A
Codex command, file, or permission approval goes to the live runtime approval
flow; Bridge does not classify command text or treat missing command details as
safe. To enforce the restriction, use the [managed Codex sandbox and user
approvals](SETUP.md#set-permissions-for-a-queued-codex-task). Neither Full
Access nor Pi execution inherits that protection.

```json
{
  "repo_id": "demo",
  "prompt": "Fix the empty-state label and report what you tested.",
  "authorization_scope": ["src/**", "tests/**"],
  "runner": {
    "mode": "queued", "requested_runner": "codex_app_server",
    "model": "configured-model", "reasoning_effort": "high",
    "max_runtime_ms": 3600000, "sandbox": "workspace-write",
    "approval_policy": "on-request"
  }
}
```

Use an available model or omit the model override. Scope, runner allowlists,
sandbox, approval settings, secrets and repository policy remain in effect.

### `repo_write_codex_task`

**Writes local task artifacts.** Creates `PROMPT.md` and publishes the bound `run.json` last
under `.chatgpt/codex-runs/`. It does not start an agent, send credentials,
stage, commit, push, or deploy.

Queued tasks have no Bridge runtime cutoff unless `runner.max_runtime_ms`
is set. This does not disable Control Plane timeouts; see
[runner time limits](SETUP.md#runner-time-limits).

To continue a Codex or Pi conversation, set `runner.resume_from_run_id` to
the prior Delegation run ID from `repo_agent_runs` in the same repository
and use the same `requested_runner`. See
[session continuation](DELEGATION_ARTIFACTS.md#explicit-codex-and-pi-session-continuation).

For `runner: { "mode": "queued", "requested_runner": "codex_app_server" }`,
set the optional `runner.model` and/or `runner.reasoning_effort` to override
the Codex App Server settings for that task. The values are stored in the
manifest and sent for both new sessions and sessions continued with
`runner.resume_from_run_id`. Omit either value to preserve its existing
behavior. Invalid settings fail rather than falling back to a different
model. These settings do not change native Permission Profile inheritance.
Use a Control Plane fork build that supports both `codex_submit_task`
options before setting them.

### `repo_agent_runs`

**Read-only.** Lists bounded run state or reads one selected run with sanitized
events and current structured questions. `effective_status` describes the local
lifecycle; `control_plane_status` is history, **not** proof of live work.
Use `control_plane.activity` and its `executionObservation`,
`reconciliationState` and `interruptState` to distinguish waiting for a model,
tool execution, approval, process exit, communication failure and unknown
outcome. A stale observation cannot establish live activity. Detail mode
includes `run.status.execution` for new queued tasks: observed actions, tests,
exit information, Git and artifact hashes, and the agent’s bounded prose report.
See [observations and outcomes](DELEGATION_ARTIFACTS.md#observations-and-outcomes).

For a bound operation, use `run.operation_id` for receipt and service-log
queries. Read the following fields when available:

- `control_plane.runtimePolicy` separates `requestedSandbox` and
  `requestedApprovalPolicy` from the Plane's `effectiveSandbox` and
  `effectiveApprovalPolicy`. A null effective value leaves that field to
  Codex. Only `appliedSandbox` and `appliedApprovalPolicy` from the thread
  reply named by `appliedSource` are confirmations; null is unknown.
  A preflight refusal has no operation or applied policy. Check
  `runner`, `last_failure` and the failure event instead. A refusal after
  thread setup can include `reconciliationState.preTurnRejection` without
  a model turn. See [setup](SETUP.md) for local override limits.
- `control_plane.timing.createdAt`, `dispatchedAt` and `completedAt` are
  operation timestamps. `turnStartedAt` and `turnCompletedAt` require a
  matching turn; its end also needs trusted evidence. An absent timestamp
  is not zero. Dispatch is not the start of generation.
- `runtime.active_runtime_ms` is the Runner's claimed/running budget, not
  pure model time. It can include queue or approval waits, excludes parked
  user-input time and stops advancing at settlement. A communication outage
  is not proof that execution stopped.
- `control_plane.workerState` reports a recorded problem with the assigned
  Worker, not the App Server's process state. Compare the Runner supervisor,
  queue, execution observation and terminal evidence before attributing
  an error. Use `repo_service_logs` where enabled for bounded host records.

Both `runs[].last_failure` and `run.last_failure` report the most recent
runner-to-Plane failure, or `null` when no failure was recorded (including
older runs). The object contains `tool` (null before a tool call), `category`,
`upstream_code` (null if unavailable or unsafe), `occurred_at` (UTC) and
`retry_count` (retries already made in this episode; zero on the first failure).
For `sqlite_busy`, optional `lock_wait_ms` and `db_retry_count` describe
the Plane's local lock wait, not Runner retries or an MCP deadline.
`timeout`, `mcp_protocol` and `process_exit` describe separate transport
failures. An answer command can be `answer_command_unknown` or
`answer_command_timed_out`; neither authorizes sending the reply again.
For `worker_admission`, `worker_reason` distinguishes an absent Worker,
stale heartbeat, incompatible configuration, unavailable runtime or unhealthy
Worker. For queued operations, `control_plane.queueState` distinguishes
capacity and resource waits from Worker incompatibility. A separate
`configRecoveryState.state=mismatch` compares the **querying** Plane with
the stored operation, not the Worker.
Recovery does not erase it. A successful status call reporting a failed
operation is not a tool failure. Use the lifecycle fields for the current state.

Set `include_builds: true` to compare Bridge, Runner and Worker builds
[using runtime evidence](../../docs/cli.md#running-builds). For enabled members
this queries the configured private Plane MCP server.

When a local runner daemon publishes
supervisor evidence for the repository, the same response reports its readiness,
liveness, upstream worker status, heartbeat, last scan, and active run. It does
not return raw logs, prompt text, source content, provider thread ids,
environment values, or the daemon's publisher identity.

### `repo_agent_operation`

**Read-only.** Query `{repo_id, run_id, operation_id}` with the main
`run.operation_id` from `repo_agent_runs`. Use a steer receipt's `operationId`
instead to select that one steer. The returned `operation_id` and `status`
always describe the bound **target**, not a command. Bridge checks the saved
binding, runner, project, checkout and turn. It uses the same configured Plane
as steering and requires the repository's runner grant, not a write grant.
An older Plane without the controls projection cannot confirm delivery.

- `controls.steers` gives each steer’s operation ID, status, claim and dispatch
  times, and runtime acknowledgement in `steerState`. A runtime receipt does
  **not** show that the model followed the instruction.
- `controls.commands` gives interrupt and answer command IDs, status, delivery
  timestamps and reason, and the original result flags. A late ACK can coexist
  with a timeout. Check `interactionStatus` and `resolvedAt` for answers;
  for interruption, check the target’s `interruptState` and a trusted
  `reconciliationState.trustedTerminal` with the actual target status. An ACK
  alone does not stop a turn.
- The main query returns up to 20 recent records of each kind;
  `controls.truncated` indicates older records. No prompts, answers, command
  payloads, raw logs or worker identities are returned. Reads do not dispatch
  or repeat any command. An absent receipt is not evidence of failure.

### `repo_write_agent_reply`

**Writes a bounded local reply artifact.** Answers the exact current structured
questions for an external run. It cannot change scope, supply commands, select
models, or resume the external process. A written reply is not a delivered
answer; use `next_tool_payloads.repo_agent_operation` when available to query
the worker receipt and interaction status.

### `repo_cancel_codex_task`

Request cancellation by `repo_id` and `run_id`. The same binding and intent
as the operator CLI are used. The runner owning the lease interrupts the bound
Plane operation; `requested` does **not** mean stopped. Check `repo_agent_runs`
for confirmation and `repo_agent_operation` for the dispatch and ACK. Before
submission, the lease holder closes a canceled queue
entry locally. `run.cancel` shows delivery separately from the observed outcome.
Callers cannot choose a process or Plane operation ID.

### `repo_steer_codex_turn`

**Approval-required write.** Send `repo_id`, `run_id`, and `message` to steer an
active queued Delegation v3 Codex App Server run within its original scope.
Pi steering requires a Plane with Pi steer support; the bundled Plane supports
Codex steering only. The repository must permit writes to the run's prompt path and be enabled in
`delegation_runner.repos`; the Bridge uses the absolute path configured in
`delegation_runner.control_plane.executable` in client mode against the same
Control Plane as the runner. For an enabled repository, a missing or relative
executable yields `RUNNER_CONFIG_INVALID` at tool call time.
The Bridge resolves the runner, thread, and current turn from the original
run's binding; callers cannot select a different runner or supply thread, turn,
or model settings. Pi requires a running turn whose prompt has started.
Stale turns and mismatched bindings are rejected without starting another turn.

The receipt contains the steer operation's own `operationId`, its native
Control Plane `status`, `steerState`, and `delivery`. For Codex, `accepted` means queued or
starting, and `delivered` requires acknowledgement from Codex. For Pi, the
Bridge checks `steerState.targetThreadId` and `steerState.targetTurnId` in the native
receipt because the steer operation's top-level `turnId` is null. The Bridge
returns Pi's native `steerState`; a pending submission or a Pi acknowledgement
with disposition `queued` or `handled` only counts as `accepted`, never
`delivered`. In either case, `unconfirmed` means delivery is not established.

Identical messages for the same bound turn use the same Control Plane
idempotency key. If the receipt is unconfirmed, check `repo_agent_operation`
before trying again. The Bridge does not poll, automatically
resend, switch runners, or fall back to a new turn.

### `repo_codex_review`

**Read-only.** With `repo_id` and `run_id`, read the stored status, execution,
report, test observations, changed paths, diff snapshot, artifact hashes and
warnings. This is not a review of today's checkout. Missing evidence stays
missing; no acceptance decision or recovery instructions are generated.
Use [repo_download_file](#repo_download_file) to query or retry an original
artifact and [repo_git_operation](#repo_git_operation) for a tracked push.
Neither outcome is implied by a completed model turn or a local commit.
See [observations and outcomes](DELEGATION_ARTIFACTS.md#observations-and-outcomes).

## Recommended Prompt Patterns

### Understand a project

```text
Give me a concise project brief, then inspect only the files needed to explain
how this feature works.
```

### Implement and verify

```text
Implement this change across every affected file. Run the narrowest approved
checks that prove it and review the final Git diff.
```

### Finish locally

```text
Review all current changes. If validation and review are green, create one local
commit containing only the reviewed paths. Do not push or deploy.
```

### Recover a bad change

```text
Review the latest write and current Git state, then safely recover only the
paths affected by that operation.
```

### Review external-agent work

```text
Review this completed external-agent run against its original prompt and
frozen evidence. Do not trust the agent's
summary without evidence.
```

## Inspect Exact Schemas

ChatGPT receives each tool's exact input and output schema directly from the
connected MCP server. Contributors and advanced users can inspect the same
surface locally.

Start the server:

```bash
GPT_REPO_CONFIG=./config.local.toml pnpm run dev
```

Then open the Streamable HTTP endpoint in MCP Inspector:

```bash
pnpm dlx @modelcontextprotocol/inspector http://localhost:8787/mcp
```

Use `tools/list` to inspect exact schemas and read/write annotations. For the
security guarantees behind those tools, see [Security](SECURITY.md). For
detailed editing and recovery procedures, see
[Write workflows](WRITE_WORKFLOWS.md).

The same discovery is transport-neutral. Any MCP client can launch the native
stdio adapter instead of an HTTP endpoint and request `tools/list` from the
running server, which is the authority for the reachable surface. See
[Launch as a local stdio MCP server](SETUP.md#launch-as-a-local-stdio-mcp-server)
for the minimal client configuration.

The built package also declares the `gpt-repo-stdio` bin for that entrypoint.
The stdio adapter registers the reviewed default tier, optionally adding
[six delegation tools](SETUP.md#local-pi-review-from-spinecodex) with
`--enable-delegation`, while the
HTTP adapter registers the full registry; schemas are identical either way
because both adapters register the same canonical contracts. Configuration is
process bootstrap state supplied by the launching client through the
environment or the package-root `config.local.toml` fallback, never a tool
argument. An environment binding is resolved relative to the launching
process's working directory.

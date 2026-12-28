# Write Workflows

This is the detailed operational reference for users who want to understand or
troubleshoot exact write behavior. In normal use, describe the desired outcome
to ChatGPT and let it select the relevant tools.

`repo_write_file` is the primary low-friction single-file writer or editor for
approved repositories. Use it for source code, tests, configuration templates,
documentation, and other policy-approved one-file changes.

`repo_write_changes` is the low-friction multi-file writer and edit-pack applier. Use it when ChatGPT has a coherent set of file writes or exact-match edits and the next step should be a Git diff review.

`repo_write_handoff` is the dedicated handoff tool. Handoff and resume-context intent should route there, not to generic file or edit-pack writes.

Writes are disabled by default. A repository must opt in through `config.local.json`, and every request still has to pass path, glob, size, secret-candidate, sandbox, unsupported-file-type, and resulting-content secret checks.

## Enable Writes

Copy `config.example.json` to `config.local.json` to create a valid empty starter config, then add repositories and opt in only where writes are intended:

```bash
cp config.example.json config.local.json
```

For normal local setup, prefer the CLI modes:

```bash
pnpm run add -- /path/to/repo --mode read
pnpm run add -- /path/to/repo --mode write
pnpm run add -- /path/to/repo --mode ship
```

- `read` keeps writes and operations disabled.
- `write` enables broad repo-local writes guarded by hard denied paths, secret checks, path sandboxing, resulting-content secret scans, and size limits.
- `ship` adds validation, staging, commits, recovery, cleanup, and explicit [Git fetch, pull, and push](TOOL_SURFACE.md#sync-git).

`write` and `ship` use the same file-edit policy. For clone-based solo-dev setup, that policy allows repo-local paths broadly with `allowed_globs: ["**"]` while the hard deny list still blocks `.env*`, private keys, Git internals, root and nested dependency directories, common generated/cache directories, coverage, test results, and virtual environments.

File edits, review, and local commits never push. [Remote Git actions](SECURITY.md#git-remote-actions) operate on commits and branches rather than file-edit globs.

Manual config remains supported. The following is a full policy-shape example for documentation; replace `/absolute/path/to/repo` with a real local repository path before using it:

```json
{
  "repos": [
    {
      "repo_id": "example-repo",
      "display_name": "GPT Repo MCP",
      "root": "/absolute/path/to/repo",
      "writes": {
        "enabled": true,
        "allowed_globs": [
          ".chatgpt/**",
          ".codex/**",
          "docs/**",
          "README.md",
          "CHANGELOG.md",
          "CONTRIBUTING.md",
          "SECURITY.md",
          "CODE_OF_CONDUCT.md",
          "SUPPORT.md",
          "LICENSE",
          ".gitignore"
        ],
        "denied_globs": [
          ".env",
          ".env.local",
          ".env.production",
          ".env.*",
          "**/*.pem",
          "**/*.key",
          ".git/**",
          "node_modules/**",
          "**/node_modules/**",
          "dist/**",
          "**/dist/**",
          "build/**",
          "**/build/**",
          "out/**",
          "**/out/**",
          "coverage/**",
          "**/coverage/**",
          "test-results/**",
          "**/test-results/**",
          "playwright-report/**",
          "**/playwright-report/**",
          ".next/**",
          "**/.next/**",
          ".nuxt/**",
          "**/.nuxt/**",
          ".svelte-kit/**",
          "**/.svelte-kit/**",
          ".astro/**",
          "**/.astro/**",
          ".cache/**",
          "**/.cache/**",
          ".turbo/**",
          "**/.turbo/**",
          ".vercel/**",
          "**/.vercel/**",
          ".venv/**",
          "**/.venv/**",
          "venv/**",
          "**/venv/**"
        ],
        "max_bytes_per_write": 1048576
      }
    }
  ],
  "limits": {
    "max_files": 50,
    "max_bytes_per_file": 128000,
    "max_total_bytes": 750000
  }
}
```

Keep `enabled: false` in shared examples and turn it on only in local config for a specific approved repo.

Exact root public docs (`README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `SUPPORT.md`, `LICENSE`) are allowed by default so ChatGPT can keep public project documentation current after writes are explicitly enabled. The exact `.gitignore` path is also allowed by default as repo metadata so ChatGPT can add local-only ignore rules such as `.chatgpt/backlog/*.local.md`. This is not a general root-write allowance.

The `pnpm run add -- <path> --mode write` and `--mode ship` shortcuts intentionally use a broader deny-first solo-dev write policy than the schema default. Hard denied globs and secret/content checks still win. The `gpt-repo` binary is available when the package is linked or installed; clone-based setup should use the pnpm scripts.

Use `repo_policy_explain` when a read, write, or cleanup policy question is blocked unexpectedly. It reports the effective read/write/cleanup policy, matched globs, stable block code, local git operation toggles, and next safe step without reading or mutating files. For stage, commit, or recovery path blockers, use `repo_git_review` plus the specific local operation tool result.

## Resumable file delivery

Use `repo_download_file` for exact byte ranges, including binary files, and
`repo_upload_file` for writes. Neither requires a task, Git action, Runner or
Plane. Offsets and sizes refer to **decoded bytes**, not Base64 characters.
See [transfer limits](TOOL_SURFACE.md#repo_upload_file). Pass JSON to MCP
directly, or to `gpt-repo tools invoke` on stdin as in this Bash example.

This writes four bytes (`00 ff 01 02`) to a **new** `docs/sample.bin` in an
approved writable repository named `app`. Use an existing directory.

```bash
sha=2f87beacb6a71f75e3243ce005faf5d99405e02b5e729c7c9c216ef2e2a0544a
upload() {
  printf '{"repo_id":"app","path":"docs/sample.bin","size_bytes":4,"sha256":"%s"%s}\n' "$sha" "$1" |
    gpt-repo tools invoke repo_upload_file
}
upload ',"offset":0,"data_base64":"AP8="'
upload ''   # Progress after a restart: next_offset=2, complete=false
upload ',"offset":2,"data_base64":"AQI="'
printf '{"repo_id":"app","path":"docs/sample.bin","offset":2,"expected_sha256":"%s"}\n' "$sha" |
  gpt-repo tools invoke repo_download_file
```

Read `structuredContent` on success. The last call returns `AQI=`, the final
two bytes, `next_offset: 4` and `complete: true`. The destination does not
appear until the upload is verified. For an empty file send `offset: 0`
and `data_base64: ""` with the empty file's hash.

- **Download:** use `max_bytes: 0` for metadata only. Keep the original
  `sha256` with the local partial file, pass it as `expected_sha256` when
  resuming and request the next local offset. Verify `chunk_sha256` before
  appending, and verify the final size and hash before using the file.
  Start over if the source changed.
- **Upload:** repeat the same path, size, hash and replacement precondition.
  Supply `expected_old_sha256` to replace a different file and
  `create_dirs: true` when needed. For early corruption detection include `chunk_sha256`.
  On a lost response, query progress as above and resume at `next_offset`.
  Identical retries are safe. A final checksum mismatch discards the partial;
  restart at zero. To discard one voluntarily use `upload ',"abort":true'`.
- **Progress:** display `next_offset / size_bytes` for nonempty files. Only
  `complete: true` confirms the full transfer; `changed: false` can also
  mean the verified file is already present.

## Actions

`repo_write_file` uses `action`; `repo_write_changes` uses per-change `type`. The available operations are the same. `write` is the recommended main path when ChatGPT can provide complete final file content.

- `write`: create a missing file or overwrite an existing file.
- `append`: append `content` to an existing file.
- `prepend`: prepend `content` to an existing file.
- `replace`: replace `find` with `replace`; `find` must appear exactly once.
- `insert_before`: insert `content` before `find`; `find` must appear exactly once.
- `insert_after`: insert `content` after `find`; `find` must appear exactly once.

For edit actions, the target must be an existing UTF-8 text file. Binary or NUL-byte targets are rejected.

## Preview With Dry Run

Use `dry_run: true` when you want to preview policy, path, size, and resulting content checks before making a real write:

```json
{
  "repo_id": "example-repo",
  "path": "docs/notes.md",
  "content": "# Notes\n",
  "dry_run": true,
  "reason": "Validate documentation note path before writing"
}
```

For a normal single-file change, call `repo_write_file` directly and review the resulting worktree with `repo_git_review` afterwards.

For a normal multi-file edit pack, call `repo_write_changes` directly and review the resulting worktree with `repo_git_review` afterwards. `dry_run` is useful when you want a preview, but it is not required.

After `repo_git_review`, prefer its composite payloads. Use `repo_write_stage_commit` for reviewed good changes and `repo_write_recover` for reviewed recovery, cleanup, unstage, or restore. Review-generated payloads intentionally omit optional `reason` fields to keep host/client approval payloads small and stable. ChatGPT or the user may add a short `reason` manually when it adds audit value.

Low-level tools remain available for granular control, absent composite payloads, staged-only commits through `repo_write_commit`, specific user-requested operations, or troubleshooting after a composite failure. If a client blocks `repo_write_stage_commit`, use the review-provided `repo_write_stage` payload, then `repo_write_commit`.

## Multi-run Delegation integration

Ordinary isolated runs keep the normal review-to-commit path. When several intentionally related v3 runs share one dirty worktree, do not repeatedly force whole-worktree attestations or manually stage many files.

After each run has current technical review and the required owner product verdict, run full validation and call `repo_write_integration_review` with the selected run ids, exact HEAD, validation id, and commit message. The result contains an opaque `review_pathset_id`; pass that payload unchanged to `repo_write_stage_commit`. The server owns the exact path list and rechecks HEAD, bytes, validation, semantic review, product verdicts, gates, path policy, and the final staged set.

This path cannot rescue a failed run, ignore an extra path, expand authorization, change the reviewed commit message, run shell commands, or push.

## Delegation v3 Workflow

Direct implementation is the default when the user asks ChatGPT to fix, implement, update, or edit code. Use delegation tools only when the user explicitly asks for a Codex prompt, repo-local task, or implementation-agent run.

Call `repo_write_codex_task` directly. A preview with
`repo_prepare_codex_task` is optional. For example, in an enabled checkout:

```json
{
  "repo_id": "app",
  "prompt": "Fix expired login recovery without changing normal login. Run the focused tests and report any gaps.",
  "authorization_scope": ["src/auth/**", "tests/auth/**"],
  "runner": {
    "mode": "queued",
    "requested_runner": "codex_app_server",
    "reasoning_effort": "high",
    "max_runtime_ms": 3600000,
    "sandbox": "workspace-write",
    "approval_policy": "on-request"
  }
}
```

Set `runner.model` when overriding the configured model. For
[Pi](SETUP.md#queue-a-new-pi-task), use `requested_runner: "pi_rpc"` with
the Pi options instead. The explicit scope is the maximum authorized pathset,
not an exhaustive prediction of the edits. It is not a substitute for the
runtime sandbox. Existing structured tasks, product alignment, acceptance
criteria and validation requests remain available; a raw prompt needs none of
those forms. Omit the runner only for a manual handoff.

An actual `repo_write_codex_task` writes:

- `.chatgpt/codex-runs/<run_id>/PROMPT.md`
- `.chatgpt/codex-runs/<run_id>/run.json`
- `.chatgpt/codex-runs/<run_id>/review-gate.json`

For queued work the agent reports in natural language. The runner records
actions, exit evidence, Git changes, artifact hashes and observed tests; it
writes the review receipt itself. Use `repo_agent_runs` for current activity,
the report and structured questions. See [observations and outcomes](DELEGATION_ARTIFACTS.md#observations-and-outcomes)
for the separate execution, tests, human acceptance and commit fields.

After completion, follow the exact chain:

```text
repo_codex_review
repo_write_codex_review
repo_ship_review
repo_write_stage_commit if ready
repo_write_recover if not ready
```

`repo_codex_review` validates integrity, baseline, authorization, changed
files, connected work, product evidence, technical evidence, and technical
readiness. `repo_write_codex_review` records the state-bound qualitative product
verdict or technical-only not-applicable verdict. Only a current valid
attestation can open the shared ship gate. Historical v1/v2 artifacts remain
reviewable through isolated compatibility paths, but cannot be newly created.

Delegation task files are local ChatGPT working state under `.chatgpt/` and normally should not be committed.

## ChatGPT Handoff Workflow

When the user says "skapa handoff", "create handoff", "skriv handoff", "session handoff", "resume note", "fortsättningsanteckning", "ny chatt context", "överlämning till nästa chatt", or similar private resume-context language, ChatGPT should use `repo_write_handoff`. Do not use generic `repo_write_file` or `repo_write_changes` for this workflow when `repo_write_handoff` is available.

Recommended sequence:

1. Run `repo_git_status`.
2. If the worktree is dirty or changed files affect the next session, run `repo_git_review`.
3. Summarize the session into structured handoff fields.
4. Call `repo_write_handoff`.
5. Treat generated handoff files as local-only working context and do not commit them.

`repo_write_handoff` creates:

- `.chatgpt/handoffs/YYYY-MM-DD-HHmm-<slug>.local.md`
- `.chatgpt/handoffs/current.local.md`

The handoff should be compact, next-step-driven, and useful for restarting work. It should not be a transcript, raw history dump, or public project record. Include dirty-state, recovery notes, commit notes, or review warnings in `current_state`, `risks`, or `next_steps` when that context affects the next session.

Minimal payload:

```json
{
  "repo_id": "example-repo",
  "title": "CSV export implementation handoff",
  "current_state": "The export service and API route are complete; the UI and end-to-end test remain.",
  "why": "The next conversation needs the current implementation state, decisions, and remaining acceptance criteria.",
  "completed_work": ["Added the export service", "Added the authenticated API route"],
  "workflow": ["Review current Git state before editing", "Run the focused export tests after the UI change"],
  "constraints": ["Handoffs are local-only", "Do not commit *.local.md handoff files"],
  "next_steps": [
    {
      "title": "Complete the export UI",
      "goal": "Add the download action and user-facing error state",
      "done_when": "The UI and end-to-end export test pass"
    }
  ],
  "important_files": ["src/export-service.ts", "src/routes/export.ts", "tests/export.test.ts"]
}
```

The MCP server is responsible for local-only path generation, `.local.md` enforcement, `current.local.md`, git metadata, file writing, write policy, and secret/content checks.

If the user explicitly asks for public documentation, durable project knowledge, release notes, or audit notes, do not use the handoff workflow. Use the normal docs/write workflow instead.

## Precise Edit Workflow

Use `replace`, `insert_before`, or `insert_after` when a single exact anchor is safer than rewriting a whole file:

```json
{
  "repo_id": "example-repo",
  "path": "docs/notes.md",
  "action": "replace",
  "find": "old sentence",
  "replace": "new sentence",
  "dry_run": true,
  "reason": "Preview one exact documentation edit"
}
```

The edit fails if `find` is missing or appears more than once. This avoids ambiguous edits.

## Source File Edits

Source file writes are allowed only when the repo write policy allows the target path, for example `src/**`. The default policy allows `.chatgpt/**`, `.codex/**`, `docs/**`, exact root public docs, and exact `.gitignore`, so source edits are rejected unless the user opts in for that repo.

## Multi-File Edit-Pack Workflow

Use `repo_write_changes` when the intended output is a cohesive edit pack across multiple files. Prefer full-file `write` changes when ChatGPT can produce complete final file contents; use `replace`, `insert_before`, and `insert_after` only when an exact anchor is clearer and safer.

```json
{
  "repo_id": "example-repo",
  "changes": [
    {
      "type": "write",
      "path": "docs/feature.md",
      "content": "# Feature\n\nFinal documentation text.\n"
    },
    {
      "type": "replace",
      "path": "src/index.ts",
      "find": "export const enabled = false;",
      "replace": "export const enabled = true;"
    },
    {
      "type": "append",
      "path": "tests/feature.test.ts",
      "content": "\ntest('feature stays enabled', () => {});\n"
    }
  ],
  "reason": "Apply one reviewed feature edit pack"
}
```

Prefer full-file `write` when complete final content is available. Use grouped `edit` when several exact-match edits must be applied to the same existing file without repeating the path in top-level `changes[]`:

```json
{
  "repo_id": "example-repo",
  "changes": [
    {
      "type": "edit",
      "path": "src/app.ts",
      "edits": [
        {
          "type": "replace",
          "find": "const enabled = false;",
          "replace": "const enabled = true;"
        },
        {
          "type": "insert_after",
          "find": "export function run() {",
          "content": "\n  console.log('running');"
        }
      ]
    }
  ],
  "reason": "Apply several exact-match edits to one file"
}
```

Grouped edits read the target file once, apply nested edits in order to in-memory text, and write the file once. Each `find` must appear exactly once at that edit's turn. If any nested edit fails, that file is not written. Repeating the same top-level path in separate `changes[]` entries is still rejected; use one grouped `edit` for same-file exact-match edits.

Recommended sequence:

1. Use read tools to inspect existing files when needed.
2. Call `repo_write_changes` with the complete edit pack.
3. Call `repo_git_review` to inspect changed paths, diff summary, validation readiness, warnings, HEAD, and ready-to-run next tool payloads. Pass `paths[]` only when the review and generated payloads should be scoped to exact current-task paths.
4. If the diff is wrong, use the review-provided `repo_write_recover` payload through the host approval UI.
5. Low-level `repo_git_restore_paths`, `repo_cleanup_paths`, and `repo_write_unstage` remain available when granular control is needed.
6. If validation is enabled and relevant package scripts exist, run `repo_validate` before preparing the local commit. For policy-allowlisted focused tests, pass `test_paths[]`; actual validation saves a redacted `.chatgpt/validation/**` artifact for later review.
7. If the diff is good, use the review-provided actual `repo_write_stage_commit` payload through the host approval UI. Use dry-run only when preview is requested or risk is unclear.
8. If the client blocks the composite commit call, use review-provided granular fallback payloads: `repo_write_stage`, then `repo_write_commit`.

`repo_write_changes` does not stage, commit, reset, checkout, or run shell commands. It validates the complete pack before writing and restores earlier paths if a later filesystem operation fails. Git review remains the safety layer for accepted writes.

If rollback succeeds, the error envelope may include `rolled_back_paths` and `failed_path`. If rollback is incomplete, it additionally includes `applied_paths` and a canonical `repo_write_recover` hint. These values are repo-relative metadata only. They do not include file contents, raw diffs, snippets, secrets, stack traces, absolute paths, or command output.

Successful actual `repo_write_file` and changed `repo_write_changes` calls save a local last-write receipt at `.chatgpt/operations/last-write.json`. The receipt is safe metadata only: tool name, repo id, timestamp, best-effort HEAD SHAs, touched/changed/created/modified repo-relative paths, counts, and summary. It does not store file contents, snippets, raw diffs, prompts, command output, secrets, or absolute paths. Receipt files are local runtime state and are ignored by Git.

Patchsets carry their optional work-session ID into apply and rollback receipts. Rollback requires the original apply ledger entry, its verified HEAD, and the same current and caller-supplied HEAD. After a commit, even a partial one, review the current Git state instead. A patchset applied without a bound HEAD is not eligible for automatic rollback.

If applying a patchset fails partway through, recovery undoes completed changes and removes only empty directories created by that attempt. It leaves later edits in place and reports `PATCHSET_ROLLBACK_DRIFT` for manual review.

Use `repo_last_write` when returning to a write workflow across ChatGPT turns:

```text
repo_write_changes
repo_last_write
repo_git_review
repo_write_recover if bad
repo_write_stage_commit if good
```

`repo_last_write` is read-only. It does not restore, clean up, stage, unstage, commit, or infer recovery payloads. It points back to `repo_git_review`, which remains the source of current git-state payloads.

Review-generated next-tool payloads omit optional `reason` fields by design. This keeps approval payloads smaller and reduces host/client filter friction while preserving explicit paths, `expected_head_sha`, staged-path checks, messages, and dry-run flags.

## Git Recovery Workflow

Use `repo_write_recover` to undo reviewed bad writes with explicit paths from `repo_git_review`.

```text
repo_write_changes
repo_git_review
repo_write_recover from review payloads if the diff is bad
repo_write_stage_commit from review payloads if the diff is good
```

If a bad change is already staged, `repo_git_review` can include the same explicit path in both `unstage_paths` and `restore_paths`. `repo_write_recover` unstages first, then restores the worktree path.

```text
repo_write_changes
repo_git_review
repo_write_recover from review payload with unstage_paths and restore_paths
```

Generated artifacts can be removed through review-provided `cleanup_paths`; cleanup still uses the same `cleanup_allowed_globs` policy as `repo_cleanup_paths`. Cleanup only removes explicit paths and refuses targets tracked by Git, so it is suitable for local ChatGPT artifacts such as untracked `.chatgpt/audits/**`, `.chatgpt/backlog/*.local.md`, or `.chatgpt/codex-runs/**` files but not for public tracked docs.

Safe untracked source, test, or documentation files can be discarded through review-provided `discard_paths` when an experiment should be abandoned instead of committed. Discard is explicit path-only and refuses tracked files, secret candidates, generated/cache/dependency paths, symlinks, and non-regular files.

List each deletion target only once, never alongside its parent directory. Cleanup and discard targets must also be disjoint from `unstage_paths`: unstaging can make an untracked target tracked again. Overlapping targets are rejected before any mutation. On Windows and macOS this includes case aliases, even on case-sensitive volumes.

Cleanup and discard stop if Git cannot verify the owning worktree or index. Neither follows symlinked parents or directory junctions. On Windows, use canonical repository paths: alternate data streams, device names, and trailing spaces or dots are rejected. Changing the spelling or case of a tracked file does not make it safe to delete.

`repo_write_recover` is explicit path-only. It requires `expected_head_sha`, validates operation policy, unstages only `unstage_paths`, restores only `restore_paths`, cleans only `cleanup_paths`, discards only `discard_paths`, and returns best-effort `remaining_changes` and `clean_after`. It does not discover paths internally, reset, checkout, stash, run `git clean`, commit, push, or run shell commands.

Example dry run:

```json
{
  "repo_id": "example-repo",
  "restore_paths": ["docs/feature.md", "src/index.ts"],
  "cleanup_paths": [".chatgpt/tool-tests/generated.md"],
  "expected_head_sha": "0123456789abcdef0123456789abcdef01234567",
  "dry_run": true,
  "reason": "Preview recovering bad write-tool changes"
}
```

`repo_git_restore_paths` is the granular worktree-only restore tool. It rejects broad pathspecs such as `.`, `*`, `-A`, and `--all`, absolute paths, traversal, Git internals, shell-like syntax, and hard-risk secret paths. It runs only fixed `git restore -- <paths>` through `execFile`; it does not run a shell.

It restores worktree changes only. If changes are already staged, use the `repo_write_unstage` payload from `repo_git_review` first, review again, and then restore the now-unstaged worktree paths. It does not run `reset --hard`, `checkout`, `switch`, `clean`, `stash`, `restore --staged`, or `restore --source`.

## Verify A Writable Setup

Use this checklist after enabling writes in local config and refreshing the MCP client tool list:

1. Call `repo_list_roots` and confirm the intended repo appears with the expected `repo_id` and root.
2. Call `repo_write_file` to create a small file under `.chatgpt/tool-tests/`.
3. Optionally use `dry_run: true` first if you want a preview.
4. Call `repo_fetch_file` for the new path and confirm the returned `sha256` matches `new_sha256`.
5. Try a `replace` dry run where `find` appears exactly once.
6. Try one ambiguous `replace` where `find` appears more than once and confirm it fails.
7. Call `repo_git_status` and confirm only the expected smoke-test artifacts are untracked or modified.
8. Call `repo_git_review` and use `repo_write_recover` for any tracked smoke-test files or cleanup-eligible artifacts that should be recovered.
9. Use low-level `repo_git_restore_paths` or `repo_cleanup_paths` only when testing granular fallback behavior.
10. Use dry-run first only when previewing the smoke action.
11. Confirm `repo_git_status` returns a clean worktree.

The smoke test should only touch files under `.chatgpt/tool-tests/` and should not leave committed artifacts behind.

## Non-Goals

GPT Repo MCP does not provide:

- arbitrary shell or command execution;
- automatic push, blind force push, branch deletion, standalone merge, rebase,
  reset, checkout, switch, or stash;
- built-in execution of Codex or another implementation agent inside the public
  MCP server; the optional `run-codex-runner` daemon is a separate local process;
- arbitrary writes outside the configured repository policy; or
- writes to absolute paths, traversal paths, symlink escapes, secret
  candidates, denied globs, device files, sockets, named pipes, binary edit
  targets, or secret-looking resulting content.

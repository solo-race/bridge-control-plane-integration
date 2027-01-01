# Migrating from 0.1.x to 0.2.0

For JSON → TOML, follow the [offline switch and rollback guide](../../docs/config-migration.md).
Existing JSON grants remain supported.

Version 0.2.0 expands the public capability set and removes five overlapping
tool names. Existing repository configuration remains supported, but unknown
configuration fields are now rejected.

## Before upgrading

1. Keep a copy of your current `config.local.json`.
2. Update the checkout and run `corepack pnpm install --frozen-lockfile` from
   the workspace root.
3. Change to `bridge/` and run `corepack pnpm run build`.
4. Run `pnpm run check:config` and remove any unsupported configuration fields
   it reports.
5. Refresh the GPT Repo MCP connector in ChatGPT so it receives the current
   tool schemas.

The normal `pnpm run connect`, `pnpm run connect:secure`, repository ids,
read/write/ship modes, and `gpt-repo`/`connect-gpt` binaries remain supported.

## Moving to execution facts

Refresh the connector schemas. Submit only `repo_id`, raw `prompt` and
`runner` plus optional execution settings. Structured assignments, acceptance
forms, scoring, task gates and integration pathsets are retired. The old
review-write tools and local runner accept/reject commands are no longer used.
Use `repo_codex_review` for stored facts and `repo_git_review` for today's files.

Leave old run directories intact. Readers distinguish historical manifests,
preserve their recorded statuses and reports, and never re-run acceptance or
rebuild missing diffs from the current worktree. Finish in-flight work before
upgrading; historical queue entries are not automatically submitted. If a
new run is needed, check the original operation first and create a fresh task.

## Tool-name changes

| 0.1.x tool | 0.2.0 replacement |
| --- | --- |
| `repo_git_stage` | `repo_write_stage` |
| `repo_git_unstage` | `repo_write_unstage` |
| `repo_git_commit` | `repo_write_commit` |
| `repo_next_action` | `repo_current_work_session` when resuming; `repo_change_plan` for an explicit goal; `repo_git_review` for current Git evidence |
| `repo_plan_review` | `repo_git_review` for current Git state; `repo_semantic_review` for focused semantic risks |

The canonical write-prefixed Git tools preserve the same bounded local
stage/unstage/commit responsibilities. No tool pushes, pulls, deploys, or runs
arbitrary shell commands.

## New optional capabilities

The direct workflow does not require every new tool. Continue to use the normal
path:

1. inspect with the bounded read tools;
2. edit with `repo_write_file` or `repo_write_changes`;
3. validate with `repo_validate`;
4. review with `repo_git_review`; and
5. supply explicit paths and expected HEAD for a local commit or recovery.

Context maps, symbol/code indexing, patchsets, work sessions, delegation,
operation ledgers, failure diagnosis, and standalone semantic review are
specialist capabilities to use only when the task benefits from them.

## Intentionally not included

The OSS server supports delegation artifacts and review, but it does not
execute implementation agents, load provider integrations, schedule external
work, or ship project-specific development utilities. External execution
remains a separate user-owned integration.

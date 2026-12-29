# Error Codes

Use this reference when troubleshooting a tool call or integrating an MCP
client with GPT Repo MCP.

This inventory documents the stable error codes returned through the shared
error envelope.

All tool errors return:

```json
{
  "ok": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Sanitized message",
    "retryable": false,
    "diagnostics": {
      "rolled_back_paths": ["docs/example.md"],
      "failed_path": "src/example.ts",
      "recovery_hint": "Run repo_git_review and use its repo_write_recover payload for paths whose rollback failed."
    }
  }
}
```

`error.diagnostics` is optional. Some write and git-operation errors include safe machine-readable diagnostics such as repo-relative applied or rolled-back paths, HEAD SHAs, or recovery hints. Diagnostics never include file contents, snippets, raw diffs, secret values, absolute paths, environment values, raw command output, or stack traces.

## Inventory

| Code | Meaning |
| --- | --- |
| `UNKNOWN_REPO` | The requested `repo_id` is not registered as an approved repository root. |
| `ABSOLUTE_PATH_REJECTED` | A repo-relative path field received an absolute path. |
| `PATH_TRAVERSAL_REJECTED` | A path attempted to traverse outside the approved repository root. |
| `SYMLINK_ESCAPE_REJECTED` | A path escaped the approved repository root, the root moved, or a write, patchset, cleanup or transfer path used a symlinked parent. |
| `UNSUPPORTED_FILE_TYPE` | The resolved path is not a supported regular file. |
| `BINARY_FILE_REJECTED` | A file read was blocked because the target appears to be binary. |
| `SECRET_CANDIDATE_BLOCKED` | An operation encountered a protected path or secret-looking content. Recursive cleanup also checks descendants before deleting anything. |
| `DEFAULT_EXCLUDE_BLOCKED` | A file read was blocked by default exclude policy. |
| `SIZE_LIMIT_EXCEEDED` | A file read or bounded Git inspection exceeded its byte limit. Cleanup stops without deleting when the tracked-path listing exceeds 128 KiB. |
| `WRITE_DISABLED` | A write was requested for a repo that has not enabled `writes.enabled`. |
| `WRITE_DENIED_GLOB` | A write target matched a configured denied glob or secret-sensitive path. |
| `WRITE_NOT_ALLOWED_GLOB` | A write target did not match the repo's configured allowed write globs. |
| `WRITE_STALE_EXPECTED_SHA` | Supplied `expected_old_sha256` did not match the current file SHA-256. |
| `WRITE_PARENT_MISSING` | The target parent directory does not exist and `create_dirs` was not enabled. |
| `WRITE_TARGET_EXISTS` | Supplied `expected_missing` required a missing target, but the path already exists. |
| `WRITE_TARGET_MISSING` | An edit action was requested for a path that does not exist. |
| `WRITE_CONTENT_REQUIRED` | `content` or `replace` was required for the requested write action. |
| `WRITE_FIND_REQUIRED` | `find` was required for the requested exact-match edit action. |
| `WRITE_FIND_NOT_FOUND` | The requested `find` text was not present in the target file. |
| `WRITE_FIND_NOT_UNIQUE` | The requested `find` text appeared more than once in the target file. |
| `OPERATIONS_DISABLED` | Operations are disabled, or a Git remote action was requested without [ship-mode operations](SETUP.md#git-remote-setup). |
| `GIT_STAGE_DISABLED` | Git stage or unstage was requested without stage operations enabled. |
| `GIT_COMMIT_DISABLED` | Git commit was requested without commit operations enabled. |
| `GIT_HEAD_MISMATCH` | HEAD did not match `expected_head_sha`, or the local branch or HEAD changed during pull. |
| `GIT_MERGE_CONFLICT` | Pull stopped with conflicts. Resolve and finish the merge locally or run `git merge --abort` locally before retrying. |
| `GIT_OPERATION_PATHS_REQUIRED` | A git operation requiring explicit paths received an empty path list. |
| `GIT_OPERATION_TOO_MANY_PATHS` | A git operation exceeded `operations.max_paths_per_operation`. |
| `GIT_OPERATION_UNSAFE_PATHSPEC` | A git pathspec was broad, shell-like, Git-internal, or otherwise unsafe. Absolute paths, traversal, `.env`, and hard-risk secret paths are also rejected by path and secret policy. |
| `GIT_STAGED_PATHS_MISMATCH` | Actual staged paths did not exactly match `expected_staged_paths`. |
| `GIT_NOTHING_STAGED` | Commit was requested when there were no staged changes. |
| `GIT_COMMIT_MESSAGE_INVALID` | Commit message was empty or looked like command syntax rather than a local commit message. |
| `CLEANUP_DISABLED` | Cleanup was requested without both `operations.enabled` and `operations.cleanup_enabled`. |
| `CLEANUP_PATHS_REQUIRED` | Cleanup received an empty path list. |
| `CLEANUP_UNSAFE_PATH` | Cleanup target was broad, unsafe, Git-internal, or would remove a nested repository. |
| `CLEANUP_TRACKED_PATH` | Git tracks the cleanup target or one of its descendants. If Git cannot reliably determine tracking, cleanup stops with `GIT_ERROR` or `SIZE_LIMIT_EXCEEDED`. |
| `CLEANUP_NOT_ALLOWED_GLOB` | Cleanup target did not match `operations.cleanup_allowed_globs`. |
| `VALIDATION_ERROR` | Tool input failed validation, such as invalid regex syntax or missing required read targets. For an expired service-log cursor, restart without the cursor. |
| `SERVICE_LOGS_DISABLED` | The Bridge operator has not enabled host-wide service log access. |
| `SERVICE_LOGS_UNAVAILABLE` | The platform is unsupported or the selected log cannot be read. Check the [local log source and permissions](SETUP.md#read-only-service-logs). |
| `VALIDATION_DISABLED` | Repository validation is disabled because operations validation has not been explicitly enabled. |
| `VALIDATION_PROFILE_UNAVAILABLE` | Requested validation profile could not be resolved from an npm script or supported safe project runner. |
| `VALIDATION_NODE_RUNTIME_UNAVAILABLE` | Repository requests an exact Node.js version, but no matching safe installed runtime exists under a supported manager root. |
| `RUNNER_LOCK_ACTIVE` | A delegation run lock is already held by an active worker or fresh replacement guard. The error is retryable and may include safe lock metadata such as `run_id`, `owner_id`, and `updated_at`. |
| `RUNNER_DAEMON_ACTIVE` | A live runner daemon or supervisor publisher already owns the repository's supervisor state, or another writer currently holds its bounded publication mutex. |
| `RUNNER_RUN_ID_INVALID` | A runner run id or runner manifest was invalid, mismatched its directory, or referenced non-canonical run artifact paths. |
| `RUNNER_CONFIG_INVALID` | The delegation runner configuration is missing required settings or is invalid for the requested operation. Runner startup or a tool call that uses this configuration (such as `repo_steer_codex_turn`) may be rejected. |
| `RUNNER_STEER_REJECTED` | The selected run is not eligible for steering, its active turn does not match the binding, or Control Plane rejected the target. |
| `RUNNER_STEER_RECEIPT_UNKNOWN` | The Bridge could not confirm the steer receipt and did not resend the message. Inspect Control Plane before attempting another steer. |
| `WORK_SESSION_REPO_MISMATCH` | Requested work-session state belongs to a different repository id. |
| `GIT_ERROR` | A Git operation failed. Remote actions omit raw Git output, which may contain credentials. Check the configured remote, Git access, and branch state before retrying. |
| `INTERNAL_ERROR` | An unexpected failure was sanitized before returning to the caller. |

## Non-Envelope Skip Reasons

Some successful tools also return stable warning or skip reason strings inside their existing success output shapes. For example, `repo_read_many.skipped[].reason` may contain file policy codes such as `SECRET_CANDIDATE_BLOCKED`, `BINARY_FILE_REJECTED`, or the read-many limit reason `MAX_TOTAL_BYTES_EXCEEDED`.

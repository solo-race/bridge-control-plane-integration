# One CLI, two authority boundaries

Decision: keep one Git tree, one operator command (`gpt-repo`), and two
independently testable modules. Bridge owns repository exposure, policy, review,
and command routing. The control plane owns sessions, scheduling, and evidence
of execution. Both modules use TypeScript, Node.js and the same pnpm workspace,
but compile separately. The Bridge runner still communicates with the control
plane over MCP stdio, not by importing its implementation or opening its
SQLite database. Neither module is a Git submodule.

## Which surface owns an action?

| Action | Interface | Authority |
| --- | --- | --- |
| Grant/revoke/list/check remote repositories | Operator: `gpt-repo mcp add/remove/list/check/doctor` | One Bridge config. Never an agent-callable path grant. |
| Serve remote requests | Operator: `gpt-repo mcp http/stdio` | Bridge's existing MCP profiles, not a generic process launcher. |
| Explore, read, patch, validate, inspect Git, review/ship | Bridge MCP repository tools; `gpt-repo tools catalog/invoke` for direct clients | Only configured repository IDs and their existing capabilities. |
| Delegate remotely | Bridge MCP task prepare/write, runs, reply, steer and review tools | Existing Delegation v3 scope, write rules and evidence. Stdio delegation remains opt-in. |
| Enable automatic remote execution, run/cancel configured tasks | Operator: `gpt-repo runner add/remove/list/start/run/cancel` | Execution is opt-in, a subset of exposed repos. The runner consumes queued work, not arbitrary MCP commands. |
| Execute a prompt locally and inspect or control its session | CLI only: `gpt-repo delegate run/submit/list/status/wait/pending/reply/steer/cancel/worker` | Current Git worktree. No Bridge config, registration, public MCP call, or remote worker required for a foreground run. |
| Manage central worker, diagnostics, hooks and services | CLI only: `gpt-repo plane worker/admin/hooks/service` | Trusted operator, fixed entrypoints. No public tool to install hooks or start services. |
| Control an existing remote execution | Private control-plane MCP over stdio | Keep the existing protocol for the Bridge runner and trusted clients. Never proxy the entire control-plane surface to remote Bridge callers. |

Compatibility binaries remain supported. The unified entrypoint preserves
stdin, stdout, signals, exit codes and the caller's working directory. It
dispatches fixed actions with argument vectors, never shell fragments. By
default it runs compiled control-plane scripts with its own Node executable,
resolving the scripts from the installation, not the target worktree.

## Bind by origin, not request data

- **Remote:** the operator supplies the config. Ship registration grants membership but does not
  enable the global runner. Only `delegation_runner.repos` grants delegation. Use the same canonical paths for the unified worker and
  runner; no second hand-maintained project list. Revoking exposure also
  removes runner membership. Restart long-lived services after config changes.
  Standalone control-plane deployments keep their existing configuration.
  Remote paths and IDs never fall back to the server's current directory.
- **Local:** resolve the caller's Git worktree, including linked worktrees and
  nested directories. Ignore Git root overrides. Reject non-worktrees and
  foreign targeting instead of falling back to another directory. Bind the
  control plane to that one root in memory and keep its durable state outside
  the checkout, separate per canonical worktree and separate from remote state.
  No remote registry mutation, discovery via a parent directory, or authority
  from a config file found in the target checkout. Local prompts do not grant
  extra sandbox permissions or bypass remote review.
- **Execution:** the local CLI uses the existing service directly, not an MCP
  loopback. A foreground run owns execution until settlement; a workspace
  worker supports queued submissions and live interaction. Follow-up commands
  resolve operation IDs in that worktree's state only. Never redispatch a
  prompt to inspect its status or treat a submission acknowledgement as success.

## What counts as success?

A session result is **delivery**, not an assertion that the work is correct.
Use the same rule for live and recovered task operations:

1. Keep queued, running and waiting states nonterminal. An explicit runtime
   failure, interruption or timeout takes precedence over partial output.
2. On trusted settlement, look for output from **this attempt**: nonblank
   assistant output, a produced plan, or recorded tool/artifact output. Do not
   parse prose, require JSON, or infer delivery from a label chosen by the
   model. A previous turn, user input, a start acknowledgement, token usage,
   an empty reply or a progress heartbeat is not a result.
3. Complete a settled task with evidence; fail a settled empty task with
   `no_session_result`. Decide before display truncation. Pure control
   acknowledgements (such as a message-free fork) are not task attempts.
4. Keep optional report parsing and repository verification separate.
   For new queued Bridge tasks the runner freezes
   runtime and Git evidence. The agent reports in prose. Execution may complete
   without passing tests, user acceptance or commit permission. See
   [Bridge outcomes](../bridge/docs/DELEGATION_ARTIFACTS.md#observations-and-outcomes).

## Acceptance checks

Exercise the built CLI from an unregistered worktree, including a subdirectory
and another worktree. Prove its output is usable without registration, cannot
be retrieved by the other worktree, and does not change the remote allowlist.
Test both runtime protocols with local fixtures, including empty and failed
turns, non-JSON output and prior-session data. Verify the existing MCP surface,
remote authorization, historical evidence isolation, and both modules' builds and tests.

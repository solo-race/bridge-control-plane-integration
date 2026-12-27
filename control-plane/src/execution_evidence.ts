import { isObject, sha256, type Payload } from "./common.js";

function simple_command(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  const command = raw.trim().replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c (['"])([^'"]+)\1$/, "$2");
  if (/[\r\n;&|<>$`\\]/.test(command)) return null;
  return command.replace(/^(corepack )?(pnpm|npm|yarn|bun) --(?:dir|prefix) [\w./-]+ /, "$1$2 ");
}

// Only classify directly observed test invocations. A pipeline, collection
// request, help screen or prose claim cannot establish a test result.
export function test_command(raw: unknown): string | null {
  const command = simple_command(raw);
  if (!command || /\s['"]?(?:--(?:help|version|collect-only|co|listTests|list-tests|list|dry-run|no-run|if-present|showConfig|printConfig|passWithNoTests)|-[hV])(?=[='"\s]|$)/.test(command)
    || /^(?:npx |pnpm exec )?vitest (?:list|bench|init|related)(?:\s|$)/.test(command)) return null;
  return command.match(/^(?:(?:corepack )?(?:pnpm|npm|yarn|bun)(?: run)? test|(?:uv run |python3? -m )?pytest|(?:npx |pnpm exec )?(?:vitest(?: run)?|jest)|(?:cargo|go|dotnet) test|node --test)(?=\s|$)/)?.[0] ?? null;
}

// Name common operations without recording paths, arguments or arbitrary
// executable names. Unrecognized invocations remain anonymous commands.
export function command_label(raw: unknown): string | null {
  return simple_command(raw)?.match(/^(?:git (?:status|diff|log|show|add|commit|restore|switch|branch|fetch|pull|push)|(?:corepack )?(?:pnpm|npm|yarn|bun)(?: run)? (?:build|lint|typecheck|install)|(?:cargo|go|dotnet) build|tsc|eslint|rg|grep|cat|ls|find|sed|apply_patch)(?=\s|$)/)?.[0] ?? null;
}

export function observed_action(item: Payload, failed = false) {
  let kind: string;
  switch (item.type) {
    case "commandExecution": kind = "command"; break;
    case "fileChange": kind = "write"; break;
    case "webSearch": kind = "search"; break;
    case "imageGeneration": kind = "image"; break;
    case "collabAgentToolCall": kind = "agent"; break;
    case "mcpToolCall": case "dynamicToolCall": kind = "tool"; break;
    default: return;
  }
  const exitCode = Number.isSafeInteger(item.exitCode) ? item.exitCode : null;
  const durationMs = Number.isSafeInteger(item.durationMs) && item.durationMs >= 0 ? item.durationMs : null;
  const error = failed || item.isError || item.result?.isError || item.error || item.success === false
    || ["failed", "declined", "cancelled", "canceled", "aborted", "interrupted", "timed_out", "error"].includes(item.status)
    || (exitCode != null && exitCode !== 0);
  const success = exitCode === 0 || item.success === true || item.isError === false
    || ["completed", "succeeded", "success"].includes(item.status);
  return {
    key: typeof item.id === "string" && item.id ? sha256(item.id) : null,
    kind, outcome: error ? "failed" : success ? "succeeded" : "unknown",
    test: kind === "command" ? test_command(item.command) : null,
    command: kind === "command" ? command_label(item.command) : null,
    exitCode, durationMs,
  };
}

export type ObservedAction = NonNullable<ReturnType<typeof observed_action>>;

// No raw ids, arguments, commands, output, or assistant text are persisted
// here. Item ids correlate a completion event with its later turn snapshot.
export function append_actions(previous: Payload | undefined, items: ObservedAction[] | undefined, at: string) {
  if (!items?.length) return previous;
  const actions = [...(previous?.actions ?? [])];
  let truncated = previous?.truncated ?? false;
  for (const item of items) {
    if (item.key && actions.some(action => action.key === item.key)) continue;
    actions.push({ ...item, observedAt: at });
    if (actions.length > 64) {
      actions.shift();
      truncated = true;
    }
  }
  return { actions, truncated };
}

export function pi_action(record: Payload, command?: { test: string | null; label: string | null }) {
  const isCommand = record.toolName === "bash" || command != null;
  const result = isObject(record.result) ? record.result : {};
  const action = observed_action({
    type: isCommand ? "commandExecution" : "dynamicToolCall", id: record.toolCallId, isError: record.isError,
    exitCode: result.exitCode ?? result.details?.exitCode, durationMs: record.durationMs,
  })!;
  if (isCommand) {
    action.test = command ? command.test : test_command(record.args?.command);
    action.command = command ? command.label : command_label(record.args?.command);
  }
  if (record.toolName === "read") action.kind = "read";
  if (["write", "edit"].includes(record.toolName)) action.kind = "write";
  if (["grep", "find", "ls"].includes(record.toolName)) action.kind = "search";
  return action;
}

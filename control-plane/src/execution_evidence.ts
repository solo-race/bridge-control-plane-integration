import { isObject, sha256, type Payload } from "./common.js";

// Only classify simple, directly observed test commands. A pipeline, a
// conditional or a prose claim cannot establish the test process's outcome.
export function test_command(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  const command = raw.trim().replace(/^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh -l?c '([^']+)'$/, "$1");
  if (/[\r\n;&|<>$`\\]/.test(command)) return null;
  return command.match(/^(?:(?:corepack )?(?:pnpm|npm|yarn|bun)(?: --(?:dir|prefix) [\w./-]+)?(?: run)? test|(?:uv run |python3? -m )?pytest|(?:npx |pnpm exec )?(?:vitest(?: run)?|jest)|(?:cargo|go|dotnet) test|node --test)(?=\s|$)/)?.[0]
    .replace(/ --(?:dir|prefix) [\w./-]+/, "") ?? null;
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
    || ["failed", "declined", "cancelled", "interrupted", "error"].includes(item.status) || (exitCode != null && exitCode !== 0);
  const success = exitCode === 0 || item.success === true || item.isError === false
    || ["completed", "succeeded", "success"].includes(item.status);
  return {
    key: typeof item.id === "string" && item.id ? sha256(item.id) : null,
    kind, outcome: error ? "failed" : success ? "succeeded" : "unknown",
    test: kind === "command" ? test_command(item.command) : null,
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

export function pi_action(record: Payload, command: string | null) {
  const isCommand = record.toolName === "bash" || command != null;
  const result = isObject(record.result) ? record.result : {};
  const action = observed_action({
    type: isCommand ? "commandExecution" : "dynamicToolCall", id: record.toolCallId, isError: record.isError,
    exitCode: result.exitCode ?? result.details?.exitCode, durationMs: record.durationMs,
  })!;
  if (isCommand) action.test = command ?? test_command(record.args?.command);
  if (record.toolName === "read") action.kind = "read";
  if (["write", "edit"].includes(record.toolName)) action.kind = "write";
  if (["grep", "find", "ls"].includes(record.toolName)) action.kind = "search";
  return action;
}

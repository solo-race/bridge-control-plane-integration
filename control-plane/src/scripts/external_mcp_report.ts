import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, normalize } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { canonical_json, isObject, type Payload } from "../common.js";
import { OPERATION_TERMINAL_STATUSES } from "../statuses.js";
import {
  REPO_ROOT, current_git_commit, local_mcp_entry_env, post_daemon, utc_now, work_paths,
} from "./external_mcp_common.js";

const SANDBOX_NAMES = ["TestProject1", "TestProject2", "TestProject3"];

function split_path_list(value: string): string[] {
  return value.split(value.includes(";") ? ";" : delimiter).map(item => item.trim()).filter(Boolean);
}

export function discover_sandboxes(root = REPO_ROOT, env = process.env): string[] {
  if (env.CODEX_MCP_TEST_SANDBOXES) return split_path_list(env.CODEX_MCP_TEST_SANDBOXES).map(item => normalize(item));
  const under = (dir: string) => SANDBOX_NAMES.map(name => join(dir, name));
  if (env.CODEX_MCP_TEST_PROJECT_ROOT) return under(env.CODEX_MCP_TEST_PROJECT_ROOT);
  const roots = env.CODEX_ALLOWED_ROOTS || local_mcp_entry_env(root).CODEX_ALLOWED_ROOTS || "";
  for (const dir of split_path_list(roots)) {
    const paths = under(dir);
    if (paths.every(path => existsSync(path))) return paths;
  }
  return under(join(root, "work", "mcp-test-sandboxes"));
}

export function effective_allowed_roots(explicit?: string[], root = REPO_ROOT, env = process.env): string[] | null {
  if (explicit?.length) return explicit;
  if (env.CODEX_ALLOWED_ROOTS) return null;
  const configured = local_mcp_entry_env(root).CODEX_ALLOWED_ROOTS;
  if (configured) return configured.split(";").filter(item => item.trim());
  const parents = new Set(discover_sandboxes(root, env).filter(path => existsSync(path)).map(path => dirname(path)));
  return parents.size ? [...parents].sort() : null;
}

export function stamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate()) + "_"
    + pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
}

export function quick_write_prompt(id: string): string {
  return `MCP LIVE TEST / SANDBOX PROJECT / OK TO MODIFY FILES

Это короткий durable-matrix smoke, не long-running stress.
Работай только внутри текущего тестового проекта.
Не выполняй Start-Sleep, Timeout, ожидания 5-10 минут или другие искусственные задержки.
Если локальные тестовые файлы предлагают долгие ожидания, не следуй им в этом quick-сценарии.
Создай каталог live_parallel_test/${id}.
Создай файл quick_result.json с JSON-полями: scenarioId="${id}", completed=true, filesCreated=["quick_result.json"].
Не запрашивай подтверждений.`;
}

export function evidence(value: unknown, max_chars = 1000): string {
  return JSON.stringify(value ?? null).slice(0, max_chars);
}

export function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function active_slots(queue: Payload): number | null {
  if (queue.ok === false || queue.result?.ok === false || queue.result?._mcpIsError) return null;
  return count(queue.result?.queueSummary?.activeTurnSlots);
}

export interface LiveOptions {
  scenario: string;
  archive_report?: boolean;
  stress_sleep_seconds?: number;
  stress_sleep_count?: number;
  stress_timeout_seconds?: number;
  poll_interval_seconds?: number;
  root?: string;
  sandboxes?: string[];
  post?: typeof post_daemon;
  print?: (result: Payload) => void;
}

interface StartChat {
  project_id: string; path: string; label: string; message: string;
  agent_id: string; resource_keys: string[]; cost_class?: string;
}

// The CLI constructs this only for an explicitly requested run-live-test. All
// scenario commands use the authenticated development daemon, never direct RPC.
export class LiveRun {
  readonly root: string;
  readonly report: string;
  readonly sandboxes: string[];
  readonly post: typeof post_daemon;
  readonly print: (result: Payload) => void;
  private index = 1;

  constructor(readonly options: LiveOptions) {
    this.root = options.root ?? REPO_ROOT;
    this.report = join(this.root, "corrective_action_plan.md");
    this.sandboxes = options.sandboxes ?? discover_sandboxes(this.root);
    this.post = options.post ?? post_daemon;
    this.print = options.print ?? (result => console.log(JSON.stringify(result, null, 2)));
  }

  initialize_report(): void {
    let archived: string | null = null;
    if (this.options.archive_report && existsSync(this.report)) {
      const dir = join(this.root, "work", "corrective_action_plan_archive");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      archived = join(dir, stamp() + ".md");
      copyFileSync(this.report, archived);
    }
    this.index = 1;
    writeFileSync(this.report, [
      "# Corrective Action Plan", "", "## External MCP Client Live Test", "",
      "- Started at: `" + utc_now() + "`",
      "- Scenario: `" + this.options.scenario + "`",
      "- Git commit: `" + (current_git_commit(this.root) ?? "None") + "`",
      "- External client state: `" + work_paths(this.root).state + "`",
      "- Archived previous report: `" + (archived ?? "none") + "`", "", "## Findings", "",
      "| ID | severity | area/tool | scenario | expected | actual | evidence | reproduction steps | suspected cause | workaround | status |",
      "|---|---|---|---|---|---|---|---|---|---|---|", "", "## Test Log", "",
    ].join("\n"), { mode: 0o600 });
  }

  start(description: string): void {
    const previous = readFileSync(this.report, "utf8");
    for (const match of previous.matchAll(/\|\s*F-(\d{3,})\s*\|/g)) this.index = Math.max(this.index, Number(match[1]) + 1);
    appendFileSync(this.report, "- `" + utc_now() + "` Starting external-client " + description + ".\n");
  }

  finding(area: string, scenario: string, expected: string, actual: string, detail: string, severity = "S2"): void {
    const row = [
      "F-" + String(this.index++).padStart(3, "0"), severity, area, scenario, expected, actual, detail,
      "Run `node dist/scripts/external_mcp_client.js run-live-test --scenario " + this.options.scenario + "`.",
      "unknown", "inspect scoped diagnostics or fix client/MCP config", "open",
    ].map(value => value.replaceAll("\n", "<br>").replaceAll("|", "\\|"));
    appendFileSync(this.report, "| " + row.join(" | ") + " |\n");
  }

  public_response_findings(area: string, scenario: string, response: unknown): void {
    const payload = JSON.stringify(response ?? null);
    const patterns: [RegExp, string, string][] = [
      [/[A-Z]:[\\/](?!CodexProjects[\\/](?:TestProject1|TestProject2|TestProject3)\b)[^"'\s|<>]+/i, "raw non-sandbox Windows path", "S2"],
      [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i, "email address", "S0"],
      [/\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token)\b/i, "token-like key", "S0"],
    ];
    for (const [pattern, label, severity] of patterns) {
      if (pattern.test(payload)) this.finding(area, scenario, "public MCP response is agent-safe and redacted",
        "response contains " + label, label, severity);
    }
  }

  tool_error(area: string, scenario: string, expected: string, response: Payload): boolean {
    const data = response.result ?? {};
    if (!data._mcpIsError && data.ok !== false) return false;
    const error = data.error ?? {};
    const summary = isObject(error) ? (error.code || "error") + ": " + (error.message || data.status || "None")
      : data.status || "tool error";
    this.finding(area, scenario, expected, summary, evidence(data.error || data));
    return true;
  }

  finish(result: Payload, summary: Payload, title?: string, max_chars = 50_000): Payload {
    if (title) {
      let text = JSON.stringify(JSON.parse(canonical_json(result)), null, 2);
      if (text.length > max_chars) text = text.slice(0, max_chars) + "\n...<truncated by external MCP client>...";
      appendFileSync(this.report, "\n## " + title + " Payload\n\n```json\n" + text + "\n\n```\n");
    }
    const findings = readFileSync(this.report, "utf8").match(/\|\s*F-\d{3,}\s*\|/g)?.length ?? 0;
    this.print({ ok: true, report: this.report, findings, ...summary });
    return result;
  }

  tool(name: string, args: Payload, timeout_seconds: number, grace = 10): Promise<Payload> {
    return this.post("/tools/call", { name, arguments: args, timeout_seconds }, {
      timeout_seconds: timeout_seconds + grace, root: this.root,
    });
  }

  async start_idle_scenario(title: "Durable Matrix" | "Parallel Stress") {
    const scenario = title.toLowerCase();
    this.start(scenario + " scenario");
    const queue = await this.tool("codex_get_queue_status", {}, 10);
    const result: Payload = { initialQueue: queue, initialConcurrency: await this.tool("codex_get_concurrency_status", {}, 10) };
    const slots = active_slots(queue);
    if (slots === 0) return { result, ready: true };
    const reason = slots === null ? "unknown active slots" : "active work present";
    this.finding("codex_get_queue_status", scenario + " safety gate", "no active turn slots before starting " + scenario,
      reason, evidence(queue.result?.queueSummary ?? {}), "S1");
    return { result: this.finish(result, { ok: false, reason }, title, 30_000), ready: false };
  }

  list_projects_args(): Payload {
    return { compact: true, refresh: true, roots: this.sandboxes, limit: 50 };
  }

  project_ids_from_list(data: Payload): Record<string, string> {
    const byName = new Map<string, string>();
    for (const project of data.projects || []) {
      if (!isObject(project)) continue;
      const id = project.projectId || project.project_id;
      if (project.name && id) byName.set(String(project.name), String(id));
    }
    return Object.fromEntries(this.sandboxes.map(path => [basename(path), byName.get(basename(path)) ?? ""]));
  }

  async project_ids() {
    return this.project_ids_from_list((await this.tool("codex_list_projects", this.list_projects_args(), 30)).result ?? {});
  }

  submit_start_chat({ project_id, path, label, message, agent_id, resource_keys, cost_class = "normal" }: StartChat) {
    return this.tool("codex_submit_task", {
      operation_type: "start_chat", project_id, cwd: path, message, title: "MCP LIVE TEST " + label,
      client_request_id: "external-live:" + label, agent_id, resource_keys, sandbox: "danger-full-access",
      approval_policy: "never", thread_mode: "new_thread", dedup_policy: "allow_parallel_with_resource_keys",
      estimated_cost_class: cost_class, timeout_seconds: 60,
    }, 30);
  }

  async poll_statuses(operations: Record<string, string>, { timeout, interval, durable, sample }: {
    timeout: number; interval: number; durable?: boolean; sample?: (statuses: Record<string, Payload>) => Promise<void>;
  }): Promise<Record<string, Payload>> {
    const deadline = performance.now() + timeout * 1000;
    const statuses: Record<string, Payload> = {};
    while (Object.keys(operations).length && performance.now() < deadline) {
      for (const [name, operation_id] of Object.entries(operations)) {
        statuses[name] = await this.tool("codex_get_operation_status", {
          operation_id, last_messages: 3, message_max_chars: 3000, progress_events: 10,
          ...(!durable && { progress_max_chars: 2000 }),
        }, 15);
        if (durable) this.public_response_findings("codex_get_operation_status", "durable status response safety " + name, statuses[name].result);
      }
      await sample?.(statuses);
      if (Object.values(statuses).every(status => OPERATION_TERMINAL_STATUSES.has(status.result?.status))) break;
      await sleep(interval * 1000);
    }
    return statuses;
  }
}

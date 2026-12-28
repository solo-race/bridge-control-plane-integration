import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished } from "vitest";
import { ServerConfig, project_id_for_path } from "../src/config.js";
import { ToolService } from "../src/tools.js";

export function fixture_executable(root: string, name: "pi_rpc" | "codex_app_server"): string {
  const script = join(import.meta.dirname, "fixtures", name + ".ts");
  if (process.platform !== "win32") return script;
  const launcher = join(root, name + ".cmd");
  writeFileSync(launcher, '@echo off\n"' + process.execPath + '" "' + script + '" %*\n');
  return launcher;
}

// A Windows fixture can still have open Git files or a busy cwd just after exit.
export function remove_fixture(root: string) {
  return rm(root, { recursive: true, force: true, maxRetries: process.platform === "win32" ? 5 : 0 });
}

/** Isolate even optional history, logging inputs and runtime executables. */
export function service_fixture(options: ConstructorParameters<typeof ServerConfig>[0] = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "plane-service-")));
  const projects = join(root, "projects");
  const project = join(projects, "Project");
  const sessions_dir = join(root, "sessions");
  mkdirSync(project, { recursive: true });
  mkdirSync(sessions_dir);
  const config = new ServerConfig({
    allowed_roots: [projects], projects_root: projects, projects_registry_path: join(root, "projects.json"),
    state_db_path: join(root, "plane.sqlite"), codex_home: join(root, ".codex"),
    codex_state_db: join(root, "state.sqlite"), codex_logs_db: join(root, "logs.sqlite"),
    sessions_dir, archived_sessions_dir: join(root, "archive"), kb_history_projects_root: join(root, "kb"),
    deepseek_env_path: join(root, ".env"), deepseek_summary_enabled: false,
    codex_binary_path: fixture_executable(root, "codex_app_server"), ...options,
  });
  const service = new ToolService(config);
  onTestFinished(async () => {
    await service.close();
    await remove_fixture(root);
  });
  return { service, config, storage: service.storage, root, project, project_id: project_id_for_path(project) };
}

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync } from "node:fs";
import { lstat, unlink, writeFile } from "node:fs/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { stringify } from "smol-toml";
import { parseConfigDocument } from "../config/document.mjs";
import { withConfigLock } from "../config/lock.js";
import { RepoReaderConfigSchema, type RepoReaderConfigDocument } from "../config/schema.js";
import { readConfigDocument } from "../config/store.js";
import { validateConfigDocument } from "../config/validation.js";
import { DelegationSupervisorStore, isOwnedProcessLive } from "../delegation/supervisor-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { TERMINAL_RUNNER_STATUSES } from "../delegation/artifact-contracts.js";
import { checkMigrationRouting } from "../runner/steering-runtime.js";
import { RootRegistry } from "../services/root-registry.js";
import { hasShipOperations } from "../policies/operations-defaults.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { bridgeStateId } from "../config/state-id.js";
import { planeBinary, planeCommand } from "./plane-path.js";

type Io = { env: NodeJS.ProcessEnv; stdout: (line: string) => void };

export async function migrateConfig(source: string, args: string[], io: Io) {
  const { values } = parseArgs({ args, options: {
    write: { type: "boolean" }, "confirm-idle": { type: "boolean" }, "grant-ship": { type: "boolean" },
    "allow-missing-db": { type: "boolean" }
  } });
  if (!/\.json$/i.test(source)) throw new Error("Select the original JSON file with --config.");
  const target = source.slice(0, -4) + "toml";
  if (!values.write) return convert();
  if (!values["confirm-idle"]) throw new Error("Drain tasks and stop Bridge, Runner and Worker first; then pass --confirm-idle.");
  return withConfigLock(source, () => withConfigLock(target, convert));

  async function convert() {
    const raw = await readConfigDocument(source);
    const original = await validateConfigDocument(raw, source);
    if (original.issues.length) throw new Error(original.issues[0].message);
    const document = structuredClone(raw) as RepoReaderConfigDocument;
    const runner = document.delegation_runner ??= {};
    runner.state_id ??= bridgeStateId(source);
    const members = runner.repos ??= [];
    for (const [index, repo] of (document.repos ?? []).entries()) {
      const effective = original.config!.repos[index];
      const ship = hasShipOperations(effective.operations) && effective.writes?.enabled;
      // Compact only exact presets. A custom glob/limit or legacy validation
      // opt-out must survive unchanged, even if it looks like ship.
      if (!repo.mode) {
        const mode = ship ? "ship" : effective.writes?.enabled ? "write" : "read";
        const preset = RepoReaderConfigSchema.parse({ repos: [{ ...repo, writes: undefined, operations: undefined, mode }] }).repos[0];
        if (isDeepStrictEqual({ ...effective, mode }, preset)) {
          delete repo.writes;
          delete repo.operations;
          repo.mode = mode;
        }
      }
      if (values["grant-ship"] && ship && !members.includes(repo.repo_id)) members.push(repo.repo_id);
    }
    const text = stringify(document);
    const result = await validateConfigDocument(parseConfigDocument(target, text), target);
    if (result.issues.length) throw new Error(result.issues[0].message);
    const expected = RepoReaderConfigSchema.parse(document);
    if (!isDeepStrictEqual(expected, result.config)) throw new Error("TOML round-trip changed the configuration.");
    io.stdout(JSON.stringify({ source, target, state_id: runner.state_id, repos: expected.repos.length, delegated: members }));
    try {
      const entry = await lstat(target);
      if (!entry.isFile() || !isDeepStrictEqual(expected, RepoReaderConfigSchema.parse(await readConfigDocument(target)))) {
        throw new Error("Conflicting TOML target. Review and move it aside manually; refusing to overwrite.");
      }
      io.stdout("Already migrated; unchanged.");
      return 0;
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
    if (!values.write) {
      io.stdout("Validated preview only. Drain and stop services before --write --confirm-idle.");
      return 0;
    }
    const registry = await RootRegistry.fromConfig(original.config!, source, true);
    await checkMigrationRouting(registry, io.env);
    for (const repo of registry.list()) {
      const store = new DelegationRunStore(repo.root);
      for (const runId of await store.discoverRunIds()) {
        const run = await store.readRun(runId);
        // Match Runner discovery: archived requests cannot be submitted or drained.
        if (run.manifest.schema_version !== 3 || run.manifest.historical) continue;
        const status = await store.readStatus(runId);
        if (!status || status.repo_id !== run.repo_id || status.run_id !== runId || !TERMINAL_RUNNER_STATUSES.has(status.status)) {
          throw new Error("Drain queued Bridge runs before migration: " + runId);
        }
      }
    }
    const admin = planeCommand(planeBinary("codex-control-plane-mcp-admin", io.env), [
      "check-idle", "--state-id", runner.state_id, ...(values["allow-missing-db"] ? ["--allow-missing-db"] : [])
    ]);

    // Stage first, then check liveness immediately before atomic no-clobber
    // publication. This does not replace stopping services and auto-restarts.
    const temp = target + ".tmp-" + randomUUID();
    await writeFile(temp, text, { flag: "wx", mode: 0o600 });
    try {
      for (const repo of registry.list()) {
        const state = await new DelegationSupervisorStore(repo.root).read();
        if (state && isOwnedProcessLive(state, Date.now())) throw new Error("Runner still active; stop it before conversion.");
      }
      execFileSync(admin.executable, admin.args, { env: { ...io.env, CODEX_WORKSPACE_BRIDGE_CONFIG: source },
        timeout: 15000, windowsHide: true, stdio: ["ignore", "inherit", "inherit"] });
      linkSync(temp, target);
    } finally {
      await unlink(temp);
    }
    io.stdout("JSON retained. No services changed. Select TOML explicitly for all services before restarting.");
    return 0;
  }
}

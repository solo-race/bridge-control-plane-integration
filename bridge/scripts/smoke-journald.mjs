// Only on a disposable CI VM. These transient emitters exit immediately;
// systemd-run refuses to replace an existing unit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { ServiceLogsService } from "../src/services/service-logs-service.ts";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const logs = new ServiceLogsService();
const run_id = "2026-12-16T120000Z-journal";
const operation_id = randomUUID();
const since = new Date().toISOString();
for (const [service, unit] of Object.entries({
  bridge: "gpt-repo-bridge", runner: "gpt-repo-plane-runner", worker: "gpt-repo-plane-worker"
})) {
  const prefix = service + " " + run_id + " " + operation_id;
  execFileSync("systemd-run", ["--user", "--wait", "--collect", "--quiet", "--unit=" + unit,
    "/usr/bin/echo", [prefix + " first token=fixture-value", prefix + "-extra", prefix + " second"].join("\n")
  ], { timeout: 10_000 });
  const query = { service, run_id, operation_id, since, limit: 1 };
  let page;
  for (let attempt = 0; attempt < 20; attempt++) {
    page = await logs.read(query);
    if (page.truncated) break;
    await delay(100);
  }
  assert.equal(page.backend, "journald");
  assert.equal(page.lines.length, 1);
  console.info("First journald match:", JSON.stringify(page.lines[0].message.replaceAll("fixture-value", "[REDACTED]")));
  assert.ok(page.lines[0].message.startsWith(prefix + " first"));
  assert.ok(!page.lines[0].message.includes("fixture-value"));
  const next = await logs.read({ ...query, cursor: page.next_cursor });
  assert.deepEqual(next.lines.map(line => line.message), [prefix + " second"]);
  assert.equal(next.truncated, false);
}

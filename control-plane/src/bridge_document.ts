// Build this adapter into the standalone package. Never resolve a schema,
// parser or policy module from a configured checkout at runtime.
import { readFileSync } from "node:fs";
import { parseConfigDocument } from "../../bridge/src/config/document.mjs";
import { bridgeStateId } from "../../bridge/src/config/state-id.js";
import { RepoReaderConfigSchema } from "../../bridge/src/config/schema.js";
import { runnerProjectIdIssue, runnerRepoIssue } from "../../bridge/src/config/validation.js";

export function read_bridge_document(path: string) {
  const document = RepoReaderConfigSchema.parse(parseConfigDocument(path, readFileSync(path, "utf8")));
  const runner = document.delegation_runner;
  if (!runner?.enabled) throw new Error("Enable delegation_runner in the Bridge config first.");
  const members = runner.repos;
  if (!members.length || new Set(members).size !== members.length) {
    throw new Error("Bridge runner requires a nonempty list of unique repository IDs.");
  }
  const conflict = runnerProjectIdIssue(document, members);
  if (conflict) throw new Error(conflict.message);
  for (const id of members) {
    const issue = runnerRepoIssue(document, id);
    if (issue) throw new Error(issue.message);
  }
  return {
    ...document,
    delegation_runner: { ...runner, state_id: runner.state_id ?? bridgeStateId(path) },
  };
}

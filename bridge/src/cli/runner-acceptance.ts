import { parseArgs } from "node:util";
import { CodexResultService } from "../services/codex-result-service.js";
import { GitReviewService } from "../services/git-review-service.js";
import { OperationsPolicy } from "../services/operations-policy.js";
import { PathSandbox } from "../services/path-sandbox.js";
import { RootRegistry } from "../services/root-registry.js";
import { recordUserAcceptance } from "../services/user-acceptance.js";
import { WritePolicy } from "../services/write-policy.js";

export async function runnerAcceptance(config: string, action: "accept" | "reject", args: string[]) {
  const { values, tokens } = parseArgs({
    args, tokens: true, options: { repo: { type: "string" }, run: { type: "string" }, state: { type: "string" } }
  });
  if (!values.repo || !values.run || !values.state || tokens.length !== 3) {
    throw new Error("Usage: gpt-repo runner accept|reject --repo <repo_id> --run <run_id> --state <review_state_sha256>");
  }
  const repo = (await RootRegistry.fromFile(config)).get(values.repo);
  const git = new GitReviewService(repo.root, new OperationsPolicy(repo.operations));
  const review = await new CodexResultService(new PathSandbox(repo.root), git, repo.root)
    .review({ repo_id: values.repo, run_id: values.run });
  return recordUserAcceptance(repo.root, new WritePolicy(repo.writes), review, values.state, action === "accept" ? "accepted" : "rejected");
}

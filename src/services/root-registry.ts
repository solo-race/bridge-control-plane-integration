import { readFile } from "node:fs/promises";
import { realpath } from "node:fs/promises";
import { z } from "zod";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { CodeIntelligenceConfigSchema, DelegationRunnerConfigSchema, OperationsPolicyConfigSchema, PiProjectIdSchema, WritePolicyConfigSchema } from "../config/schema.js";

const RepoConfigSchema = z.object({
  repo_id: z.string().min(1),
  display_name: z.string().min(1),
  root: z.string().min(1),
  pi_project_id: PiProjectIdSchema.optional(),
  writes: WritePolicyConfigSchema.optional(),
  operations: OperationsPolicyConfigSchema.optional()
});

const ConfigSchema = z.object({
  repos: z.array(RepoConfigSchema).default([]),
  limits: z.object({
    max_files: z.number().int().positive().optional(),
    max_bytes_per_file: z.number().int().positive().optional(),
    max_total_bytes: z.number().int().positive().optional()
  }).default({}),
  code_intelligence: CodeIntelligenceConfigSchema.optional(),
  delegation_runner: z.unknown().optional()
});

export type RepoConfig = z.infer<typeof RepoConfigSchema>;
export type RepoReaderConfig = z.infer<typeof ConfigSchema>;
type RepoReaderConfigInput = z.input<typeof ConfigSchema>;

export class RootRegistry {
  private constructor(
    private readonly repos: RepoConfig[],
    readonly limits: Required<RepoReaderConfig["limits"]>,
    readonly codeIntelligence: RepoReaderConfig["code_intelligence"],
    readonly delegationRunner: ReturnType<typeof DelegationRunnerConfigSchema.parse> | undefined
  ) {}

  static async fromConfig(config: RepoReaderConfigInput): Promise<RootRegistry> {
    const parsed = ConfigSchema.parse(config);
    const repos = [];
    for (const repo of parsed.repos) {
      let root: string;
      try {
        root = await realpath(repo.root);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to resolve repository root (repo_id="${repo.repo_id}", display_name="${repo.display_name}", root="${repo.root}"): ${message}. ` +
          "Check that the configured root path exists and is accessible. For a WSL path, ensure WSL and the referenced distribution are running and accessible.",
          { cause: error }
        );
      }
      repos.push({ ...repo, root });
    }
    const runner = DelegationRunnerConfigSchema.safeParse(parsed.delegation_runner);
    return new RootRegistry(repos, {
      max_files: parsed.limits.max_files ?? DEFAULT_LIMITS.max_files,
      max_bytes_per_file: parsed.limits.max_bytes_per_file ?? DEFAULT_LIMITS.max_bytes_per_file,
      max_total_bytes: parsed.limits.max_total_bytes ?? DEFAULT_LIMITS.max_total_bytes
    }, parsed.code_intelligence, runner.data);
  }

  static async fromFile(configPath: string): Promise<RootRegistry> {
    const raw = await readFile(configPath, "utf8");
    return RootRegistry.fromConfig(JSON.parse(raw));
  }

  list(): Array<Pick<RepoConfig, "repo_id" | "display_name" | "root">> {
    return this.repos.map((repo) => ({
      repo_id: repo.repo_id,
      display_name: repo.display_name,
      root: repo.root
    }));
  }

  get(repoId: string): RepoConfig {
    const repo = this.repos.find((candidate) => candidate.repo_id === repoId);
    if (!repo) {
      throw new RepoReaderError("UNKNOWN_REPO", `Unknown repo_id: ${repoId}`);
    }
    return repo;
  }
}

import { readFile, realpath } from "node:fs/promises";
import { z } from "zod";
import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { configExposureIssue } from "../config/store.js";
import { CodeIntelligenceConfigSchema, DelegationRunnerConfigSchema, OperationsPolicyConfigSchema, PiProjectIdSchema, WritePolicyConfigSchema, type DelegationRunnerConfig } from "../config/schema.js";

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
type RepoReaderConfig = z.infer<typeof ConfigSchema>;
type RepoReaderConfigInput = z.input<typeof ConfigSchema>;

export class RootRegistry {
  private constructor(
    private readonly repos: RepoConfig[],
    readonly limits: Required<RepoReaderConfig["limits"]>,
    readonly codeIntelligence: RepoReaderConfig["code_intelligence"],
    private readonly delegationRunnerConfig: unknown,
    readonly configPath: string | undefined
  ) {}

  static async fromConfig(config: RepoReaderConfigInput, configPath = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG): Promise<RootRegistry> {
    const parsed = ConfigSchema.parse(config);
    const repos: RepoConfig[] = [];
    const unified = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG !== undefined;
    for (const repo of parsed.repos) {
      // The unified CLI can run anywhere. A relative remote grant would bind
      // to a different repository every time the operator changed directory.
      if (unified && !isAbsoluteHostPath(repo.root)) {
        throw new RepoReaderError("VALIDATION_ERROR", "The unified Bridge config requires absolute repository roots.");
      }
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
      if (unified && repos.some(entry => entry.repo_id === repo.repo_id || entry.root === root)) {
        throw new RepoReaderError("VALIDATION_ERROR", "The unified Bridge config requires unique repository IDs and roots.");
      }
      repos.push({ ...repo, root });
    }
    if (configPath !== undefined) {
      const exposure = await configExposureIssue(configPath, repos.map(repo => repo.root));
      if (exposure) {
        throw new RepoReaderError("VALIDATION_ERROR", exposure.message, { diagnostics: { reason: exposure.code } });
      }
    }
    return new RootRegistry(repos, {
      max_files: parsed.limits.max_files ?? DEFAULT_LIMITS.max_files,
      max_bytes_per_file: parsed.limits.max_bytes_per_file ?? DEFAULT_LIMITS.max_bytes_per_file,
      max_total_bytes: parsed.limits.max_total_bytes ?? DEFAULT_LIMITS.max_total_bytes
    }, parsed.code_intelligence, parsed.delegation_runner, configPath);
  }

  static async fromFile(configPath: string): Promise<RootRegistry> {
    const raw = await readFile(configPath, "utf8");
    return RootRegistry.fromConfig(JSON.parse(raw), configPath);
  }

  get delegationRunner(): DelegationRunnerConfig | undefined {
    // Invalid runner settings must not prevent unrelated MCP tools from loading.
    const result = DelegationRunnerConfigSchema.optional().safeParse(this.delegationRunnerConfig);
    if (!result.success) {
      throw new RepoReaderError("RUNNER_CONFIG_INVALID", "Invalid delegation_runner configuration.",
        { diagnostics: { field: "delegation_runner" } });
    }
    return result.data;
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

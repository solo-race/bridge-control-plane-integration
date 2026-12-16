import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { readConfigDocument } from "../config/store.js";
import { validateConfigDocument } from "../config/validation.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";

export type DoctorChecks = {
  ngrokInstalled: () => Promise<boolean>;
  hasActiveNgrokTunnel: () => Promise<boolean>;
  isPortInUse: (port: number) => Promise<boolean>;
  isGitWorktreeDirty: (cwd: string) => Promise<boolean>;
};

type DoctorIo = {
  cwd: string;
  stdout: (line: string) => void;
  doctorChecks?: Partial<DoctorChecks>;
};

const execFileAsync = promisify(execFile);
const probeOptions = { timeout: 3_000, killSignal: "SIGKILL" } as const;

export async function runDoctor(configPath: string, io: DoctorIo): Promise<number> {
  const checks = { ...defaultDoctorChecks(), ...io.doctorChecks };
  let hasFail = false;

  const fail = (message: string) => {
    hasFail = true;
    io.stdout(`FAIL ${message}`);
  };

  if (typeof fetch === "function" && Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10) >= 20) {
    io.stdout(`PASS Node.js ${process.versions.node} satisfies the Node.js 20+ runtime requirement`);
  } else {
    fail(`Node.js ${process.versions.node} does not satisfy the runtime requirement; use Node.js 20 or newer`);
  }

  io.stdout(`INFO config path: ${configPath}`);

  let configRepoCount = 0;
  try {
    const document = await readConfigDocument(configPath);
    io.stdout(`${basename(configPath) === "config.local.json" ? "PASS config.local.json found" : `PASS config found: ${basename(configPath)}`}`);

    const result = await validateConfigDocument(document, configPath);
    if (result.issues.length > 0) {
      fail(`config invalid: ${result.issues.length} issue(s) found`);
      for (const issue of result.issues) {
        io.stdout(`FAIL [${issue.code}] ${issue.message}`);
      }
    } else {
      configRepoCount = result.config?.repos.length ?? 0;
      io.stdout(`PASS config validated: ${configRepoCount} repo(s)`);
      for (const warning of result.warnings) {
        io.stdout(`WARN [${warning.code}] ${warning.message}`);
      }
      for (const repo of result.config?.repos ?? []) {
        io.stdout(`PASS repo root git repository: ${repo.repo_id}`);
      }
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      fail(`${basename(configPath)} missing`);
    } else {
      fail(`config unreadable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await checkPackageScripts(io, fail);
  await checkNgrok(io, checks);
  await checkNgrokTunnel(io, checks);
  await checkPort8787(io, checks);
  await checkGitStatus(io, checks);

  if (configRepoCount === 0 && !hasFail) {
    io.stdout("WARN config has no repositories; add one before using pnpm run connect");
  }

  return hasFail ? 1 : 0;
}

async function checkPackageScripts(io: DoctorIo, fail: (message: string) => void): Promise<void> {
  const required = ["mcp", "tunnel", "connect", "build", "typecheck", "lint", "test"];
  try {
    const raw = await readFile(join(io.cwd, "package.json"), "utf8");
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    for (const script of required) {
      if (typeof parsed.scripts?.[script] === "string") {
        io.stdout(`PASS package script found: ${script}`);
      } else {
        fail(`package script missing: ${script}`);
      }
    }
  } catch (error) {
    if (isNotFoundError(error)) {
      fail("package.json missing");
      return;
    }
    fail(`package.json unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkNgrok(io: DoctorIo, checks: DoctorChecks): Promise<void> {
  try {
    io.stdout(await checks.ngrokInstalled()
      ? "PASS ngrok installed"
      : "WARN ngrok not found; pnpm run connect needs ngrok or an existing HTTPS tunnel");
  } catch (error) {
    io.stdout(`WARN ngrok check failed: ${probeFailure(error)}`);
  }
}

async function checkNgrokTunnel(io: DoctorIo, checks: DoctorChecks): Promise<void> {
  try {
    io.stdout(await checks.hasActiveNgrokTunnel()
      ? "PASS active ngrok HTTPS tunnel detected"
      : "INFO no active ngrok tunnel detected");
  } catch (error) {
    io.stdout(`WARN ngrok local API check failed: ${probeFailure(error)}`);
  }
}

async function checkPort8787(io: DoctorIo, checks: DoctorChecks): Promise<void> {
  try {
    io.stdout(await checks.isPortInUse(8787)
      ? "WARN port 8787 is already in use; the MCP server or another process may already be running"
      : "PASS port 8787 is available");
  } catch (error) {
    io.stdout(`WARN port 8787 check failed: ${probeFailure(error)}`);
  }
}

async function checkGitStatus(io: DoctorIo, checks: DoctorChecks): Promise<void> {
  try {
    io.stdout(await checks.isGitWorktreeDirty(io.cwd)
      ? "WARN git worktree dirty"
      : "PASS git worktree clean");
  } catch (error) {
    io.stdout(`WARN git status unavailable: ${probeFailure(error)}`);
  }
}

function defaultDoctorChecks(): DoctorChecks {
  return {
    ngrokInstalled: async () => {
      try {
        await execFileAsync("ngrok", ["version"], probeOptions);
        return true;
      } catch (error) {
        if (isNotFoundError(error)) return false;
        throw error;
      }
    },
    hasActiveNgrokTunnel: async () => {
      let response: Response;
      try {
        response = await fetch("http://127.0.0.1:4040/api/tunnels", { signal: AbortSignal.timeout(1_000) });
      } catch (error) {
        if (error instanceof Error && (error.cause as NodeJS.ErrnoException | undefined)?.code === "ECONNREFUSED") {
          return false;
        }
        throw error;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json() as { tunnels?: Array<{ public_url?: unknown }> };
      return (payload.tunnels ?? []).some((tunnel) =>
        typeof tunnel.public_url === "string" && tunnel.public_url.startsWith("https://")
      );
    },
    isPortInUse,
    isGitWorktreeDirty: async (cwd) => {
      const { stdout } = await execFileAsync("git", ["status", "--porcelain"], {
        cwd,
        ...probeOptions
      });
      return stdout.trim().length > 0;
    }
  };
}

function probeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { code, killed, cause } = error as Error & { code?: string | number; killed?: boolean };
  if (killed) return "probe timed out";
  if (typeof code === "number") return `command exited with code ${code}`;
  return (cause as NodeJS.ErrnoException | undefined)?.code || error.message;
}

function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolvePort(true);
      else reject(error);
    });
    server.once("listening", () => {
      server.close(() => resolvePort(false));
    });
    server.listen(port, "127.0.0.1");
  });
}

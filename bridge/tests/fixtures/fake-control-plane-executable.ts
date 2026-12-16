import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const serverPath = fileURLToPath(new URL("./fake-control-plane-server.mjs", import.meta.url));

export type FakeControlPlaneCall = { name: string; args: Record<string, unknown> };

/**
 * Interrupt behavior for every `codex_interrupt_turn` call this launch serves:
 * `ok` (default) acknowledges, `unsupported` returns an `INVALID_ARGUMENT`
 * envelope, `timeout` returns a `CODEX_TIMEOUT` envelope, and `no-ack` throws so
 * the call produces no result. `AckStatus` overrides the acknowledgement's
 * `status`; the `Once` variant applies to the first interrupt call only.
 */
export type FakeControlPlaneInterruptMode = "ok" | "unsupported" | "timeout" | "no-ack";

export type FakeControlPlaneInterruptAckStatus = "queued" | "completed" | "failed";

export type FakeControlPlaneOptions = {
  /** Directory that receives the wrapper script, the scenario file, and the logs. */
  directory: string;
  /** File-name stem for every generated artifact. */
  name?: string;
  /** Initial upstream scenario; a test can change it later through `setScenario`. */
  scenario?: string;
  piProject?: { id: string; cwd: string };
  statusSequence?: string[];
  statusResponseSequence?: string[];
  pollRecommended?: boolean;
  recommendedPollAfterSeconds?: number;
  interruptMode?: FakeControlPlaneInterruptMode;
  interruptAckStatus?: FakeControlPlaneInterruptAckStatus;
  interruptAckStatusOnce?: FakeControlPlaneInterruptAckStatus;
};

export type FakeControlPlane = {
  executablePath: string;
  scenarioPath: string;
  launchLogPath: string;
  callLogPath: string;
  idempotencyStatePath: string;
  /** Change upstream behavior for every launch after this call. */
  setScenario(scenario: string): Promise<void>;
  readLaunches(): Promise<string[]>;
  readCalls(): Promise<FakeControlPlaneCall[]>;
};

/**
 * Write the wrapper executable that starts the fake control-plane server under
 * the current Node binary with a bounded environment.
 *
 * The scenario is delivered through a file so it can be changed between
 * launches, and the idempotency sidecar is durable so a restarted consumer
 * observes the operations an earlier launch created.
 */
export async function createFakeControlPlane(options: FakeControlPlaneOptions): Promise<FakeControlPlane> {
  const name = options.name ?? "fake-control-plane";
  await mkdir(options.directory, { recursive: true });
  const scenarioPath = join(options.directory, `${name}.scenario`);
  const launchLogPath = join(options.directory, `${name}.launches`);
  const callLogPath = join(options.directory, `${name}.calls.jsonl`);
  const idempotencyStatePath = join(options.directory, `${name}.idempotency.json`);
  await writeFile(scenarioPath, `${options.scenario ?? "valid"}\n`, "utf8");

  const env = [
    `FAKE_CONTROL_PLANE_SCENARIO_FILE=${scenarioPath}`,
    `FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}`,
    `FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}`,
    `FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${idempotencyStatePath}`,
    ...(options.piProject === undefined ? [] : [
      `FAKE_CONTROL_PLANE_PI_PROJECT_ID=${options.piProject.id}`,
      `FAKE_CONTROL_PLANE_PI_CWD=${options.piProject.cwd}`
    ]),
    ...(options.statusSequence === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_STATUS_SEQUENCE=${options.statusSequence.join(",")}`]),
    ...(options.statusResponseSequence === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_STATUS_RESPONSE_SEQUENCE=${options.statusResponseSequence.join(",")}`]),
    ...(options.pollRecommended === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_POLL_RECOMMENDED=${String(options.pollRecommended)}`]),
    ...(options.recommendedPollAfterSeconds === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_RECOMMENDED_POLL_AFTER_SECONDS=${String(options.recommendedPollAfterSeconds)}`]),
    ...(options.interruptMode === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_INTERRUPT_MODE=${options.interruptMode}`]),
    ...(options.interruptAckStatus === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_INTERRUPT_ACK_STATUS=${options.interruptAckStatus}`]),
    ...(options.interruptAckStatusOnce === undefined
      ? []
      : [`FAKE_CONTROL_PLANE_INTERRUPT_ACK_STATUS_ONCE=${options.interruptAckStatusOnce}`])
  ];

  let executablePath: string;
  if (process.platform === "win32") {
    executablePath = join(options.directory, `${name}.cmd`);
    const script = [
      "@echo off",
      ...env.map((entry) => {
        const separator = entry.indexOf("=");
        return `set "${entry.slice(0, separator)}=${entry.slice(separator + 1)}"`;
      }),
      `"${process.execPath}" "${serverPath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
  } else {
    executablePath = join(options.directory, name);
    const script = [
      "#!/bin/sh",
      `${env.map((entry) => {
        const separator = entry.indexOf("=");
        return `${entry.slice(0, separator)}=${shellQuote(entry.slice(separator + 1))}`;
      }).join(" ")} exec ${shellQuote(process.execPath)} ${shellQuote(serverPath)}`
    ].join("\n");
    await writeFile(executablePath, `${script}\n`, "utf8");
    await chmod(executablePath, 0o755);
  }

  return {
    executablePath,
    scenarioPath,
    launchLogPath,
    callLogPath,
    idempotencyStatePath,
    setScenario: async (scenario: string) => {
      await writeFile(scenarioPath, `${scenario}\n`, "utf8");
    },
    readLaunches: () => readLines(launchLogPath),
    readCalls: () => readLines(callLogPath).then((lines) => lines.map((line) => JSON.parse(line) as FakeControlPlaneCall))
  };
}

async function readLines(path: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  return raw.split(/\r?\n/).filter(Boolean);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

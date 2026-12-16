import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import process from "node:process";

export function envValue(primaryName, legacyName, fallback) {
  const primary = process.env[primaryName];
  if (primary && primary.trim() !== "") {
    return primary;
  }
  const legacy = legacyName ? process.env[legacyName] : undefined;
  if (legacy && legacy.trim() !== "") {
    return legacy;
  }
  return fallback;
}

export async function ensureReadableConfig(path) {
  try {
    await access(path, constants.R_OK);
  } catch (error) {
    if (error.code === "ENOENT") {
      globalThis.console.error(`Config not found: ${path}. Copy config.example.json and set GPT_REPO_CONFIG to the copy.`);
    } else {
      globalThis.console.error(`Cannot read config ${path}: ${error.message}`);
    }
    process.exit(1);
  }
}

export function createConnectorRuntime(options = {}) {
  const output = options.output ?? process.stdout;
  const reportError = options.reportError ?? ((message) => globalThis.console.error(message));
  const exit = options.exit ?? ((code) => process.exit(code));
  const schedule = options.schedule ?? ((callback, delay) => globalThis.setTimeout(callback, delay));
  const children = new Set();
  let shuttingDown = false;

  function start(command, args, label, { onLine, ...spawnOptions } = {}) {
    if (shuttingDown) return;
    // pnpm and tsx launch through wrappers. On POSIX their descendants need
    // the same shutdown signal even if the tracked wrapper has already exited.
    const processGroup = process.platform !== "win32";
    return track(spawn(command, args, { ...spawnOptions, detached: processGroup }), label, { onLine, processGroup });
  }

  function track(child, label, trackOptions = {}) {
    const state = { child, exited: false, processGroup: trackOptions.processGroup };
    children.add(state);
    prefixOutput(child.stdout, label, output, trackOptions.onLine);
    prefixOutput(child.stderr, label, output, trackOptions.onLine);
    child.once("exit", (code, signal) => {
      state.exited = true;
      if (shuttingDown) {
        return;
      }
      reportError(`[${label}] exited (code=${code ?? "null"}, signal=${signal ?? "null"}). Stopping other process.`);
      terminateAndExit(code ?? 1);
    });
    child.once("error", (error) => {
      if (shuttingDown) {
        return;
      }
      reportError(`[${label}] failed to start: ${error.message}`);
      terminateAndExit(1);
    });
    return child;
  }

  function terminateAndExit(code) {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    signalChildren("SIGTERM");
    schedule(() => signalChildren("SIGKILL"), 1500);
    schedule(() => exit(code), 1700);
  }

  function shutdown(signal, message) {
    if (shuttingDown) {
      return;
    }
    output.write(`Received ${signal}. ${message}\n`);
    terminateAndExit(0);
  }

  function signalChildren(signal) {
    for (const state of children) {
      if (state.processGroup && state.child.pid !== undefined) {
        try {
          process.kill(-state.child.pid, signal);
        } catch (error) {
          if (error.code === "ESRCH") {
            children.delete(state);
          } else {
            reportError(`Failed to signal child process group ${state.child.pid}: ${error.message}`);
          }
        }
      } else if (!state.processGroup && !state.exited) {
        state.child.kill(signal);
      }
    }
  }

  return {
    start,
    shutdown,
    terminateAndExit,
    track
  };
}

function prefixOutput(stream, label, output, onLine) {
  if (!stream) {
    return;
  }
  let buffer = "";
  const writeLine = (line) => {
    onLine?.(line);
    output.write(`[${label}] ${line}\n`);
  };
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      writeLine(line);
    }
  });
  stream.on("end", () => {
    if (buffer.length > 0) {
      writeLine(buffer);
    }
  });
}

import process from "node:process";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // This Windows host saturates under the default worker count, pushing
    // deadline-bound tests into flaky timeouts; CI keeps its defaults.
    maxWorkers: process.platform === "win32" ? 2 : undefined
  }
});

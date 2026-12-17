import process from "node:process";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: fileURLToPath(new URL("../node_modules/.vite/bridge", import.meta.url)),
  test: {
    // This Windows host saturates under the default worker count, pushing
    // deadline-bound tests into flaky timeouts; CI keeps its defaults.
    maxWorkers: process.platform === "win32" ? 2 : undefined
  }
});

import { globSync } from "node:fs";
import { buildSync } from "esbuild";

// Keep the standalone Plane modules separate. Bundle only the shared
// configuration boundary so installed clients need no Bridge source tree.
export function compile(outdir = "dist") {
  const options = { absWorkingDir: import.meta.dirname, platform: "node", target: "node24", format: "esm", outdir };
  const adapter = "src/bridge_document.ts";
  const modules = globSync("src/**/*.ts", { cwd: import.meta.dirname, exclude: [adapter] });
  buildSync({ ...options, entryPoints: modules, outbase: "src" });
  buildSync({ ...options, entryPoints: [adapter], bundle: true });
}

if (import.meta.main) compile();

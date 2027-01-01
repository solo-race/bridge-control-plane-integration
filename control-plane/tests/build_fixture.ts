import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { BUILD } from "../src/build.js";

// Exercise the real entry points without relying on a previous dist tree.
export function build_fixture(build: string) {
  const cwd = join(import.meta.dirname, "..");
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noCheck", "--outDir", build], { cwd, timeout: 30_000 });
  buildSync({
    entryPoints: [join(cwd, "src/bridge_document.js")], bundle: true, platform: "node",
    format: "esm", outfile: join(build, "bridge_document.js"),
  });
  writeFileSync(join(build, "package.json"), '{"type":"module"}');
  writeFileSync(join(build, "build.json"), JSON.stringify(BUILD));
}

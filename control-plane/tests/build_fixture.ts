import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { compile } from "../build.mjs";
import { BUILD } from "../src/build.js";

// Exercise the real entry points without relying on a previous dist tree.
export function build_fixture(build: string) {
  compile(build);
  writeFileSync(join(build, "package.json"), '{"type":"module"}');
  writeFileSync(join(build, "build.json"), JSON.stringify(BUILD));
}

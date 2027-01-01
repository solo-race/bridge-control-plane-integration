import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { log } from "node:console";
import { BuildSchema } from "./build-schema.mjs";

export function readInstalledBuild() {
  return BuildSchema.parse(JSON.parse(readFileSync(new URL(import.meta.resolve("#build-info")), "utf8")));
}

/** @param {string[]} argv @param {unknown} [build] @param {(line: string) => void} [stdout] */
export function printVersion(argv, build, stdout = log) {
  if (argv.length !== 1 || argv[0] !== "--version") return false;
  stdout(JSON.stringify(build ?? readInstalledBuild()));
  return true;
}

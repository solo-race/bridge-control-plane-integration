import { realpathSync } from "node:fs";
import { sha256 } from "../runtime/sha256.js";

// Both the Plane binding and offline migration must select the original database.
export function bridgeStateId(configPath: string): string {
  const path = realpathSync.native(configPath);
  return sha256(process.platform === "win32" ? path.replaceAll("/", "\\").toLowerCase() : path);
}

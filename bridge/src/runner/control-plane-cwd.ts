import { createHash } from "node:crypto";

export function matchesPlaneCwd(cwd: string | null | undefined, root: string): boolean {
  if (cwd === root) return true;
  // Plane's agent_safe_redactor.py (_redact_text/_path_ref at 543d340) treats
  // cwd as text: spaces or delimiters can leave a literal suffix. The integration
  // fixture returns raw cwd; recorded unit cases exercise the real projection.
  // Compare the entire result; a mismatch fails closed as RUNNER_STEER_REJECTED.
  const reference = (fragment: string) => {
    const name = fragment.replace(/[.,;:]+$/, "").split(/[\\/]+/).filter(Boolean).at(-1) ?? "path";
    const digest = createHash("sha256").update(fragment).digest("hex").slice(0, 10);
    return `[redacted-path:${name}:${digest}]`;
  };
  const projected = root
    .replace(/(?:[a-z]:[\\/]|\\\\)[^\s"'<>|)\]]+/gi, reference)
    .replace(/(?<![:/\p{L}\p{N}_])\/[^\s"'<>|)\]]+/gu, reference);
  return cwd === projected;
}

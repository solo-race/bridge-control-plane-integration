import { parse, TomlError } from "smol-toml";

export function parseConfigDocument(path: string, raw: string): unknown {
  const text = raw.replace(/^\uFEFF/, "");
  if (!path.toLowerCase().endsWith(".toml")) return JSON.parse(text);
  // A parser diagnostic can quote entire lines of the operator's configuration.
  let parsed;
  try {
    parsed = parse(text, { unsafeKeyBehaviour: "throw" });
  } catch (error) {
    if (!(error instanceof TomlError)) throw error;
    throw new SyntaxError(`Invalid TOML configuration at line ${error.line}.`);
  }
  rejectDates(parsed);
  return parsed;
}

// A TOML date is an object and otherwise passes Zod's all-optional policy schemas.
function rejectDates(value: unknown): void {
  if (value instanceof Date) throw new SyntaxError("TOML dates are not valid configuration values.");
  if (value && typeof value === "object") Object.values(value).forEach(rejectDates);
}

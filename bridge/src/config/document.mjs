import { parse, TomlError } from "smol-toml";

/** @param {string} path @param {string} raw @returns {unknown} */
export function parseConfigDocument(path, raw) {
  const text = raw.replace(/^\uFEFF/, "");
  if (!path.toLowerCase().endsWith(".toml")) {
    try { return JSON.parse(text); }
    catch (error) {
      // V8 may include raw input in the message. Keep only the source location.
      if (!(error instanceof SyntaxError)) throw error;
      const location = error.message.match(/position \d+(?: \(line \d+ column \d+\))?$/)?.[0];
      throw new SyntaxError(`Invalid JSON configuration${location ? " at " + location : ""}.`);
    }
  }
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
/** @param {unknown} value */
function rejectDates(value) {
  if (value instanceof Date) throw new SyntaxError("TOML dates are not valid configuration values.");
  if (value && typeof value === "object") Object.values(value).forEach(rejectDates);
}

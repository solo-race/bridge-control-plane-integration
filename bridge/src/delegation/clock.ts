import { RepoReaderError } from "../runtime/errors.js";

/** Validate an injected runner clock once, before using it as a date or a timestamp. */
export function clockDate(
  now: () => Date,
  invalid: (message: string) => RepoReaderError = (message) => new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", message)
): Date {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw invalid("Runner clock returned an invalid timestamp.");
  }
  return value;
}

/** Advance a validated artifact timestamp even if the clock has not ticked. */
export function nextTimestamp(previous: string, current: Date): string {
  return new Date(Math.max(Date.parse(previous) + 1, current.getTime())).toISOString();
}

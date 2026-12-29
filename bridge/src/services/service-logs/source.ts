import { RepoReaderError } from "../../runtime/errors.js";

export type LogService = "bridge" | "runner" | "worker";

export type LogLine = {
  timestamp: string | null;
  message: string;
};

export type LogQuery = {
  service: LogService;
  since?: string;
  until?: string;
  run_id?: string;
  limit: number;
  position?: string;
  matches: (line: LogLine) => boolean;
};

export type LogPage = {
  lines: LogLine[];
  /** Last consumed position, including skipped lines. Retain at EOF for polling. */
  position?: string;
  truncated: boolean;
  warnings: string[];
};

export type LogSource = {
  backend: "journald" | "windows";
  read(query: LogQuery): Promise<LogPage>;
};

export function invalidLogCursor(): RepoReaderError {
  return new RepoReaderError("VALIDATION_ERROR", "Invalid or expired service log cursor. Restart without a cursor.");
}

export function unavailableLogs(): RepoReaderError {
  return new RepoReaderError("SERVICE_LOGS_UNAVAILABLE", "Cannot read this service's logs on the current host.");
}

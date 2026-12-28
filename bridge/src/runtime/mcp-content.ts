import { isRecord } from "./is-record.js";

export function firstMcpText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.find((entry: unknown): entry is { type: "text"; text: string } =>
    isRecord(entry) && entry.type === "text" && typeof entry.text === "string"
  )?.text;
}

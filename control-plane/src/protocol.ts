import { isObject, type Payload } from "./common.js";

export const GENERIC_OUTPUT_SCHEMA = {
  type: "object",
  required: ["ok"],
  properties: {
    ok: { type: "boolean" },
    error: {
      type: "object",
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        details: { type: "object" },
        retryable: { type: "boolean" },
      },
      additionalProperties: true,
    },
    agentGuidance: { type: "object", additionalProperties: true },
    agentGuidanceText: { type: "string" },
    recoveryAttemptState: { type: "object", additionalProperties: true },
  },
  additionalProperties: true,
};

export function normalize_tool_payload(result: unknown): Payload {
  if (!isObject(result)) return { result, ok: true };
  if (isObject(result.error)) {
    const { error, ...extra } = result;
    return {
      ok: false,
      error: {
        code: String(error.code || "ERROR"),
        message: String(error.message || "Unknown error"),
        details: isObject(error.details) ? error.details : {},
        retryable: Boolean(error.retryable),
      },
      ...extra,
    };
  }
  const payload = { ...result };
  if (!Object.hasOwn(payload, "ok")) payload.ok = true;
  return payload;
}

export function call_tool_result(result: unknown) {
  const structuredContent = normalize_tool_payload(result);
  return {
    isError: !structuredContent.ok,
    content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

import { redactSecretValues } from "../policies/secret-patterns.js";

export function redactCodexReviewText(value: string): string {
  return redactSecretValues(value.trim());
}

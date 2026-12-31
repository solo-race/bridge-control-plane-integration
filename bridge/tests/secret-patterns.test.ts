import { describe, expect, test } from "vitest";
import { hasNewSecretValue, hasSecretValue, redactSecretValues } from "../src/policies/secret-patterns.js";
import { redactSensitiveText as redactResultText } from "../src/runtime/result-envelope.js";

const joined = (...parts: string[]): string => parts.join("");
const fakeGitHubPat = joined("ghp_", "0123456789", "abcdefghijklmnopqrstuvwxyz");
const fakeBearer = joined("bearer-token-", "0123456789");

describe("credential detection and redaction", () => {
  test.each([
    ["OpenAI key", joined("sk", "-proj-", "0123456789", "abcdefghijklmnop")],
    ["GitHub PAT", fakeGitHubPat],
    ["fine-grained GitHub PAT", joined("github_pat_", "01ABCDEF23456789_", "abcdefghijklmnopqrstuvwxyz")],
    ["AWS access key", joined("AWS_ACCESS_KEY_ID=", "AKIA", "0123456789ABCDEF")],
    ["Slack token", joined("xoxb-", "123456789012-", "abcdefghijklmnopqrstuvwx")],
    ["Google API key", joined("AIzaSyD", "0123456789", "abcdefghijklmnopqrstuv")],
    ["JSON access token", JSON.stringify({ access_token: joined("gho_", "0123456789", "abcdefghijklmnopqrstuvwxyz") })],
    ["YAML client secret", joined("client_secret: ", "client-secret-", "0123456789")],
    ["Bearer header", `Authorization: Bearer ${fakeBearer}`],
    [
      "private key block",
      "-----BEGIN PRIVATE KEY-----\nZmFrZS1wcml2YXRlLWtleQ==\n-----END PRIVATE KEY-----"
    ]
  ])("detects %s", (_label, value) => {
    expect(hasSecretValue(value)).toBe(true);
  });

  test.each([
    "OPENAI_API_KEY=replace-me",
    "token=your-api-key-here",
    "token=[REDACTED_SECRET]",
    "token_count=42",
    "public_key=used-for-signature-verification",
    "Use sk-... only as a placeholder.",
    "Authorization: Bearer"
  ])("does not flag placeholder or non-secret text: %s", (value) => {
    expect(hasSecretValue(value)).toBe(false);
  });

  test("redacts only credential values while preserving useful labels", () => {
    const input = `request failed: ${JSON.stringify({ access_token: fakeGitHubPat })}`;
    const expected = "request failed: {\"access_token\":\"[REDACTED_SECRET]\"}";

    expect(redactSecretValues(input)).toBe(expected);
    expect(redactResultText(input)).toBe(expected);
  });

  test.each(["MY-CUSTOM-API-KEY", "MY_APP_ACCESS_TOKEN", "app-authToken", "APP_SECRET", "DB__PASSWORD"])(
    "retains the entire %s label when scanning a large hyphenated line", (label) => {
      const prefix = "1-".repeat(32_768);
      const value = `${prefix}${label}=fixture-value`;
      expect(hasSecretValue(value)).toBe(true);
      expect(redactSecretValues(value)).toBe(`${prefix}${label}=[REDACTED_SECRET]`);
    }
  );

  test("handles long underscore-delimited file contents without recursive backtracking", () => {
    expect(hasSecretValue("a_".repeat(4 * 1024 * 1024) + "color=blue")).toBe(false);
  });

  test("redacts many assignments in one log record without losing text between matches", () => {
    expect(redactSecretValues("token=test-value;ok ".repeat(8192))).toBe("token=[REDACTED_SECRET];ok ".repeat(8192));
  });

  test("redacts bearer values and complete private key blocks", () => {
    const input = [
      `Authorization: Bearer ${fakeBearer}`,
      "-----BEGIN PRIVATE KEY-----",
      "ZmFrZS1wcml2YXRlLWtleQ==",
      "-----END PRIVATE KEY-----"
    ].join("\n");
    const redacted = redactSecretValues(input);

    expect(redacted).toContain("Authorization: Bearer [REDACTED_SECRET]");
    expect(redacted).not.toContain(fakeBearer);
    expect(redacted).not.toContain("ZmFrZS1wcml2YXRlLWtleQ==");
  });

  test("detects only newly introduced credential values", () => {
    const existing = `Authorization: Bearer ${fakeBearer}`;

    expect(hasNewSecretValue(existing, existing)).toBe(false);
    expect(hasNewSecretValue(
      existing,
      `Authorization: Bearer ${joined("different-token-", "9876543210")}`
    )).toBe(true);
  });
});

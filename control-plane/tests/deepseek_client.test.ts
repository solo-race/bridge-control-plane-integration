import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ServerConfig } from "../src/config.js";
import { DeepSeekClient, DeepSeekSettings, load_deepseek_settings, read_dotenv } from "../src/deepseek_client.js";

const messages = [{ role: "user", content: "тест" }];
const options = { max_tokens: 20, temperature: 0.1 };
const settings = new DeepSeekSettings({ api_key: "fake-key", max_retries: 1, base_url: "https://example.invalid/v1/chat/completions/" });
const client = new DeepSeekClient(settings);

beforeEach(() => {
  for (const key of ["API_KEY", "BASE_URL", "SUMMARY_MODEL", "TIMEOUT_SECONDS", "MAX_RETRIES"]) {
    vi.stubEnv("DEEPSEEK_" + key, undefined);
  }
  vi.stubGlobal("fetch", vi.fn<typeof fetch>());
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

test("dotenv parsing, env precedence, caps, and private credentials", ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), "plane-keys-"));
  onTestFinished(() => rmSync(dir, { recursive: true }));
  const path = join(dir, ".env");
  writeFileSync(path, "\ufeffDEEPSEEK_API_KEY='fixture=value'\r\n  # ignored\nBAD LINE\nDEEPSEEK_BASE_URL=https://example.invalid///\n"
    + 'DEEPSEEK_SUMMARY_MODEL= "custom-model"\nDEEPSEEK_TIMEOUT_SECONDS=600\nDEEPSEEK_MAX_RETRIES=5\n');
  expect(read_dotenv(path)).toMatchObject({ DEEPSEEK_API_KEY: "fixture=value", DEEPSEEK_SUMMARY_MODEL: "custom-model" });
  const config = new ServerConfig({ deepseek_env_path: path, deepseek_summary_timeout_cap_seconds: 12, deepseek_summary_max_retries_cap: 3 });
  const loaded = load_deepseek_settings(config);
  expect(loaded).toMatchObject({
    api_key_present: true, chat_completions_url: "https://example.invalid/chat/completions",
    timeout_seconds: 12, max_retries: 3, model: "custom-model",
  });
  expect(JSON.stringify(loaded)).not.toContain("fixture=value");
  vi.stubEnv("DEEPSEEK_TIMEOUT_SECONDS", "7");
  vi.stubEnv("DEEPSEEK_MAX_RETRIES", "0");
  vi.stubEnv("DEEPSEEK_SUMMARY_MODEL", "override");
  expect(load_deepseek_settings(config)).toMatchObject({ timeout_seconds: 7, max_retries: 0, model: "override" });
});

test("sends a single non-streaming POST and returns model, usage and content", async () => {
  vi.mocked(fetch).mockResolvedValue(Response.json({ choices: [{ message: { content: "ответ" } }], usage: { prompt_tokens: 5 } }));
  await expect(client.chat_completion(messages, options)).resolves.toEqual({
    content: "ответ", usage: { prompt_tokens: 5 }, model: settings.model,
  });
  expect(fetch).toHaveBeenCalledExactlyOnceWith("https://example.invalid/v1/chat/completions", {
    method: "POST", redirect: "manual", body: JSON.stringify({ model: settings.model, messages, stream: false, ...options }),
    headers: { "Content-Type": "application/json", Authorization: "Bearer fake-key" }, signal: expect.any(AbortSignal),
  });
});

test("no live request without credentials; malformed responses never retry or disclose the body", async () => {
  const noKey = new DeepSeekClient(new DeepSeekSettings({ api_key: null }));
  await expect(noKey.chat_completion(messages, options)).rejects.toThrow("API key is not configured");
  expect(fetch).not.toHaveBeenCalled();
  vi.mocked(fetch).mockResolvedValueOnce(new Response("private data")).mockResolvedValueOnce(Response.json({ choices: [] }));
  await expect(client.chat_completion(messages, options)).rejects.toThrow("DeepSeek response parse failed: invalid JSON");
  await expect(client.chat_completion(messages, options)).rejects.toThrow("missing choices");
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("HTTP failure previews are bounded and do not echo credentials", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response("Denied:\nfake-key " + "x".repeat(5000), { status: 403 }));
  const error = await client.chat_completion(messages, options).catch(err => err);
  expect(error).toMatchObject({ status_code: 403, retryable: false });
  expect(error.message).toContain("Denied: [redacted]");
  expect(error.message.length).toBeLessThan(1100);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("429 retries within the configured cap and reports the final failure", async () => {
  vi.mocked(fetch).mockResolvedValueOnce(new Response("", { status: 429 })).mockResolvedValueOnce(new Response("", { status: 503 }));
  await expect(client.chat_completion(messages, options)).rejects.toMatchObject({ status_code: 503, retryable: true });
  expect(fetch).toHaveBeenCalledTimes(2);
});

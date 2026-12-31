import { sha256 } from "../runtime/sha256.js";

type SecretValueMatch = {
  start: number;
  end: number;
  value: string;
};

// A hyphen already creates a word boundary before the key. Matching an
// arbitrary prefix across those boundaries rescans long lines quadratically.
// Underscores do need an explicit prefix; keep it a single character class.
const SENSITIVE_KEY =
  String.raw`(?:[A-Za-z0-9_]+_)?(?:api[_-]?key|access[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|refresh[_-]?token|private[_-]?key|token|secret|password|passwd|pwd)`;

// A projection strips the key/value syntax used by the full-text patterns.
// Check the key separately before exposing or comparing a decoded value.
const SECRET_FIELD = new RegExp(String.raw`\b(?:${SENSITIVE_KEY}|authorization)$`, "i");
export function isSecretField(name: string): boolean {
  return SECRET_FIELD.test(name);
}

const PRIVATE_KEY_TYPES = ["RSA ", "EC ", "DSA ", "OPENSSH "];
const OPTIONAL_KEY_TYPE = `(?:${PRIVATE_KEY_TYPES.join("|")})?`;
const keyMarker = (action: string, type = OPTIONAL_KEY_TYPE) => `-----${action} ${type}PRIVATE KEY-----`;
export const PRIVATE_KEY_MARKER = new RegExp(keyMarker("(BEGIN|END)"), "g");
export const PRIVATE_KEY_MARKER_OVERLAP = Math.max(...PRIVATE_KEY_TYPES.map((type) => keyMarker("BEGIN", type).length)) - 1;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ pattern: RegExp; valueGroup: number }> = [
  {
    pattern: new RegExp(String.raw`${keyMarker("BEGIN")}[\s\S]*?${keyMarker("END")}`, "g"),
    valueGroup: 0
  },
  {
    pattern: /\b(?:Authorization|Proxy-Authorization)[ \t]*:[ \t]*Bearer[ \t]+([A-Za-z0-9._~+/-]{8,}={0,2})/gi,
    valueGroup: 1
  },
  {
    pattern: /\b(?:sk-[A-Za-z0-9_-]{3,}|gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{35}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/g,
    valueGroup: 0
  },
  {
    pattern: new RegExp(String.raw`["']?\b${SENSITIVE_KEY}\b["']?[ \t]*[:=][ \t]*["']([^"'\r\n]{4,})["']`, "gi"),
    valueGroup: 1
  },
  {
    pattern: new RegExp(String.raw`["']?\b${SENSITIVE_KEY}\b["']?[ \t]*[:=][ \t]*([^\s,;#}{"']{4,})`, "gi"),
    valueGroup: 1
  }
];

function* secretMatches(text: string): Generator<SecretValueMatch> {
  for (const definition of SECRET_VALUE_PATTERNS) {
    const pattern = new RegExp(definition.pattern.source, definition.pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const value = match[definition.valueGroup];
      if (!value || isPlaceholderSecret(value)) {
        continue;
      }
      const relativeStart = match[0].lastIndexOf(value);
      if (relativeStart < 0) {
        continue;
      }
      yield {
        start: match.index + relativeStart,
        end: match.index + relativeStart + value.length,
        value
      };
    }
  }
}

export function hasSecretValue(text: string): boolean {
  return !secretMatches(text).next().done;
}

export function findSecretValues(text: string): SecretValueMatch[] {
  return removeOverlappingMatches([...secretMatches(text)]);
}

export function redactSecretValues(text: string): string {
  const matches = findSecretValues(text);
  if (!matches.length) return text;
  // Build once: rewriting a multi-MiB log line for each value is quadratic.
  const parts: string[] = [];
  let start = 0;
  for (const match of matches) {
    parts.push(text.slice(start, match.start), "[REDACTED_SECRET]");
    start = match.end;
  }
  parts.push(text.slice(start));
  return parts.join("");
}

function removeOverlappingMatches(matches: SecretValueMatch[]): SecretValueMatch[] {
  const sorted = matches.sort((left, right) => left.start - right.start || right.end - left.end);
  const result: SecretValueMatch[] = [];
  for (const match of sorted) {
    const previous = result.at(-1);
    if (previous && match.start < previous.end) {
      continue;
    }
    result.push(match);
  }
  return result;
}

function isPlaceholderSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return (
    normalized.includes("[redacted_secret]") ||
    normalized.includes("replace-me") ||
    normalized.includes("your-api-key-here") ||
    ["changeme", "example", "dummy", "not-a-secret", "null", "undefined"].includes(normalized) ||
    normalized === "sk-..." ||
    /^\$\{[a-z0-9_]+\}$/.test(normalized) ||
    /^<[^>]*(?:key|token|secret|password)[^>]*>$/.test(normalized)
  );
}

export function hasNewSecretValue(oldText: string, nextText: string): boolean {
  const oldSecrets = countSecretFingerprints(oldText);
  const nextSecrets = countSecretFingerprints(nextText);

  for (const [fingerprint, nextCount] of nextSecrets) {
    if (nextCount > (oldSecrets.get(fingerprint) ?? 0)) {
      return true;
    }
  }
  return false;
}

function countSecretFingerprints(text: string): Map<string, number> {
  const fingerprints = new Map<string, number>();
  for (const match of findSecretValues(text)) {
    const fingerprint = sha256(match.value);
    fingerprints.set(fingerprint, (fingerprints.get(fingerprint) ?? 0) + 1);
  }
  return fingerprints;
}

import { sha256 } from "./common.js";

export const DEFAULT_PROMPT_SIMILARITY_THRESHOLD = 0.90;
export const MIN_FUZZY_PROMPT_CHARS = 40;

// Full (non-Turkic) Unicode folding is per code point, unlike toLowerCase()
// on a string, which can produce a context-sensitive final sigma.
function casefold(char: string): string {
  if (char === "ı") return char;
  if (char === "ẞ") return "ss";
  if (/\p{Script=Cherokee}/u.test(char)) return char.toUpperCase();
  return char.toUpperCase().toLowerCase();
}

export function normalize_prompt(value: string): string {
  // eslint-disable-next-line no-control-regex -- legacy whitespace includes the four ASCII unit separators.
  const text = value.normalize("NFKC").replace(/[\p{White_Space}\x1c-\x1f]+/gu, " ").replace(/^ | $/g, "");
  return Array.from(text, casefold).join("");
}

export const prompt_hash = sha256;

// Match SequenceMatcher(..., autojunk=False): find the earliest longest
// contiguous match in each window, then divide on that match, not an LCS.
function sequence_ratio(left: string, right: string): number {
  if (left === right) return 1;
  const a = Array.from(left), b = Array.from(right);
  const positions = new Map<string, number[]>();
  b.forEach((char, index) => {
    const indices = positions.get(char);
    if (indices) indices.push(index);
    else positions.set(char, [index]);
  });
  let matched = 0;
  const windows = [[0, a.length, 0, b.length]];
  while (windows.length) {
    const [a0, a1, b0, b1] = windows.pop()!;
    let startA = a0, startB = b0, longest = 0;
    let previous = new Map<number, number>();
    for (let i = a0; i < a1; i++) {
      const current = new Map<number, number>();
      for (const j of positions.get(a[i]) ?? []) {
        if (j < b0) continue;
        if (j >= b1) break;
        const length = (previous.get(j - 1) ?? 0) + 1;
        current.set(j, length);
        if (length > longest) {
          longest = length;
          startA = i + 1 - length;
          startB = j + 1 - length;
        }
      }
      previous = current;
    }
    if (!longest) continue;
    matched += longest;
    if (startA > a0 && startB > b0) windows.push([a0, startA, b0, startB]);
    if (startA + longest < a1 && startB + longest < b1) windows.push([startA + longest, a1, startB + longest, b1]);
  }
  return 2 * matched / (a.length + b.length);
}

function token_sort(value: string): string {
  return (value.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).join(" ");
}

export function prompt_similarity(left: string, right: string): number {
  if (left === right) return 1;
  if (Math.min(Array.from(left).length, Array.from(right).length) < MIN_FUZZY_PROMPT_CHARS) return 0;
  const sortedLeft = token_sort(left), sortedRight = token_sort(right);
  if (sortedLeft === sortedRight) return 1;
  return Math.max(sequence_ratio(left, right), sequence_ratio(sortedLeft, sortedRight));
}

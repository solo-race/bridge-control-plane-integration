export function matchesGlob(path: string, glob: string): boolean {
  return globToRegExp(glob).test(path);
}

/** Prove containment for validated repo patterns, not just a match against a sample path. */
export function globCovers(parent: string, child: string): boolean {
  if (parent === child) return true;
  if (!child.includes("*")) return matchesGlob(child, parent);

  const allowed = parent.split("/");
  const requested = child.split("/");
  const recursive = allowed.indexOf("**");
  if (recursive !== -1) {
    // Align the fixed prefix and suffix. Only **/ can consume zero segments:
    // "src/**" requires the slash and does not authorize "src" itself.
    const count = requested.length - allowed.length + 1;
    if (count < 0 || (count === 0 && recursive === allowed.length - 1)) return false;
    const middle = requested.splice(recursive, count);
    // Unlike ** (.*), a single * can match line separators.
    if (middle.some((part) => part !== "**" && (part.includes("*") || !matchesGlob(part, "**")))) return false;
    allowed.splice(recursive, 1);
  }

  // Inside a segment, only a parent * can match a child * token, so every
  // expansion stays covered. Embedded or additional ** need a stronger proof.
  return allowed.length === requested.length && allowed.every((pattern, i) =>
    !pattern.includes("**") && !requested[i].includes("**") && matchesGlob(requested[i], pattern)
  );
}

export function isIncludedByGlob(path: string, includeGlobs: string[] = []): boolean {
  return includeGlobs.length === 0 || includeGlobs.some((glob) => matchesGlob(path, glob));
}

export function isExcludedByGlob(path: string, excludeGlobs: string[] = []): boolean {
  return excludeGlobs.some((glob) => matchesGlob(path, glob));
}

function globToRegExp(glob: string): RegExp {
  let pattern = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index];
    const next = glob[index + 1];

    if (char === "*" && next === "*") {
      const afterNext = glob[index + 2];
      if (afterNext === "/") {
        pattern += "(?:.*/)?";
        index += 2;
      } else {
        pattern += ".*";
        index += 1;
      }
      continue;
    }
    if (char === "*") {
      pattern += "[^/]*";
      continue;
    }
    pattern += escapeRegExp(char);
  }
  return new RegExp(`^${pattern}$`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

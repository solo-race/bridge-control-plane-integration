// A repeated entry must not stand in for a different permission or job.
export function sameStringSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const remaining = new Set(right);
  return left.every((value) => remaining.delete(value));
}

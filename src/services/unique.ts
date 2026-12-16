export function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export function uniqueSorted(values: readonly string[]): string[] {
  return unique(values).sort((left, right) => left.localeCompare(right));
}

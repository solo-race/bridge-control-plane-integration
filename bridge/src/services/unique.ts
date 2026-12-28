export function unique<T extends string>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

export function uniqueSorted<T extends string>(values: readonly T[]): T[] {
  return unique(values).sort((left, right) => left.localeCompare(right));
}

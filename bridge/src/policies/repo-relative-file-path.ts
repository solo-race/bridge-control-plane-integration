export function isRepoRelativeFilePath(value: unknown): value is string {
  return typeof value === "string"
    && !/^[A-Za-z]:[\\/]/.test(value)
    && !value.includes("\\")
    && value.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

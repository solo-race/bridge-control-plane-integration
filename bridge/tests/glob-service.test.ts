import { describe, expect, test } from "vitest";
import { globCovers, matchesGlob } from "../src/services/glob-service.js";

describe("corrective scope containment", () => {
  test.each([
    ["src/**/*.ts", "src/app.ts"],
    ["src/**/*.ts", "src/*.test.ts"],
    ["src/**/*.ts", "src/ui/**/*.test.ts"],
    ["**/*.md", "docs/*.md"],
    ["src/**", "src/app/**"],
    ["src/*", "src/test-*.ts"],
    ["packages/*/src/*.ts", "packages/app-*/src/foo*.ts"],
    ["docs/v[1].md", "docs/v[1].md"],
    ["**/foo/**", "**/foo/**"]
  ])("proves %s covers %s", (parent, child) => {
    expect(globCovers(parent, child)).toBe(true);
  });

  test("requires a matching concrete file or equality for complex recursive parents", () => {
    expect(globCovers("**/app/**/*.ts", "pkg/app/src/main.ts")).toBe(true);
    expect(globCovers("**/app/**/*.ts", "pkg/app/src/*.ts")).toBe(false);
  });

  test.each([
    ["src/**", "src", "src"],
    ["src/**", "src-other/**", "src-other/app.ts"],
    ["src/*.ts", "src/**/*.ts", "src/ui/app.ts"],
    ["src/*", "src/a**/b", "src/ax/y/b"],
    ["src/*", "src/**", "src/ui/app.ts"],
    ["**/*.md", "docs/*.md*", "docs/a.md.bak"],
    ["src/**/*.ts", "src/*/*.ts", "src/a\u2028b/file.ts"],
    ["a*/**", "app*", "app"],
    ["docs/v[1].md", "docs/v1.md", "docs/v1.md"]
  ])("rejects %s → %s because it would add %s", (parent, child, path) => {
    expect(matchesGlob(path, parent)).toBe(false);
    expect(matchesGlob(path, child)).toBe(true);
    expect(globCovers(parent, child)).toBe(false);
  });
});

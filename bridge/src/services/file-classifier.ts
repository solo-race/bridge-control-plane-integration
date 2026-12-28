import { extname } from "node:path";
import { readFilePrefix } from "./bounded-read.js";

const LANGUAGE_BY_EXT: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".json": "json",
  ".md": "markdown",
  ".py": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".css": "css",
  ".html": "html",
  ".yml": "yaml",
  ".yaml": "yaml"
};

export function isTestDirectory(path: string): boolean {
  return /(^|\/)(__tests__|tests?|spec)(\/|$)/i.test(path);
}

export function isTestPath(path: string): boolean {
  return isTestDirectory(path) || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path);
}

// Only these build outputs are opt-in via the tree's include_generated flag.
// Framework caches and reports remain subject to the other default excludes.
export function isBuildOutputPath(path: string): boolean {
  return /(^|\/)(dist|build|out|coverage)(\/|$)/.test(path);
}

export function isGeneratedPath(path: string): boolean {
  return isBuildOutputPath(path) || /(^|\/)(\.next|\.nuxt|\.svelte-kit|\.astro|\.cache|\.turbo|playwright-report|test-results)(\/|$)/.test(path);
}

export function isDependencyPath(path: string): boolean {
  return /(^|\/)node_modules(\/|$)/.test(path);
}

export async function classifyFile(repoPath: string, absolutePath: string) {
  const { buffer } = await readFilePrefix(absolutePath, 4096);
  return {
    language: LANGUAGE_BY_EXT[extname(repoPath).toLowerCase()],
    is_binary: buffer.includes(0)
  };
}

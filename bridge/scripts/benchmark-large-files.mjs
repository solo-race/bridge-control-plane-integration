// From repo root after pnpm install:
// node bridge/scripts/benchmark-large-files.mjs --baseline dfa1cfddcafdab7b05de93f97ca262e173116f1b
// node bridge/scripts/benchmark-large-files.mjs
// One fresh process per workload. Peak RSS includes Node, tsx and module loads;
// timings exclude imports and fixture generation, but include JSON serialization.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const bridge = resolve(import.meta.dirname, "..");
const chunkSize = 64 * 1024;
const repo_id = "bench";
const { createHash } = crypto; // Client checks must not count as server hashes.
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const { values: { baseline, worker } } = parseArgs({
  options: { baseline: { type: "string" }, worker: { type: "string" } }
});

function chunk(index, fill) {
  const bytes = Buffer.alloc(chunkSize, fill);
  bytes.writeUInt32LE(index);
  bytes[chunkSize - 1] = 10;
  return bytes;
}

function* fixture(workload) {
  if (workload === "jsonl") {
    // 512 x ~128 KiB tool outputs. Same 16 failures selected on both versions.
    const output = "test completed. ".repeat(8192);
    for (let i = 0; i < 512; i++) {
      yield JSON.stringify({
        timestamp: new Date(1700000000000 + i * 1000).toISOString(),
        payload: { type: "function_call_output", call_id: i, exit_code: i % 32 === 31 ? 1 : 0, output }
      }) + "\n";
    }
  } else {
    for (let i = 0; i < (workload === "download" ? 512 : 64); i++) yield chunk(i, 0);
  }
}

async function run() {
  const temp = await fs.mkdtemp(join(tmpdir(), "bridge-bench-"));
  try {
    if (baseline) {
      // Run the actual old services without changing the checkout or installing a second dependency tree.
      const archive = join(temp, "source.tar");
      execFileSync("git", ["archive", "-o", archive, baseline, "bridge/src", "bridge/package.json"], {
        cwd: resolve(bridge, "..")
      });
      execFileSync("tar", ["-xf", archive, "-C", temp]);
      await fs.symlink(resolve(bridge, "../node_modules"), join(temp, "node_modules"), "junction");
    }
    for (const workload of ["download", "overwrite", "jsonl"]) {
      const root = join(temp, workload);
      await fs.mkdir(root);
      const path = workload === "jsonl" ? "session.jsonl" : "data.bin";
      await fs.writeFile(join(root, path), fixture(workload));
      const args = ["--import", "tsx", import.meta.filename, "--worker", workload];
      if (baseline) args.push("--baseline", baseline);
      execFileSync(process.execPath, args, {
        cwd: bridge, stdio: "inherit",
        env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp }
      });
    }
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

// Count bytes delivered to Bridge, not requested lengths or physical disk I/O.
// Both implementations use fs/promises.readFile or FileHandle.read. Include
// scratch reads in read_bytes, but keep the original file separately visible.
function instrument(source, size) {
  const stats = {
    read_bytes: 0, source_read_bytes: 0, sha256_bytes: 0, full_sha256: 0,
    chunk_sha256: 0, calls: 0, returned_bytes: 0
  };
  const record = (path, bytes) => {
    stats.read_bytes += bytes;
    if (path === source) stats.source_read_bytes += bytes;
  };
  const { open, readFile } = fs;
  fs.readFile = async (path, ...args) => {
    const data = await readFile(path, ...args);
    record(path, Buffer.byteLength(data));
    return data;
  };
  fs.open = async (path, ...args) => {
    const file = await open(path, ...args);
    const read = file.read.bind(file);
    file.read = async (...args) => {
      const result = await read(...args);
      record(path, result.bytesRead);
      return result;
    };
    return file;
  };
  crypto.createHash = (algorithm, ...args) => {
    const hash = createHash(algorithm, ...args);
    if (algorithm !== "sha256") return hash;
    let bytes = 0;
    const update = hash.update.bind(hash);
    const finish = hash.digest.bind(hash);
    hash.update = (data, encoding) => {
      bytes += Buffer.byteLength(data, encoding);
      return update(data, encoding);
    };
    hash.digest = (...args) => {
      stats.sha256_bytes += bytes;
      if (bytes === size) stats.full_sha256++;
      if (bytes === chunkSize) stats.chunk_sha256++;
      return finish(...args);
    };
    return hash;
  };
  syncBuiltinESMExports();
  return stats;
}

async function measure() {
  const source = baseline ? join(tmpdir(), "bridge") : bridge;
  const load = name => import(pathToFileURL(join(source, "src/services", name + ".ts")).href);
  const { RootRegistry } = await load("root-registry");
  const { FileTransferService } = await load("file-transfer-service");
  const { SearchService } = await load("search-service");
  const { PathSandbox } = await load("path-sandbox");
  const root = await fs.realpath(join(tmpdir(), worker));
  const path = worker === "jsonl" ? "session.jsonl" : "data.bin";
  const file = join(root, path);
  const { size } = await fs.stat(file);
  const writes = { enabled: true, allowed_globs: [path], max_bytes_per_write: size };
  const registry = await RootRegistry.fromConfig({ repos: [{ repo_id, display_name: repo_id, root, writes }] });
  const original = createHash("sha256");
  const replacement = createHash("sha256");
  if (worker !== "jsonl") {
    for (let i = 0; i < size / chunkSize; i++) {
      original.update(chunk(i, 0));
      if (worker === "overwrite") replacement.update(chunk(i, 46));
    }
  }
  const expected = original.digest("hex");
  const next = replacement.digest("hex");
  const stats = instrument(file, size);
  const capture = response => {
    stats.calls++;
    stats.returned_bytes += Buffer.byteLength(JSON.stringify(response));
    return response;
  };
  const start = performance.now();
  if (worker === "jsonl") {
    const options = baseline
      ? { query: '"exit_code":1', include_globs: [path] }
      : {
          file_path: path, format: "jsonl", filters: [{ field: "payload.exit_code", op: "eq", value: 1 }],
          select: ["payload.call_id", "payload.exit_code"], max_bytes: 65536
        };
    const ids = [];
    let cursor;
    for (;;) {
      const page = capture(await new SearchService(new PathSandbox(root)).search({ ...options, mode: "literal", max_results: 4, cursor }));
      for (const result of page.results) {
        ids.push(baseline ? JSON.parse(result.text).payload.call_id : result.fields["payload.call_id"]);
      }
      if (!page.truncated) break;
      assert.ok(page.next_cursor && page.next_cursor !== cursor && stats.calls < 512);
      cursor = page.next_cursor;
    }
    assert.deepEqual(ids, Array.from({ length: 16 }, (_, i) => 32 * i + 31));
  } else {
    for (let offset = 0; offset < size; offset += chunkSize) {
      const service = new FileTransferService(registry);
      const input = { repo_id, path, offset };
      if (worker === "download") {
        const result = capture(await service.download({ ...input, expected_sha256: offset ? expected : undefined }));
        const bytes = Buffer.from(result.data_base64, "base64");
        assert.equal(result.sha256, expected);
        assert.equal(result.chunk_sha256, digest(bytes));
        assert.ok(bytes.equals(chunk(offset / chunkSize, 0)));
        assert.equal(result.next_offset, offset + chunkSize);
        assert.equal(result.complete, result.next_offset === size);
      } else {
        const bytes = chunk(offset / chunkSize, 46);
        const result = capture(await service.upload({
          ...input, size_bytes: size, sha256: next, expected_old_sha256: expected,
          data_base64: bytes.toString("base64"), chunk_sha256: digest(bytes)
        }));
        assert.equal(result.next_offset, offset + chunkSize);
        assert.equal(result.complete, result.next_offset === size);
      }
    }
  }
  const wall_ms = Math.round(performance.now() - start);
  assert.ok(stats.source_read_bytes >= size, "Missing source reads in instrumentation");
  if (worker === "download") {
    assert.equal(stats.full_sha256, baseline ? stats.calls : 1);
    if (!baseline) assert.ok(stats.source_read_bytes <= 2 * size);
  } else if (!baseline && worker === "overwrite") {
    assert.equal(stats.full_sha256, 3); // original, staged upload, pre-publication check
    assert.equal(stats.source_read_bytes, 2 * size);
  } else if (!baseline) {
    assert.ok(stats.source_read_bytes < size * 1.05, "Query pages rescanned the source");
    assert.ok(stats.returned_bytes < 8192, "Unexpected unprojected query data");
  }
  process.stdout.write(JSON.stringify({
    revision: baseline ?? "working-tree", node: process.version, platform: process.platform,
    workload: worker, size_bytes: size, wall_ms, peak_rss_kib: process.resourceUsage().maxRSS, ...stats
  }) + "\n");
}

if (worker) await measure();
else await run();

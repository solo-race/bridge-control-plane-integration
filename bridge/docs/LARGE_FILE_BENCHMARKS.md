# Bridge large-file benchmarks

Run from the integration repository root with Node 24 and the workspace
dependencies installed. The baseline needs Git, tar and the indicated revision
in local history. It extracts only the old Bridge sources and package metadata
into a temporary directory and uses the current workspace dependencies.

```sh
node bridge/scripts/benchmark-large-files.mjs --baseline dfa1cfddcafdab7b05de93f97ca262e173116f1b
node bridge/scripts/benchmark-large-files.mjs
```

The current-tree run checks correctness and **work**, not timing thresholds.
Each workload runs in a fresh process. Calls instantiate new services in that
process, like successive MCP requests. The script uses generated test files;
no real sessions or network access are required.

## Sample paired run

Node 24.19.0, Alpine Linux arm64 under PRoot, baseline followed by working
tree. Time is elapsed milliseconds excluding fixture creation and module
imports, including serialization and client checks. RSS is process peak KiB
including Node and tsx. The byte counters measure data delivered by
`fs.promises.readFile` and `FileHandle.read`, **not** physical device I/O.
Returns are UTF-8 bytes of serialized service results including cursors and
base64, before MCP framing.

| Workload | Version | ms | Peak RSS KiB | Read bytes | Full SHA-256 | 64 KiB SHA-256 | Returned bytes |
|---|---|---:|---:|---:|---:|---:|---:|
| Download | Old | 46,173 | 193,044 | 17,179,869,184 | 512 | 512 | 44,892,840 |
| Download | New | 14,087 | 125,884 | 67,108,864 | 1 | 1,024 | 44,892,840 |
| Overwrite | Old | 3,235 | 140,224 | 276,758,528 | 66 | 64 | 14,510 |
| Overwrite | New | 3,442 | 110,740 | 12,517,376 | 3 | 192 | 14,510 |
| JSONL | Old | 1,301 | 433,600 | 268,703,308 | 0 | 0 | 2,101,328 |
| JSONL | New | 1,876 | 122,660 | 67,784,351 | 0 | 0 | 4,129 |

SHA counts group completed server-side SHA-256 digests by bytes fed to
`update`. The script also prints total SHA-256 input bytes and source-only read
bytes. Client verification does not count toward either hash count.

- **Download:** 512 aligned 64 KiB chunks of one 32 MiB file. The old
  snapshot path allocated and hashed the entire source per call. The new path
  reads the source once to compute the full digest, check for secrets and
  fingerprint the blocks, then once in aggregate to verify and return those
  blocks. The same digest must be supplied on continuations. This takes
  64 MiB of reads rather than 16 GiB. Unaligned ranges can span two blocks;
  each additional process or evicted snapshot needs another full scan. To
  preserve assignment detection across block boundaries, the secret scanner
  carries an unfinished line, at worst the 32 MiB file limit without newlines.
- **Overwrite:** 64 chunks replacing a 4 MiB target. Previously the target
  was read 65 times, now twice (first chunk and publication). Both versions
  read the staged prefix once at completion and verify the full incoming
  file. The 3 new full digests include that incoming hash. This reduces
  repeated work, not the cost of scratch locking and durable publication.
- **JSONL:** 512 ~128 KiB records, four pages of four failures each.
  Previously the literal search for `"exit_code":1` materialized and split the
  entire file on every page and returned complete matching lines. Now an
  equality filter projects only `payload.call_id` and `payload.exit_code`.
  The script verifies identical IDs in order. Reads include file
  classification, cursor anchors, lookahead and revisiting the next match.
  The output is about 509 times smaller. Structured parsing and redaction
  still cost CPU; this is not a claim of universally lower local latency.

Wall times vary with machine load and filesystem. In this pair only download
was faster; the query and overwrite improvements were in data volume and
peak memory. The measurements omit network round trips and model processing.
For API usage see [repo_search](TOOL_SURFACE.md#repo_search) and
[repo_download_file](TOOL_SURFACE.md#repo_download_file).

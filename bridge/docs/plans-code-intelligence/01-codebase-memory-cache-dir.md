# Code Intelligence 01 — Configurable Codebase Memory cache directory

Status: Planned

Baseline: `main` at `0ec193082016e74a8249df8dd70f4b0a6417ae5c`.

## Goal

Allow a GPT Repo MCP installation to choose the filesystem root used by the optional `codebase-memory-mcp` provider for its SQLite databases, WAL files, and related cache artifacts, instead of always inheriting the provider's default user cache location.

The intended configuration is a single optional global field:

```json
{
  "code_intelligence": {
    "provider": "codebase_memory",
    "executable": "D:\\Tools\\codebase-memory-mcp.exe",
    "cache_dir": "D:\\CodebaseMemoryCache",
    "query_timeout_ms": 3000,
    "index_timeout_ms": 1800000
  }
}
```

When `cache_dir` is configured, GPT Repo MCP must launch Codebase Memory with `CBM_CACHE_DIR=<configured absolute path>`. When it is omitted, current behavior must remain unchanged and Codebase Memory keeps deciding its own default cache location.

## Problem and boundary

`codebase-memory-mcp` supports the `CBM_CACHE_DIR` environment variable, but GPT Repo MCP currently exposes only the provider executable and timeout settings. On Windows this commonly leaves provider data under the user's system-drive cache directory. Large indexes or upstream WAL-growth failures can therefore consume C: even when repositories and GPT Repo MCP itself live elsewhere.

This feature is only a cache-location control. It must not claim to solve upstream SQLite WAL growth, checkpoint starvation, duplicate indexing, stale MCP process lifetime, or cache retention. Those remain Codebase Memory responsibilities. The value here is operational isolation and predictable cleanup: operators can place provider state on a non-system volume and know where that state lives.

## Current path

The current configuration and launch chain is:

```text
config.local.json
  -> src/config/schema.ts / CodeIntelligenceConfigSchema
  -> RootRegistry.codeIntelligence
  -> src/runtime/bootstrap.ts / createRuntimeContext
  -> createCodebaseMemoryClientFactory(executable)
  -> src/services/codebase-memory-client.ts
  -> StdioClientTransport env
       CBM_ALLOWED_ROOT=<repo root>
       CBM_LOG_LEVEL=error
  -> codebase-memory-mcp chooses its default cache directory
```

The implementation should add one value to this chain without creating a second configuration source.

## Architectural decisions

### D1 — Global provider setting

`cache_dir` belongs under the existing global `code_intelligence` block, not under individual repositories. Codebase Memory itself maintains a shared cache containing indexes for multiple repositories, so a per-repository cache-root setting would introduce unnecessary process/environment variation.

### D2 — Absolute path only

`cache_dir` must be a non-empty absolute filesystem path, using the same `node:path` `isAbsolute` style already used for `code_intelligence.executable`.

Do not require the directory to exist during config parsing. Directory creation and provider-specific layout remain upstream behavior. Config loading should validate syntax and intent, not mutate the filesystem.

### D3 — Optional and backward compatible

Existing configuration without `cache_dir` must parse identically and launch the provider with the same environment as before. Do not synthesize a GPT Repo MCP-owned default path.

### D4 — Narrow environment exposure

Only the dedicated `cache_dir` field may become `CBM_CACHE_DIR`. Do not add generic environment-variable passthrough, arbitrary provider arguments, shell interpolation, or client-provided path overrides.

The child launch must continue to set `CBM_ALLOWED_ROOT` to the exact approved repository root and `CBM_LOG_LEVEL=error`. The existing `cwd: tmpdir()` behavior must remain unchanged; cache placement is controlled through `CBM_CACHE_DIR`, not by changing process cwd.

### D5 — No cache management

GPT Repo MCP must not enumerate, delete, prune, migrate, checkpoint, or repair Codebase Memory cache files as part of this feature. In particular, do not add a cleanup tool or silently move an existing default cache into the new directory.

Changing `cache_dir` simply changes where subsequently launched provider processes look for and create provider state. Existing data at the old location remains untouched and may be removed manually after the operator confirms the new configuration works.

## Implementation plan

### Phase 1 — Extend configuration schema

Modify `src/config/schema.ts` so `CodeIntelligenceConfigSchema` accepts:

```ts
cache_dir: z.string()
  .min(1)
  .refine(isAbsolute, "code_intelligence.cache_dir must be an absolute path")
  .optional()
```

Keep the object strict so misspellings still fail closed. No migration is required because the field is additive and optional.

Add configuration tests covering:

- an absolute `cache_dir` is accepted and preserved;
- omission remains valid;
- a relative `cache_dir` is rejected at `code_intelligence.cache_dir`;
- unknown Code Intelligence fields remain rejected by the strict schema.

### Phase 2 — Thread cache_dir through runtime bootstrap

Modify `src/runtime/bootstrap.ts` to pass the parsed optional cache directory into `createCodebaseMemoryClientFactory` together with the executable.

Preferred contract:

```ts
createCodebaseMemoryClientFactory(executable, cacheDir?)
```

Keep the factory's repository-root argument unchanged; repository authorization and provider process configuration are separate concerns.

### Phase 3 — Bind CBM_CACHE_DIR at process launch

Modify `src/services/codebase-memory-client.ts` so the `StdioClientTransport` environment includes `CBM_CACHE_DIR` only when `cacheDir` is configured.

Required effective behavior:

```text
configured cache_dir
  -> CBM_CACHE_DIR=<exact configured value>

cache_dir omitted
  -> no GPT Repo MCP CBM_CACHE_DIR override
```

Do not rewrite, normalize to a different volume, append provider subdirectories, or derive the value from repository roots. The schema establishes that the configured value is absolute; the provider owns the directory beneath that boundary.

If testability of the transport environment requires a small helper, keep it local and purpose-specific rather than introducing a generalized process-launch abstraction.

### Phase 4 — Documentation

Update `docs/SETUP.md` in the existing Codebase Memory configuration section to show `cache_dir` as optional and explain:

- it maps to Codebase Memory's `CBM_CACHE_DIR`;
- it is useful for keeping provider databases/WAL files off the system drive;
- changing it does not migrate or delete the previous cache;
- it does not fix upstream WAL/checkpoint/index-worker defects;
- operators should stop active Codebase Memory processes before manually deleting an old cache location.

Update other public docs only if they duplicate the exact Code Intelligence configuration schema. Do not create a separate cache-management guide for this small feature.

## Expected implementation surface

Primary files:

```text
src/config/schema.ts
src/runtime/bootstrap.ts
src/services/codebase-memory-client.ts
tests/config-store.test.ts and/or tests/code-intelligence-service.test.ts
docs/SETUP.md
```

Potentially affected type propagation through `RootRegistry` should be inspected, but no independent registry setting or persistence layer should be introduced unless the existing inferred schema type requires a mechanical update.

`config.example.json` does not need to become Codebase Memory-specific unless implementation review finds that optional-provider examples are intentionally maintained there.

## Validation

Minimum validation should prove both configured and legacy paths:

1. TypeScript build/typecheck succeeds.
2. Existing configuration tests remain green.
3. Existing Code Intelligence service/index tests remain green.
4. Absolute `code_intelligence.cache_dir` parses and survives through `RootRegistry`.
5. Relative `cache_dir` fails config validation.
6. A provider launch with configured `cache_dir` receives the exact value as `CBM_CACHE_DIR`.
7. A provider launch without `cache_dir` does not receive a new GPT Repo MCP cache override.
8. `CBM_ALLOWED_ROOT`, `CBM_LOG_LEVEL`, `cwd: tmpdir()`, executable validation, query/index timeouts, and explicit-index approval behavior remain unchanged.

If a direct transport-level assertion is impractical without coupling tests to MCP SDK internals, extract the smallest deterministic environment-construction helper and test that helper. Do not weaken validation by testing only schema parsing.

## Explicit exclusions

This plan does not:

- patch `codebase-memory-mcp`;
- cap cache or WAL size;
- force SQLite checkpoints;
- serialize upstream index workers;
- kill stale provider processes;
- add automatic cache cleanup/pruning;
- migrate existing Codebase Memory databases;
- expose arbitrary child-process environment variables;
- make cache location configurable per repository;
- change the Code Intelligence tool surface or approval model.

## Completion criteria

The feature is complete when an operator can set one absolute `code_intelligence.cache_dir` value in GPT Repo MCP configuration and every Codebase Memory process launched through that runtime receives it as `CBM_CACHE_DIR`, while installations that omit the field retain current behavior and all existing repository-authorization and indexing boundaries remain unchanged.

# Contributing

## Setup

Install from the workspace root, then stay in `bridge/` for the remaining commands.
Use `corepack pnpm` in place of `pnpm` if the pnpm shim is not on your PATH.

```bash
corepack pnpm install --frozen-lockfile
cd bridge
cp config.example.json config.local.json
```

## Checks

Run focused checks while developing, then run the relevant broader checks before committing:

```bash
pnpm run typecheck
pnpm test -- tests/tool-contracts.test.ts tests/mcp-contract.test.ts
pnpm run lint
pnpm run build
```

Use targeted tests for the area you changed before broad validation.

## Safety Rules

- Do not add shell execution or arbitrary command-runner tools.
- Do not weaken sandbox, secret, path, write, git, or cleanup policies.
- Keep tool changes contract-first: contracts -> tool registry -> handlers -> services.
- Keep tool definitions metadata-only and handlers thin.
- Put real behavior in services and policy decisions in policy/service layers.
- Mutating tools require explicit policy, safe defaults, and focused tests.

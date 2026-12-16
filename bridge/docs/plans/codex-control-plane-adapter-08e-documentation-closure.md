# Stage 8E — Documentation and operational closure

Status: Planned

## Goal

Publish only verified operating instructions and close the stage.

## Preconditions

Stage 8D is complete. Inherit the [Stage 8 boundaries](codex-control-plane-adapter-08-docs-live-smoke-autostart.md).

## Implementation steps

1. Finalize canonical setup, configuration, lifecycle and troubleshooting documentation from verified 8A–8D behavior. Explain boundaries among ChatGPT, GPT Repo, runner, upstream worker, Codex and approved roots without duplicating stage design.

2. Verify examples and document links, then run the ordinary test, typecheck, lint and build gates with the actual live evidence from 8C and startup evidence from 8D.

3. Keep any missing live/startup validation explicitly pending. Mark 8A–8E and the parent implemented only after both automated and Windows operation gates pass.

## Tests and evidence

Check documented commands and lifecycle interpretation against the verified install and evidence.

## Acceptance gate

A fresh Windows operator can configure, start, inspect, stop and recover the system using the shipped documentation.

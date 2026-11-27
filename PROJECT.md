---
schema: "project-records/v1"
kind: "project"
id: "project-knowledge"
updated: "2026-11-27"
baseline: "release-0.1.0"
scope: "docs/project/SCOPE.md"
architecture: "docs/project/ARCHITECTURE.md"
roadmap: "docs/project/ROADMAP.md"
decisions: "docs/project/DECISIONS.md"
worklog: "docs/project/work/2026-11.md"
---
# Project Knowledge (`v0.1.1`)

Local TypeScript + Tree-sitter MCP server (`pk-mcp`), portable `project-records/v1` schema tools, and `code_refs` drift checking.

## Current State — 2026-11-27

- `packages/mcp-server` exposes `get_project_context`, `get_file_outline`, and `read_code_range` over stdio MCP and CLI (`pk-mcp`).
- Offline replay and sandbox checks pass after Item 1–3a hardening (`20/20` MCP/CLI tests, `16/16` `bench/run.mjs --strict`, `24/24` pinned external repo probes, Python/record tests, and quickstart tests).
- Repository is temporarily private with GitHub Pages disabled pending maintainer-approved opt-in real-client re-test (`packages/mcp-server/bench/client-bench.mjs --execute`) and final acceptance (`Roadmap` `Acceptance: pending`).

## Navigation

[Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Roadmap](docs/project/ROADMAP.md) · [Decisions](docs/project/DECISIONS.md) · [Worklog](docs/project/work/2026-11.md)

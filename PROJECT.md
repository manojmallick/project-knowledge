---
schema: "project-records/v1"
kind: "project"
id: "project-knowledge"
updated: "2026-11-29"
baseline: "release-0.1.0"
scope: "docs/project/SCOPE.md"
architecture: "docs/project/ARCHITECTURE.md"
roadmap: "docs/project/ROADMAP.md"
decisions: "docs/project/DECISIONS.md"
worklog: "docs/project/work/2026-11.md"
---
# Project Knowledge (`v0.1.1`)

Local TypeScript + Tree-sitter MCP server (`pk-mcp`), portable `project-records/v1` schema tools, and `code_refs` drift checking.

## Current State — 2026-11-29

- `packages/mcp-server` exposes `get_project_context` (with name-based caller-intent routing), `get_file_outline`, and `read_code_range` over stdio MCP (`1,429`-char schema + instructions, untouched 3-tool surface) and CLI (`pk-mcp serve|context|outline|range|refs|drift`).
- Offline replay and sandbox checks pass (`31/31` MCP/CLI tests including `76` shared drift conformance cases, TS/Python/Go/Rust caller fixtures, and Node/Python `checked` reference-count parity; `13/13` Python tool tests, `15/15` validator tests, `16/16` `bench/run.mjs --strict`, `24/24` pinned external repo probes, quickstart tests, paired `claude-sonnet-5-5` benchmarks, plus [Section 9.1 head-to-head](docs/benchmarks/head-to-head-2026-11.md) baseline and Part B Set 2 callers reaching `10/10` full at `270` mean tokens vs `Serena`'s `489`).
- Repository remains `PRIVATE` with GitHub Pages disabled while iterating after hardening (`Roadmap` `Acceptance: accepted` for `0.1.x` scope; npm publishing remains out of scope).

## Navigation

[Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Roadmap](docs/project/ROADMAP.md) · [Decisions](docs/project/DECISIONS.md) · [Worklog](docs/project/work/2026-11.md)

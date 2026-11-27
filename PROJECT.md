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
- Offline replay and sandbox checks pass after Item 1–3b hardening (`20/20` MCP/CLI tests, `16/16` `bench/run.mjs --strict`, `24/24` pinned external repo probes, Python/record tests, quickstart tests, and a 30-run `claude-sonnet-5-5` SigMap paired test with `15/15` `pk-mcp` adoption, `30/30` `2/2`, `-20.3%` input tokens).
- Repository remains temporarily private with GitHub Pages disabled pending maintainer review and final public release acceptance (`Roadmap` `Acceptance: pending`).

## Navigation

[Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Roadmap](docs/project/ROADMAP.md) · [Decisions](docs/project/DECISIONS.md) · [Worklog](docs/project/work/2026-11.md)

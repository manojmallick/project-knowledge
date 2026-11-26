---
schema: "project-records/v1"
kind: "project"
id: "project-knowledge"
updated: "2026-11-26"
baseline: "release-0.1.0"
scope: "docs/project/SCOPE.md"
architecture: "docs/project/ARCHITECTURE.md"
roadmap: "docs/project/ROADMAP.md"
decisions: "docs/project/DECISIONS.md"
worklog: "docs/project/work/2026-11.md"
---
# Project Knowledge (`v0.1.1`)

Local TypeScript + Tree-sitter MCP server (`pk-mcp`), portable `project-records/v1` schema tools, and `code_refs` drift checking.

## Current State — 2026-11-26

- `packages/mcp-server` exposes `get_project_context`, `get_file_outline`, and `read_code_range` over stdio MCP and CLI (`pk-mcp`).
- Python tooling (`tools/maintain-project-records/`, `tools/sync_catalog.py`, `tools/check_record_drift.py`, `tools/egm_review.py`) runs offline with standard library Python only.
- Included fixtures: `examples/quickstart` (TypeScript + Python) and `packages/mcp-server/bench/fixtures/tsx-app`.
- Early public release (`v0.1.1`); acceptance and external real-agent benchmarks remain pending.

## Navigation

[Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Roadmap](docs/project/ROADMAP.md) · [Decisions](docs/project/DECISIONS.md) · [Worklog](docs/project/work/2026-11.md)

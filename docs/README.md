# Documentation

Structured **Guide** and **Reference** documentation for **Project Knowledge (`0.1.0`)** — combining portable `project-records/v1`, `code_refs` drift checks, and the TypeScript + Tree-sitter MCP server (`packages/mcp-server`).

---

## Guide

| Page | Description |
| --- | --- |
| [Overview](guide/overview.md) | Core workflow, untrusted-input boundary, and when to use or skip MCP lookups |
| [Install](guide/install.md) | Build `packages/mcp-server`, register `.mcp.json`, and initialize `project-records` |
| [Getting Started](guide/getting-started.md) | Sync a catalog, validate records, and run `get_project_context` → `get_file_outline` → `read_code_range` |
| [Drafting, Review & Drift](guide/workflow.md) | `code_refs` hash pinning, stateless spec review (`egm_review.py`), and CI validation |

---

## Reference

| Page | Description |
| --- | --- |
| [MCP Tools](reference/mcp-tools.md) | `get_project_context`, `get_file_outline`, and `read_code_range` schemas, supported languages, and size/budget limits |
| [CLI & Scripts](reference/cli-and-scripts.md) | `pk-mcp`, `project_records.py`, `sync_catalog.py`, `check_record_drift.py`, and `egm_review.py` |

---

## Examples
- [Project Entry](../PROJECT.md) — Current baseline and repository map
- [Quickstart Example](../examples/quickstart/README.md) — TypeScript + Python sample project
- [Architecture](../docs/project/ARCHITECTURE.md) · [Decisions](../docs/project/DECISIONS.md) · [Roadmap](../docs/project/ROADMAP.md)

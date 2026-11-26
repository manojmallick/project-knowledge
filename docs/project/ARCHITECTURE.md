---
schema: "project-records/v1"
kind: "architecture"
id: "project-knowledge-architecture"
updated: "2026-11-26"
code_refs: [{"path": "packages/mcp-server/src/ast.ts", "verified_hash": "4dcd189d1a8e"}, {"path": "packages/mcp-server/src/records.ts", "verified_hash": "d9a2f2cc12c7"}, {"path": "packages/mcp-server/src/index.ts", "verified_hash": "1a472e7f005a"}]
---
# Architecture

Project Knowledge separates structured repository memory (`PROJECT.md`, `docs/project/`) from bounded AST extraction (`packages/mcp-server/`).

| Component | Path | Responsibility |
| --- | --- | --- |
| AST & Index | `packages/mcp-server/src/ast.ts` | TypeScript Compiler API + `web-tree-sitter` symbol extraction, per-query inverted-index invalidation (file changes, additions, removals, `256 KiB` skips), and callee lookup |
| Record & Policy Core | `packages/mcp-server/src/records.ts` | Task classification, YAML/CRLF frontmatter parsing, per-call catalog verification, `256 KiB` size caps with capped/budgeted `skippedFiles` reporting, `code_refs` staleness checks, and token budgeting |
| MCP Server | `packages/mcp-server/src/index.ts` | Stdio MCP tool handlers (`get_project_context`, `get_file_outline`, `read_code_range`) with strict integer `<= 250`-line range enforcement and opt-in `dedup` |
| CLI Entrypoint | `packages/mcp-server/src/cli.ts` | `pk-mcp` subcommands (`serve`, `context`, `outline`, `range`, `drift`) |
| Record & Drift Tools | `tools/` | `project_records.py` schema/link validator, `sync_catalog.py`, `check_record_drift.py`, and `egm_review.py` |

All MCP file reads verify paths against `knowledge-project.json` or canonical project records, reject path traversal and symlinks, and treat repository text as untrusted data.

---
schema: "project-records/v1"
kind: "architecture"
id: "project-knowledge-architecture"
updated: "2026-11-27"
code_refs: [{"path": "packages/mcp-server/src/ast.ts", "verified_hash": "4bda05d05c55"}, {"path": "packages/mcp-server/src/records.ts", "verified_hash": "c9b8d21eff02"}, {"path": "packages/mcp-server/src/index.ts", "verified_hash": "541ea028928a"}]
---

# Architecture

Project Knowledge separates structured repository memory (`PROJECT.md`, `docs/project/`) from bounded AST extraction (`packages/mcp-server/`).

| Component            | Path                                 | Responsibility                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AST & Index          | `packages/mcp-server/src/ast.ts`     | TypeScript Compiler API + `web-tree-sitter` symbol extraction (with heredoc/`case` shell fallback parser), inflection stemming, bounded signature-first body token indexing, generic property-call filtering, per-query inverted-index invalidation (`1 MiB` / `16 KiB`-line / binary skips), and callee lookup |
| Record & Policy Core | `packages/mcp-server/src/records.ts` | Task classification, YAML/CRLF frontmatter parsing, score-filtered record routing, IDF-weighted + exact-specificity/`rankScore` ranking (with all-caps verb guard and non-test production boost), enclosing-block dedup, exact-anchor priority before callee expansion, per-call catalog verification, `1 MiB`/`16 KiB`-line code & `256 KiB` record limits with capped/budgeted `skippedFiles` reporting, `code_refs` staleness checks, and token budgeting |
| MCP Server           | `packages/mcp-server/src/index.ts`   | Stdio MCP tool handlers (`get_project_context`, `get_file_outline`, `read_code_range`) with MCP `instructions`, `readOnlyHint`/`openWorldHint` annotations, compact JSON responses, strict integer `<= 250`-line range enforcement, and opt-in `dedup`                                                                      |
| CLI Entrypoint       | `packages/mcp-server/src/cli.ts`     | `pk-mcp` subcommands (`serve`, `context`, `outline`, `range`, `drift`)                                                                                                                                                                                                                                                      |
| Record & Drift Tools | `tools/`                             | `project_records.py` schema/link validator, `sync_catalog.py`, `check_record_drift.py`, and `egm_review.py`                                                                                                                                                                                                                 |

All MCP file reads verify paths against `knowledge-project.json` or canonical project records, reject path traversal and symlinks, and treat repository text as untrusted data.

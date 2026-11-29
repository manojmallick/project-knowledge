---
schema: "project-records/v1"
kind: "architecture"
id: "project-knowledge-architecture"
updated: "2026-11-29"
code_refs: [{"path": "packages/mcp-server/src/ast.ts", "verified_hash": "349ba232b452"}, {"path": "packages/mcp-server/src/records.ts", "verified_hash": "27177a9fe516"}, {"path": "packages/mcp-server/src/index.ts", "verified_hash": "d0e7d1ae0ae6"}]
---

# Architecture

Project Knowledge separates structured repository memory (`PROJECT.md`, `docs/project/`) from bounded AST extraction (`packages/mcp-server/`).

| Component            | Path                                 | Responsibility                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AST & Index          | `packages/mcp-server/src/ast.ts`     | TypeScript Compiler API + `web-tree-sitter` symbol extraction (including top-level `UPPER_SNAKE_CASE` constants, heredoc/`case` shell fallback parser, and intra-file Bash sibling call resolution), inflection stemming, bounded signature-first body token indexing (`64`–`128` tokens), generic property-call filtering, inverted call-to-files index (`queryCallerFiles`), per-query inverted-index invalidation (`1 MiB` / `16 KiB`-line / binary skips), and exact symbol frequency lookup |
| Record & Policy Core | `packages/mcp-server/src/records.ts` | Task classification (including caller-intent detection via `parseCallerIntent`), YAML/CRLF frontmatter parsing, score-filtered record routing, IDF-weighted + exact-specificity/`rankScore` ranking (with all-caps verb & prose-to-UPPER/Pascal conflict guards, test/`.d.ts`/generated damping, exact-symbol frequency checks, log-scaled explicit file-mention boost, and same-file sibling preservation), name-based `findReferences` and `get_project_context` caller routing, enclosing-block dedup, exact-anchor priority before callee expansion, per-call catalog verification, limits & `skippedFiles` reporting, `code_refs` reference-count parity with `tools/check_record_drift.py`, and token budgeting |
| MCP Server           | `packages/mcp-server/src/index.ts`   | Stdio MCP tool handlers (`get_project_context`, `get_file_outline`, `read_code_range`) with search-oriented MCP `instructions`, `readOnlyHint`/`openWorldHint` annotations, compact JSON responses, strict integer `<= 250`-line range enforcement, and opt-in `dedup`                                                                      |
| CLI Entrypoint       | `packages/mcp-server/src/cli.ts`     | `pk-mcp` subcommands (`serve`, `context`, `outline`, `range`, `refs`, `drift`)                                                                                                                                                                                                                                              |
| Record & Drift Tools | `tools/`                             | `project_records.py` schema/link validator, `sync_catalog.py`, `check_record_drift.py`, and `egm_review.py`                                                                                                                                                                                                                 |

All MCP file reads verify paths against `knowledge-project.json` or canonical project records, reject path traversal and symlinks, and treat repository text as untrusted data.

The record grammar for `code_refs` is implemented twice (`records.ts` for the server and `pk-mcp drift`, `tools/check_record_drift.py` for dependency-free CI). `tools/drift-conformance.json` is the single statement of the expected verdicts; both test suites run every case, so the two parsers cannot drift apart unnoticed. Both fail closed: text that looks like a `code_refs` key but is not valid frontmatter is an error.

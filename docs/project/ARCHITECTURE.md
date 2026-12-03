---
schema: "project-records/v1"
kind: "architecture"
id: "project-knowledge-architecture"
updated: "2026-12-03"
code_refs: [{"path": "packages/mcp-server/src/ast.ts", "verified_hash": "6919a1d97851"}, {"path": "packages/mcp-server/src/records.ts", "verified_hash": "6f375fdcb576"}, {"path": "packages/mcp-server/src/index.ts", "verified_hash": "d0e7d1ae0ae6"}]
---

# Architecture

Project Knowledge separates structured repository memory (`PROJECT.md`, `docs/project/`) from bounded AST extraction (`packages/mcp-server/`).

| Component            | Path                                 | Responsibility                                                                                                                                                                                                                                                                                                              |
| -------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AST & Index          | `packages/mcp-server/src/ast.ts`     | TypeScript Compiler API + `web-tree-sitter` symbol extraction (including top-level `UPPER_SNAKE_CASE` constants and the functions inside them, heredoc/`case` shell fallback parser, and intra-file Bash sibling call resolution), inflection stemming, bounded signature-first body token indexing (`64`–`128` tokens), generic property-call filtering, inverted call-to-files index (`queryCallerFiles`, including calls made outside every symbol), per-query inverted-index invalidation (`1 MiB` / `16 KiB`-line / binary skips), and exact symbol frequency lookup |
| Record & Policy Core | `packages/mcp-server/src/records.ts` | Task classification (including caller-intent detection via `parseCallerIntent`), YAML/CRLF frontmatter parsing, score-filtered record routing, IDF-weighted + exact-specificity/`rankScore` ranking (with all-caps verb & prose-to-UPPER/Pascal conflict guards, test/`.d.ts`/generated damping, exact-symbol frequency checks, log-scaled explicit file-mention boost, and same-file sibling preservation), name-based `findReferences` and `get_project_context` caller routing, enclosing-block dedup, exact-anchor priority before callee expansion, per-call catalog verification, limits & `skippedFiles` reporting, `code_refs` reference-count parity with `tools/check_record_drift.py`, and token budgeting |
| Grammar Runtime      | `packages/mcp-server/src/treesitter.ts` | The only loader of Tree-sitter. Discards a runtime that threw, switches off a grammar after 20 failures; pins use a separate runtime                                       |
| Symbol Pin Resolver  | `packages/mcp-server/src/pins.ts`    | Line ranges for `code_refs` symbol pins from the TypeScript Compiler API and Tree-sitter; fails closed on anything the parser cannot vouch for                                                                              |
| MCP Server           | `packages/mcp-server/src/index.ts`   | Stdio MCP tool handlers (`get_project_context`, `get_file_outline`, `read_code_range`) with search-oriented MCP `instructions`, `readOnlyHint`/`openWorldHint` annotations, compact JSON responses, strict integer `<= 250`-line range enforcement, and opt-in `dedup`                                                                      |
| CLI Entrypoint       | `packages/mcp-server/src/cli.ts`     | `pk-mcp` subcommands (`serve`, `context`, `outline`, `range`, `refs`, `drift`)                                                                                                                                                                                                                                              |
| Record & Drift Tools | `tools/`                             | `project_records.py` schema/link validator, `sync_catalog.py`, `check_record_drift.py`, and `egm_review.py`                                                                                                                                                                                                                 |

All MCP file reads verify paths against `knowledge-project.json` or canonical project records, reject path traversal and symlinks, and treat repository text as untrusted data.

The record grammar for `code_refs` is implemented twice (`records.ts` for the server and `pk-mcp drift`, `tools/check_record_drift.py` for dependency-free CI). `tools/drift-conformance.json` is the single statement of the expected verdicts; both test suites run every case, so the two parsers cannot drift apart unnoticed. Both fail closed: text that looks like a `code_refs` key but is not valid frontmatter is an error.

Symbol pins (a `code_refs` entry with `symbol`) are the one exception: only `pk-mcp drift` and `get_project_context` verify them, through `pins.ts`. The Python checker has no parser and fails closed on them, or with `--defer-symbol-pins` lists them as deferred and unverified; whole-file pins work in both. Node also fails closed on a syntax error anywhere in the file, non-UTF-8 content, a missing or ambiguous symbol, and any unsupported language, including Bash (its grammar build crashes on heredocs and `case`). The pinned range includes decorators, annotations and Rust attributes, not doc comments.

`drift --propose` never edits a record. It writes only inside `drift-proposals/`, through no symlink, and replaces nothing but an earlier proposal (both checkers).

# Changelog

## [0.1.0] - 2026-11-25

Initial early public release of the MCP server (`project-knowledge-mcp` / `pk-mcp`) and portable `project-records/v1` tooling.

### Added
- Unified MCP server & CLI (`packages/mcp-server`): `get_project_context`, `get_file_outline`, and `read_code_range` over stdio and `pk-mcp` CLI subcommands (`serve`, `context`, `outline`, `range`, `drift`).
- TypeScript Compiler API AST extraction (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`) and `web-tree-sitter` WASM extraction (`.py`, `.go`, `.rs`, `.java`, `.c`, `.h`, `.cpp`, `.sh`).
- Catalog-only read allowlisting (`knowledge-project.json` + canonical records), `256 KiB` file cap, integer `<= 250`-line slicing, opt-in session deduplication (`dedup`), and mid-session deleted-file resilience.
- Portable record validator (`tools/maintain-project-records/`), catalog sync (`tools/sync_catalog.py`), CRLF/YAML-capable SHA-256 `code_refs` drift checker (`tools/check_record_drift.py`), and hardened spec audit packager (`tools/egm_review.py`).
- Offline example (`examples/quickstart`) and TSX benchmark fixture (`packages/mcp-server/bench/fixtures/tsx-app`), plus GitHub Actions CI for Ubuntu and macOS.

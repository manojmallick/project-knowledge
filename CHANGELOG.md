# Changelog

## [0.1.1] - 2026-11-25

### Fixed
- **Fail-closed drift checking:** `tools/check_record_drift.py` and `packages/mcp-server/src/records.ts` now check `PROJECT.md` and every `.md` recursively under `docs/project/`, handle UTF-8 BOMs, leading blank lines, quoted `code_refs` keys/fields, unindented YAML lists, commented `code_refs:` headers, and multi-line `[...]` JSON arrays consistently, fail closed on malformed `---` frontmatter or empty non-`[]` / malformed `code_refs`, and refuse `--refresh` without mutating broken records.
- **Relative EGM audit paths & inventory:** `tools/egm_review.py` now writes `Source Audit` paths relative to `--root` (or basename only when outside `--root`) and populates `Catalogued Code Files` from `<root>/knowledge-project.json`.
- **Catalog extension & limit parity:** `tools/sync_catalog.py` now catalogs `.mjs`, `.cjs`, `.h`, and `.bash`, and skips and reports symlinks and files over `256 KiB`.
- **Honest benchmark summary:** `packages/mcp-server/bench/run.mjs` prints `saves X%` or `uses X% more` (eliminating `--X%`), defines `PASS` as matching expected content/checks, and reports how many token-measured cases used more tokens than baseline.
- **Pinned & sanitized docs scripts:** `docs/index.html` pins exact versions of `marked` (`18.3.0` via `lib/marked.umd.js`) and `DOMPurify` (`3.5.0`) with verified `sha384` SRI hashes and `crossorigin="anonymous"`, sanitizing rendered Markdown before assigning `innerHTML`.

## [0.1.0] - 2026-11-25

Initial early public release of the MCP server (`project-knowledge-mcp` / `pk-mcp`) and portable `project-records/v1` tooling.

### Added
- Unified MCP server & CLI (`packages/mcp-server`): `get_project_context`, `get_file_outline`, and `read_code_range` over stdio and `pk-mcp` CLI subcommands (`serve`, `context`, `outline`, `range`, `drift`).
- TypeScript Compiler API AST extraction (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`) and `web-tree-sitter` WASM extraction (`.py`, `.go`, `.rs`, `.java`, `.c`, `.h`, `.cpp`, `.sh`).
- Catalog-only read allowlisting (`knowledge-project.json` + canonical records), `256 KiB` file cap, integer `<= 250`-line slicing, opt-in session deduplication (`dedup`), and mid-session deleted-file resilience.
- Portable record validator (`tools/maintain-project-records/`), catalog sync (`tools/sync_catalog.py`), CRLF/YAML-capable SHA-256 `code_refs` drift checker (`tools/check_record_drift.py`), and hardened spec audit packager (`tools/egm_review.py`).
- Offline example (`examples/quickstart`) and TSX benchmark fixture (`packages/mcp-server/bench/fixtures/tsx-app`), plus GitHub Actions CI for Ubuntu and macOS.

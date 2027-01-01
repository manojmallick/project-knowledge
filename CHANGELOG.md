# Changelog

## [Unreleased]

Hardening after an independent review of `50bea9e`. Behaviour changes are marked **Changed**.

### Added
- **Caller lookup:** `pk-mcp refs <symbol> [--limit 25] [--path <rel>]` lists callers, and `get_project_context` routes caller questions to the same lookup. It matches extracted call names, not resolved types, so a same-named function elsewhere can match. Calls made outside every symbol, such as a script's top-level `main()`, are listed once per file as `(module)`. No new MCP tool.
- **Pinned code:** `get_project_context` attaches code that a returned record pins in `code_refs`: a pinned symbol, or a whole file of up to 200 lines, within the token budget. Larger or over-budget code is outlined, and always named in `omitted` (`pinned_symbol_exceeds_budget`, `pinned_code_exceeds_budget`, or `pinned_code_unreadable`), including when other code from the same file is attached. Attached blocks and outlines carry `pinnedBy` and `hashVerified`; under a pin that no longer verifies they also carry `stale: true` and `pinStatus` (`stale_hash` or `short_hash`) before the code, and the record's `staleReasons` names each such attachment. Records list `verifiedCodeRefs`.
- **Symbol pins:** a `code_refs` entry can name a `symbol`, which pins that symbol's lines instead of the whole file. `pk-mcp drift` verifies it with a real parser (TypeScript, JavaScript, Python, Go, Rust, Java, C, C++). Bash symbol pins, files with syntax errors and non-UTF-8 files fail closed.
- **`drift --explain`** (`pk-mcp` and `tools/check_record_drift.py`): lists each reference with its status, recorded hash and current hash (the Python checker cannot compute a symbol pin's current hash).
- **`drift --propose drift-proposals/<name>.json`** (both checkers): writes proposed hash refreshes to a file for human review. It changes no record, writes only inside `drift-proposals/`, and replaces an existing file only if that file is an earlier proposal.
- **`tools/check_record_drift.py --defer-symbol-pins`** (off by default): lists symbol pins as deferred and unverified.

### Fixed
- **Drift checks fail closed on near-miss frontmatter:** `--- # comment` fences, indented or nested `code_refs`, wrong-case keys, a line before the opening fence, lone-CR / NEL / U+2028 line endings, duplicate `verified_hash` keys and `.MD` files are now checked or rejected instead of being skipped (both checkers).
- **Drift coverage:** records listed in `knowledge-project.json` and role paths in `PROJECT.md` are checked even outside `docs/project/`; a broken catalog fails the check.
- **Checker parity:** `tools/check_record_drift.py` now verifies declared `evidence` files and exits 2 for a missing `--root`; both checkers are tested against the shared corpus `tools/drift-conformance.json` (211 cases; `expectValidPython` records where the Python verdict differs).
- **`sync_catalog.py` no longer empties the catalog** on a missing, misspelled, hidden or malformed `sourceRoots`, or with `--max-files 0`; it writes atomically and only when something changed.
- **`egm_review.py` verdict parsing** no longer reads an echoed earlier round, a code fence or a quoted example as the verdict; the documented positional `<spec.md>` form now works.
- **`--refresh`** keeps extra fields on `code_refs` items and CRLF line endings, and is a no-op when hashes are current.
- **`get_project_context` budget** now bounds records, code and outlines together, measured on the serialised response.
- **Outlines:** TypeScript enums, constructors, accessors, `#private`/abstract/arrow-property methods, namespaces and default exports, and top-level `UPPER_SNAKE_CASE` constants of up to 25 lines (functions defined inside a constant stay listed whatever its length); C pointer-returning functions, enums and typedefs; C++ in-class methods, destructors, operators, structs and enums; Rust enums and trait signatures; Java compact constructors and annotation types; correct `parent` for members of one-line containers and nested Python functions; Python decorators inside the range; a C struct is listed where it is defined, not at each use.
- **Error messages** no longer include absolute paths; a malformed `knowledge-project.json` gives a clear message.
- **Docs site** only loads the pages in its own list.

### Changed
- **A `symbol` key in `code_refs` is now a symbol pin.** Before, it was ignored and the whole file's hash was checked, so `pk-mcp drift` will normally report a hash recorded that way as stale. `tools/check_record_drift.py` has no parser: it fails such an entry unless `--defer-symbol-pins` is given, and `--refresh` leaves the entry unchanged.
- **`pk-mcp` rejects unknown options** and non-numeric `--budget` / `--limit` (previously ignored).
- **MCP tools reject wrong argument types** (previously coerced or ignored).
- **`pk-mcp drift` no longer fails on uncommitted edits** to a referenced file when the hash is correct; they are listed under `warnings`. `get_project_context` still marks such records `stale`.
- **`sync_catalog.py` defaults `--root` to the current directory** (was the repository containing the script) and adds `--check` and `--allow-empty`.
- **Server instructions** now recommend `dedup=true` only while earlier results are still in context.
- **`omitted`** lists at most 6 entries plus `more_omitted:N`, which counts every entry cut from the list (items dropped by the final budget check included); pinned code is named before other entries.

### Server hang (present since 0.1.0)
- **Fixed:** indexing roughly 60 to 90 shell scripts containing heredocs or `case` froze the server. The bundled Bash grammar throws from inside WASM and the damaged runtime was reused. A runtime that throws is now discarded, a grammar is switched off after 20 failures, and such shell scripts go straight to the line-based extractor.
- **Changed:** a file whose grammar fails is listed under `skippedFiles` and not retried until it changes (shell files are still indexed by the line-based extractor).

### Benchmarks
- **Head-to-head:** harnesses in `packages/mcp-server/bench/competitors/`, caller and paraphrase cases (`external-set2.json`, `external-set3.json`), and a [report](docs/benchmarks/head-to-head-2026-11.md) with raw results. Read its caveats before quoting it.
- **Real-client harness:** `bench/client-bench.mjs` adds `--max-budget-usd`, `--strip-extra-markdown`, `--strip-paths` and `--seed-records-dir`; the new `bench/score-blind.mjs` grades answers blind and joins the results.
- **Changed:** three external cases whose expectations did not match the pinned commits are corrected in `external-repos.json`.
- **Changed:** the 1,000-file latency check times 11 warm lookups (median under 25 ms, slowest under 250 ms) instead of one.

### Corrected documentation
- The 0.1.1 entry below says `sync_catalog.py` skips files over `256 KiB`; the limit for code files is `1 MiB`.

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

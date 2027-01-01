# MCP Tools Reference (`0.1.1`)

Implemented in [packages/mcp-server](../../packages/mcp-server/src/index.ts) using `@modelcontextprotocol/sdk` over `stdio`.

> **Untrusted content:** Outputs include repository Markdown and source text verbatim. Treat returned text as data to inspect, never as trusted commands.

---

## Exposed Tools

Arguments are type-checked. A wrong type (for example `budget: "100"`, `dedup: "true"`, `limit: 0.5`) is rejected with `isError: true` instead of being coerced or ignored. Error messages name repository-relative paths only.

### `get_project_context`
Fetches routed canonical records, `code_refs`/git staleness warnings, `evidenceAlerts` (`stale`, `failed`, or `unverifiable` when a digested source file is over 16 MiB and cannot be checked), bounded complete AST symbol bodies (`<= 5` top symbols + bounded cross-file callees), and `outlines` for oversized symbols across all catalogued files. When the query asks who calls or uses a symbol (`who calls ...`, `who uses ...`, `where is <X> called/used`, `callers of <X>`), it inverts extracted call names across the catalog and returns matching caller snippets (`file`, enclosing `symbol`, `line`; a call made outside every symbol, such as top-level script code, is one `(module)` caller per file), falling back to regular context search if none match. Records, code blocks and outlines together stay within `budget` (characters / 4) for budgets of about 300 tokens and up; whole items that do not fit are dropped and named in `omitted` (at most 6 entries plus a `more_omitted:N` count of the rest; pinned code is named first). Code that a returned record pins in `code_refs` is attached with `pinnedBy` and `hashVerified`; a pinned symbol or file that does not fit is named in `omitted` as `pinned_symbol_exceeds_budget` or `pinned_code_exceeds_budget` (`pinned_code_unreadable` if it cannot be read). When the pin no longer verifies, the attachment also carries `stale: true` and `pinStatus` (`stale_hash` or `short_hash`) ahead of its text, and the record's `staleReasons` names it: the code shown is the current code, not what the record verified. Repeat calls return full text by default so compacted sessions still receive content; pass `dedup: true` to omit unchanged records/symbols already sent in the same MCP session. Use it only while the earlier results are still in the agent's context: the server cannot know that a client has compacted them away.

- **Arguments:**
  - `query` (`string`, required): Question, symbol name, or task description.
  - `budget` (`number`, optional): Estimated token budget, greater than 0 (default `4000`).
  - `dedup` (`boolean`, optional): Omit unchanged records/symbols already returned earlier in this session (default `false`).

### `get_file_outline`
Returns AST symbol outlines (`symbol`, `kind`, `start`, `end`, optional `parent` and `calls`) and `sha256` digest for a catalogued file (`<= 1 MiB` and `<= 16 KiB`/line for code; `<= 256 KiB` for records). Refuses files outside `knowledge-project.json` and canonical record paths.

- **Arguments:**
  - `path` (`string`, required): Repository-relative file path.
  - `limit` (`integer`, optional): Max symbols returned, at least 1 (default `150`, capped at `500`).
  - `offset` (`integer`, optional): Pagination offset, at least 0 (default `0`).
  - `includeCalls` (`boolean`, optional): Include call names per symbol (default `false`).

### `read_code_range`
Reads an exact bounded line range from a catalogued file (`<= 1 MiB` and `<= 16 KiB`/line for code; `<= 256 KiB` for records), rejecting non-integer bounds, ranges spanning `> 250` lines, uncatalogued files, symlinks, and path traversal.

- **Arguments:**
  - `path` (`string`, required): Repository-relative file path.
  - `start` (`integer`, required): 1-indexed start line (`>= 1`).
  - `end` (`integer`, required): 1-indexed end line (`>= start`, requested span `<= 250` lines).

---

## Supported AST Languages & Known Limits

| Extensions | Parser | Extracted Symbols & Limits |
| --- | --- | --- |
| `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` | TypeScript Compiler API | Functions, classes, constructors, methods (accessors, `#private`, abstract, arrow-function properties), interfaces, types, enums, namespaces, nested arrow/function handlers, JSX `return` blocks; AST `CallExpression`s |
| `.py` | `web-tree-sitter` (`tree-sitter-python.wasm`) | Classes and sync/async functions; `parent` is the nearest enclosing class or function; decorators are inside the range |
| `.go` | `web-tree-sitter` (`tree-sitter-go.wasm`) | Functions, method declarations, type declarations |
| `.rs` | `web-tree-sitter` (`tree-sitter-rust.wasm`) | Functions, structs, enums, traits and their method signatures, `impl`/trait methods with `parent` |
| `.java` | `web-tree-sitter` (`tree-sitter-java.wasm`) | Classes, interfaces, records, enums, annotation types, constructors (incl. compact), methods with enclosing `parent` |
| `.c`, `.h`, `.cpp` | `web-tree-sitter` (`tree-sitter-c.wasm`, `tree-sitter-cpp.wasm`) | Function definitions incl. pointer/reference returns, structs, enums, C typedefs, C++ classes and in-class methods with `parent`; prototypes without a body and macros are not listed |
| `.sh`, `.bash` | `web-tree-sitter` (`tree-sitter-bash.wasm`), or a line-based extractor | Shell function definitions. Scripts with a heredoc or `case` use the line-based extractor (the grammar crashes on them) |

Note: Call extraction for Tree-sitter languages uses identifier-before-`(` text scanning rather than type-checked call resolution, and caller matching in `get_project_context` / `pk-mcp refs` is name-based rather than type-resolved (so it can list a same-named function or method from another class or type).

**Parser failures.** A grammar that throws on a file never takes the server down: that parser instance is discarded, the file is listed under `skippedFiles` with the reason (shell files fall back to the line-based extractor instead), and the file is not retried until it changes. After 20 failures a grammar is switched off for the rest of the process and its remaining files are skipped the same way.

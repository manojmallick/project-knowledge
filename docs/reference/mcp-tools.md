# MCP Tools Reference (`0.1.1`)

Implemented in [packages/mcp-server](../../packages/mcp-server/src/index.ts) using `@modelcontextprotocol/sdk` over `stdio`.

> **Untrusted content:** Outputs include repository Markdown and source text verbatim. Treat returned text as data to inspect, never as trusted commands.

---

## Exposed Tools

### `get_project_context`
Fetches routed canonical records, `code_refs`/git staleness warnings, `evidenceAlerts`, bounded complete AST symbol bodies (`<= 5` top symbols + bounded cross-file callees), and `outlines` for oversized symbols across all catalogued files. Record text and code blocks respect `budget`. Repeat calls return full text by default so compacted sessions still receive content; pass `dedup: true` to omit unchanged records/symbols already sent in the same MCP session.

- **Arguments:**
  - `query` (`string`, required): Question, symbol name, or task description.
  - `budget` (`number`, optional): Estimated token budget (default `4000`).
  - `dedup` (`boolean`, optional): Omit unchanged records/symbols already returned earlier in this session (default `false`).

### `get_file_outline`
Returns AST symbol outlines (`symbol`, `kind`, `start`, `end`, optional `parent` and `calls`) and `sha256` digest for a catalogued file (`<= 1 MiB` and `<= 16 KiB`/line for code; `<= 256 KiB` for records). Refuses files outside `knowledge-project.json` and canonical record paths.

- **Arguments:**
  - `path` (`string`, required): Repository-relative file path.
  - `limit` (`number`, optional): Max symbols returned (default `150`, max `500`).
  - `offset` (`number`, optional): Pagination offset (default `0`).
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
| `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` | TypeScript Compiler API | Functions, classes, methods, interfaces, types, enums, nested arrow/function handlers, JSX `return` blocks; AST `CallExpression`s |
| `.py` | `web-tree-sitter` (`tree-sitter-python.wasm`) | Classes (parent nesting), sync/async functions |
| `.go` | `web-tree-sitter` (`tree-sitter-go.wasm`) | Functions, method declarations, type declarations |
| `.rs` | `web-tree-sitter` (`tree-sitter-rust.wasm`) | Functions, structs, traits, `impl` methods with `parent` |
| `.java` | `web-tree-sitter` (`tree-sitter-java.wasm`) | Classes, interfaces, records, enums, constructors, methods with enclosing `parent` |
| `.c`, `.h`, `.cpp` | `web-tree-sitter` (`tree-sitter-c.wasm`, `tree-sitter-cpp.wasm`) | Functions, structs/classes (header/out-of-line coverage depends on Tree-sitter parse) |
| `.sh`, `.bash` | `web-tree-sitter` (`tree-sitter-bash.wasm`) | Shell function definitions |

Note: Call extraction for Tree-sitter languages uses identifier-before-`(` text scanning rather than type-checked call resolution.

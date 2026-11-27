# Project Knowledge (`v0.1.1`)

> **Early Release Notice (`0.1.1`):** APIs, schemas, and language extractors are early-stage and under active iteration.

A local MCP server (`pk-mcp`) and portable Markdown record system (`project-records/v1`) that gives coding agents structured project memory, bounded AST code outlines, targeted line-range reads, and SHA-256 `code_refs` drift checks.

> **Security notice:** Repository Markdown records, catalogs, and source code returned by `pk-mcp` are **untrusted input data** to an agent, not trusted instructions. Review generated plans, edits, and commands separately before execution.

---

## Who It Is For

- Developers working with coding agents (Claude Code, Codex, Cursor, Antigravity) across fresh sessions who want durable scope/architecture/decision records pinned to source SHA-256 hashes.
- Teams working in multi-file or large-file codebases where opening entire 500–5,000 line files wastes tokens, and who want deterministic local AST outlines + `<= 250`-line reads.

---

## Install & Verify (< 5 Minutes)

Requires **Node.js 22+** and **Python 3.10+**.

```sh
git clone https://github.com/manojmallick/project-knowledge.git
cd project-knowledge/packages/mcp-server
npm ci
npm run build
npm test
```

Verify the Python tools and canonical records from the repository root:

```sh
cd ..
python3 -m unittest tools/test_python_tools.py -v
python3 -m unittest discover -s tools/maintain-project-records/scripts -p "test_*.py" -v
python3 tools/maintain-project-records/scripts/project_records.py validate --root .
python3 tools/check_record_drift.py --root . --strict
```

---

## Quick Example (`examples/quickstart`)

Run the included TypeScript + Python example via the `pk-mcp` CLI:

```sh
# 1. Fetch routed records and bounded complete code bodies
node packages/mcp-server/dist/cli.js context \
  --project examples/quickstart \
  --query "Where is calculateBudget?"

# 2. Inspect AST symbols in a large TSX fixture
node packages/mcp-server/dist/cli.js outline \
  src/WidgetCard.tsx \
  --project packages/mcp-server/bench/fixtures/tsx-app

# 3. Read a bounded line range (<= 250 lines)
node packages/mcp-server/dist/cli.js range \
  src/WidgetCard.tsx 15 30 \
  --project packages/mcp-server/bench/fixtures/tsx-app
```

Connect to any MCP client with `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "project-context": {
      "command": "node",
      "args": ["/path/to/project-knowledge/packages/mcp-server/dist/index.js"]
    }
  }
}
```

See [docs/README.md](docs/README.md) or serve `docs/` locally for the full guide.

---

## Supported Languages & Known Limits (`0.1.1`)

| Languages | Parser | Capabilities & Current Limits |
| --- | --- | --- |
| `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` | TypeScript Compiler API | Top-level and nested functions/handlers, classes, methods, interfaces, types, enums, JSX `return` blocks, AST `CallExpression` names |
| `.py` | `web-tree-sitter` (`python`) | Classes (with `parent` nesting), sync/async functions |
| `.go` | `web-tree-sitter` (`go`) | Functions, method declarations, type specs |
| `.rs` | `web-tree-sitter` (`rust`) | Functions, structs, traits, `impl` methods (with `parent`) |
| `.java` | `web-tree-sitter` (`java`) | Classes, interfaces, records, enums, constructors, and methods with enclosing `parent` |
| `.c`, `.h`, `.cpp` | `web-tree-sitter` (`c`, `cpp`) | Functions, classes/structs (depends on Tree-sitter parse; preprocessor-heavy headers are not expanded) |
| `.sh`, `.bash` | `web-tree-sitter` (`bash`) | Shell function definitions |

Key operational limits:
- **Catalog-scoped reads only:** `get_file_outline` and `read_code_range` only access files listed in `knowledge-project.json` or canonical project records (`PROJECT.md`, `docs/project/`), blocking path traversal, symlinks, and uncatalogued files.
- **Size & range caps:** Records, config, and evidence files over `256 KiB` and catalogued code files over `1 MiB` (or binary / single lines over `16 KiB`) are rejected; `read_code_range` accepts integer 1-indexed bounds spanning at most `250` lines.
- **Regex call scan for Tree-sitter:** Cross-file call hints in non-JS/TS languages scan identifiers before `(`, not resolved types.
- **When to skip:** On tiny (`< 10`-file) repos, direct file reads often use fewer tokens than repeated `get_project_context` code queries; call `get_project_context` once for session handoff/drift warnings, or use `dedup: true` in follow-up calls.
- **No auto-acceptance:** `check_record_drift.py` checks SHA-256 consistency, not semantic correctness; `tools/egm_review.py` appends review notes without changing `status: "proposed"` to `"accepted"`.

---

## Real-client test

- **Setup:** `claude-sonnet-5-5`, 5 read-only code questions on a scratch copy of SigMap, 15 runs per arm (`with pk-mcp` vs `without pk-mcp`), without `AGENTS.md` or `CLAUDE.md` guidance.
- **Result:** The model called `pk-mcp` **0/15** times. All **30** answers scored **2/2**.
- **Tokens & overhead:** No token or accuracy benefit was shown (`552,169` total input / `18,528` output tokens vs `569,778` total input / `20,090` output tokens across 15 runs per arm). Connecting the server appeared to add about 460 input tokens per turn.
- **Limits:** One model, one repo, easy tasks, `gen-context.js` removed, and answers scored by Claude.

---

## Alternatives

- **`ripgrep` + editor/agent `read_file`**: Simpler and zero-setup for small repos or pure keyword search; adds no structured decision records or `code_refs` drift checking.
- **Language Server Protocol (LSP) MCP bridges**: Provide full type-checked definitions and references for a specific toolchain, whereas `pk-mcp` stays zero-daemon using in-process TypeScript + Tree-sitter WASM outlines combined with `project-records/v1`.
- **Standalone markdown ADRs / memory files**: Useful for prose history, but without catalog-bound AST slicing or automated hash drift detection when source files change.

---

## License & Documentation

- Licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled/dependent package notices and [SECURITY.md](SECURITY.md) for vulnerability reporting and security boundaries.
- Repository records: [PROJECT.md](PROJECT.md) · [Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Decisions](docs/project/DECISIONS.md) · [Changelog](CHANGELOG.md)

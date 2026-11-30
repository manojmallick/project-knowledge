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
cd ../..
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

# 4. Find callers of a symbol (name-based across catalogued code)
node packages/mcp-server/dist/cli.js refs WidgetHeader \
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
| `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs` | TypeScript Compiler API | Top-level and nested functions/handlers, classes, constructors, methods (including accessors, `#private`, abstract and arrow-function properties), interfaces, types, enums, namespaces, JSX `return` blocks, AST `CallExpression` names. Not listed: object-literal methods as members, computed names |
| `.py` | `web-tree-sitter` (`python`) | Classes and sync/async functions with the nearest enclosing class or function as `parent`; a decorated definition starts at its decorator |
| `.go` | `web-tree-sitter` (`go`) | Functions, method declarations, type specs |
| `.rs` | `web-tree-sitter` (`rust`) | Functions, structs, enums, traits (with method signatures), `impl` and trait methods (with `parent`). Not listed: modules, macros, constants, type aliases |
| `.java` | `web-tree-sitter` (`java`) | Classes, interfaces, records, enums, annotation types, constructors (including compact record constructors), and methods with enclosing `parent` |
| `.c`, `.h`, `.cpp` | `web-tree-sitter` (`c`, `cpp`) | Function definitions (including pointer and reference returns), structs, enums, typedefs (C), classes and in-class methods with `parent` (C++). Not listed: prototypes without a body, macros, namespaces, out-of-line `Class::method` parents; preprocessor-heavy headers are not expanded |
| `.sh`, `.bash` | `web-tree-sitter` (`bash`), or a line-based extractor | Shell function definitions. Scripts with a heredoc or `case` use the line-based extractor, because the bundled grammar crashes on them; it misses a `{` placed on the line after `name()` |

Key operational limits:
- **Catalog-scoped reads only:** `get_file_outline` and `read_code_range` only access files listed in `knowledge-project.json` or canonical project records (`PROJECT.md`, `docs/project/`), blocking path traversal, symlinks, and uncatalogued files.
- **Size & range caps:** Records, config, and evidence files over `256 KiB` and catalogued code files over `1 MiB` (or binary / single lines over `16 KiB`) are rejected; `read_code_range` accepts integer 1-indexed bounds spanning at most `250` lines.
- **Name-based call scan (no type resolution):** Cross-file callee hints and caller lookups (`pk-mcp refs` and caller-intent `get_project_context` queries) match extracted call identifiers (including identifier-before-`(` scanning in Tree-sitter) rather than resolved types, so a same-named method from another class can match.
- **When to skip:** On tiny (`< 10`-file) repos, direct file reads often use fewer tokens than repeated `get_project_context` code queries; call `get_project_context` once for session handoff/drift warnings, or use `dedup: true` in follow-up calls.
- **Budget:** `get_project_context` keeps records, code and outlines together within `budget` (estimated as characters / 4) for budgets of about 300 tokens and up; below that the truncated entry record and the response envelope set a floor. Whole items are dropped and named in `omitted`, never cut mid-function.
- **Symbol pins need `pk-mcp drift`:** a `code_refs` entry with `symbol` is verified only by the Node checker, using real parsers (TypeScript, Python, Go, Rust, Java, C, C++). The Python checker fails closed on it, or with `--defer-symbol-pins` lists it as deferred (only safe where `pk-mcp drift --strict` also runs; see [CI setup](docs/reference/cli-and-scripts.md)). Bash, files with syntax errors, non-UTF-8 files and ambiguous names also fail closed; use a whole-file pin for those.
- **Drift verdicts:** `pk-mcp drift` and `tools/check_record_drift.py` share one fixture corpus (`tools/drift-conformance.json`) and must agree. The verdict depends on file content only; uncommitted edits to a referenced file appear as `warnings` in the Node report and as `stale` hints in `get_project_context`. Records must end in `.md`.
- **No auto-acceptance:** `check_record_drift.py` checks SHA-256 consistency, not semantic correctness; `tools/egm_review.py` appends review notes without changing `status: "proposed"` to `"accepted"`.

---

## Real-client test

- **Post-fix inline test (`ENABLE_TOOL_SEARCH=false`):** On the same 5 read-only SigMap questions (`27e6c0c6`, `claude-sonnet-5-5`, 15 runs per arm with alternating arm order, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `--strict-mcp-config`, no `AGENTS.md`/`CLAUDE.md` guidance):
  - **Adoption & accuracy:** The model used `pk-mcp` in **15/15** (`100%`) MCP runs (`28` total MCP calls across all 3 tools); all **30** blinded answers scored **2/2**.
  - **Totals (15 runs per arm):** `505,081` vs `633,341` total input tokens (`-20.3%`), `16,902` vs `20,368` output tokens (`-17.0%`), `48` vs `62` tool calls (`-22.6%`), and `$0.4823` vs `$0.6220` (`-22.5%`).
  - **Per-task variance (including worse cases):** Saved tokens on Task 3 daemon lifecycle (`-58.1%`, `4` vs `14` calls), Task 1 scanner (`-24.0%`), and Task 4 evidence pack (`-23.8%`), was nearly flat on Task 5 global cache pruning (`+2.5%`, where caller grep was still needed), and used **more** tokens on Task 2 exact constant lookup `OWNED_WALK_MAX_DEPTH` (`+18.6%`, `9` vs `6` calls) where direct `Grep` suffices.
- **Pre-fix baseline (deferred `ToolSearch` hidden):** In the earlier pre-fix trial (`--tools "Read,Grep,Glob"` without `ENABLE_TOOL_SEARCH=false`), the model called `pk-mcp` **0/15** times, all **30** scored **2/2**, and connecting the idle server showed no benefit (`552,169` vs `569,778` total input tokens, ~`460` input tokens overhead per turn).
- **Limits:** One model, one repo, read-only tasks, `gen-context.js` stripped, and blinded answers scored by Claude (`bench/client-bench.mjs`).

---

## Alternatives

- **`ripgrep` + editor/agent `read_file`**: Simpler and zero-setup for small repos or pure keyword search; adds no structured decision records or `code_refs` drift checking.
- **Language Server Protocol (LSP) MCP bridges**: Provide full type-checked definitions and references for a specific toolchain, whereas `pk-mcp` stays zero-daemon using in-process TypeScript + Tree-sitter WASM outlines combined with `project-records/v1`.
- **Standalone markdown ADRs / memory files**: Useful for prose history, but without catalog-bound AST slicing or automated hash drift detection when source files change.

---

## License & Documentation

- Licensed under the [MIT License](LICENSE). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled/dependent package notices and [SECURITY.md](SECURITY.md) for vulnerability reporting and security boundaries.
- Repository records: [PROJECT.md](PROJECT.md) · [Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Decisions](docs/project/DECISIONS.md) · [Changelog](CHANGELOG.md)

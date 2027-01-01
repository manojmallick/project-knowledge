# Head-to-Head Benchmark Comparator Scripts (Section 9.1)

Portable scripts used to reproduce the November 2026 comparison in `docs/benchmarks/head-to-head-2026-11.md` across Set 1 (`packages/mcp-server/bench/external-repos.json`) and Set 2 (`packages/mcp-server/bench/external-set2.json`):

- `pk-set2.mjs`: drives `packages/mcp-server/dist/index.js` (`get_project_context`) over Set 2.
- `search-read.mjs`: offline regex+AST grep ranking top 3 files and reading a 60-line window (`[-10, +49]`).
- `aider-repomap.py`: drives `aider.repomap.RepoMap` at `map_tokens=1024`, `2048`, and `4000`.
- `serena-mcp.mjs`: drives `serena start-mcp-server` (`--context ide --agent-interface tools`) via `find_symbol`, `find_referencing_symbols` (on caller queries), and `search_for_pattern` fallback, with Go (`gopls`), Rust (`rust-analyzer`), TypeScript, and Python language servers on `PATH`.
- `claude-context.mjs`: drives `@zilliz/claude-context-core` (`AstCodeSplitter(2500, 300)` + `OllamaEmbedding('nomic-embed-text')`) with in-memory dense cosine + sparse RRF hybrid ranking (`topK=10`, `threshold=0.3`, `truncateContent(5000)`) and per-repo vector cache in `CC_VEC_DIR`.
- `repomix-catalog.py`: measures raw whole-catalog token volume for the pinned `sourceRoots` / `extensions` / `excludePatterns` subsets.

Environment variables (defaults match `packages/mcp-server/bench/external.mjs`):
- `BENCH_WORK_DIR` (`/tmp/mcp-ext-bench`)
- `BENCH_COMP_OUT` (`/tmp/bench-competitors`)
- `SERENA_BIN` (`/tmp/bench-competitors/serena-venv/bin/serena`)
- `CC_CORE_ENTRY` (`/tmp/bench-competitors/cc-mcp/node_modules/@zilliz/claude-context-core/dist/index.js`)
- `OLLAMA_HOST` (`http://127.0.0.1:11434`), `OLLAMA_MODEL` (`nomic-embed-text`)

# CLI & Scripts Reference

All scripts run locally with Node 22+ and Python 3.10+ (standard library only) and make no external API calls.

---

## `pk-mcp` (Unified CLI)
Provided by [packages/mcp-server/src/cli.ts](../../packages/mcp-server/src/cli.ts):

```sh
node packages/mcp-server/dist/cli.js serve [--project .]
node packages/mcp-server/dist/cli.js context --query "<text>" [--project .] [--budget 4000]
node packages/mcp-server/dist/cli.js outline <path> [--project .] [--limit 150]
node packages/mcp-server/dist/cli.js range <path> <start> <end> [--project .]
node packages/mcp-server/dist/cli.js drift [--root .] [--strict]
```

## Benchmarks (`packages/mcp-server/bench/`)
- `node packages/mcp-server/bench/run.mjs --strict`: Runs offline MCP fixtures, polyglot AST checks, temp-dir drift sandboxes, and 1,000-file scale latency checks, exiting nonzero on any failure.
- `node packages/mcp-server/bench/external.mjs`: Benchmarks against pinned GitHub repositories (real-world recall and vs-answer-file token counts).
- `node packages/mcp-server/bench/client-bench.mjs --repo <dir> [--execute]`: Safe `--dry-run` setup and `pk-mcp` health check at `$0` model cost by default; opt-in `--execute` runs blinded paired Claude Code arms with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.

---

## `project_records.py`
Validates and initializes `project-records/v1` Markdown records (`PROJECT.md`, `SCOPE.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `DECISIONS.md`, `work/`).

```sh
python3 tools/maintain-project-records/scripts/project_records.py validate --root .
python3 tools/maintain-project-records/scripts/project_records.py init --root . --project-id my-app --name "My App" --date 2026-11-25 --agents
```

---

## `sync_catalog.py`
Scans `sourceRoots` in `knowledge-project.json` (ignoring dot-directories and `node_modules`/`venv`/`dist`/`build` relative to the project root) and updates `codeFiles` in sorted order.

```sh
python3 tools/sync_catalog.py [--root .] [--max-files N]
```

---

## `check_record_drift.py`
Checks frontmatter `code_refs` SHA-256 prefixes (inline JSON or YAML block list, minimum 8 hex chars) in `PROJECT.md`, `ARCHITECTURE.md`, and `docs/project/decisions/*.md`, rejecting path traversal and symlinks.

```sh
python3 tools/check_record_drift.py --root . --strict
python3 tools/check_record_drift.py --root . --refresh docs/project/decisions/D-0002-async-discount-pipeline.md
```

---

## `egm_review.py`
Packages a stateless Goldfish audit prompt using `pk-mcp context`, `SCOPE.md`, and cited files. Never auto-accepts `status: "proposed"`.

```sh
python3 tools/egm_review.py <spec.md> [--round 1] [--prior-findings round1.md] [--exec-cmd "<cmd>"] [--resolve findings.md]
```

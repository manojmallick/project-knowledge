---
schema: "project-records/v1"
kind: "roadmap"
id: "project-knowledge-roadmap"
updated: "2026-12-03"
---
# Roadmap (`0.1.x`)

Baseline: [Scope](SCOPE.md).

| Requirement | Deliverable | Implementation | Replay | Sandbox | Deployment | Acceptance | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R-01 | Unified TypeScript + Tree-sitter MCP server and `pk-mcp` CLI | implemented | passed | sampled | not_deployed | accepted | [Architecture](ARCHITECTURE.md) |
| R-02 | Catalog allowlist, `<=250` line slices, opt-in `dedup`, and drift checks | implemented | passed | sampled | not_deployed | accepted | [Decision D-0001](decisions/D-0001-mcp-and-records-architecture.md) |
| R-03 | Offline quickstart example, TSX fixture, and CI workflow | implemented | passed | sampled | not_deployed | accepted | [Worklog](work/2026-11.md) |

## Verification Coverage & Limits (2026-11-30)
- **Replay (`passed`):** `packages/mcp-server` (`58/58` Node tests; the symbol-pin, parser-failure, `--defer-symbol-pins`, pinned-code `omitted`/stale-marker and module-level caller work came after acceptance and is not yet reviewed or accepted; `211` shared drift conformance cases, TS/Python/Go/Rust caller lookup fixtures, Node/Python `checked` reference-count parity, and `40`-phrasing caller-intent table checks; `16/16` `bench/run.mjs --strict`), Python tools (`27/27`), `project_records.py` suite (`15/15`), `examples/quickstart` unittest (`1/1`), strict drift checks (`check_record_drift.py` + `pk-mcp drift`), `sync_catalog.py --check`, and `bench/score-blind.mjs` dry-run/join pipeline.
- **Sandbox (`sampled`):** `7` pinned GitHub repos (`24/24` probes in `external.mjs`, `20 full / 4 partial / 0 fail` after 3 fixture fixes; Set 2 callers `10/10` vs corrected `Serena` `8/2/0`; held-out Set 3 callers `8/0/2` for `pk-mcp` vs corrected `Serena` `9/1/0`), documented in the [head-to-head report](../benchmarks/head-to-head-2026-11.md) alongside `claude-context-core` (in-memory + Ollama `nomic-embed-text`), `Aider RepoMap`, `Search+Read`, and `Whole-Catalog Size Calculation` (`0/10` zero-overlap paraphrases), plus a 162-run (`164`-grade) `claude-sonnet-5-5` V1/V2 paired study across a 624-file private full-stack monorepo, `honojs/hono`, and `BurntSushi/ripgrep` (Track B records + drift: `-59.4%` to `-66.5%` input tokens, `2.00` vs `1.00` drift catch; bare-code single small files and `ToolSearch` remain mixed/net-positive). Repository remains `PRIVATE` with Docs off (`404`); npm package publishing remains `not_deployed`.
- **Real-client check (`failed`):** `T7`/`T8` were run on `0b062e8` (6 per arm) and **failed** the pass rule: `T8` scored `1.33` with the server against `2.00` without; `T7` with the server stayed `6/6` full. The rerun on the follow-up fix `614de4c` returned `HARMED` under the rule in `W-20261130-005` (`W-20261130-006`). The owner accepted it: `614de4c` is not merged (`W-20261130-008`).
- **Open product issue (not scheduled):** in one with-server run the session began before the MCP server had connected, so the agent never saw the tools. Cause unknown.

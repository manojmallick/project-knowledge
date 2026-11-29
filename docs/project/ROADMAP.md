---
schema: "project-records/v1"
kind: "roadmap"
id: "project-knowledge-roadmap"
updated: "2026-11-29"
---
# Roadmap (`0.1.x`)

Baseline: [Scope](SCOPE.md).

| Requirement | Deliverable | Implementation | Replay | Sandbox | Deployment | Acceptance | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R-01 | Unified TypeScript + Tree-sitter MCP server and `pk-mcp` CLI | implemented | passed | sampled | not_deployed | accepted | [Architecture](ARCHITECTURE.md) |
| R-02 | Catalog allowlist, `<=250` line slices, opt-in `dedup`, and drift checks | implemented | passed | sampled | not_deployed | accepted | [Decision D-0001](decisions/D-0001-mcp-and-records-architecture.md) |
| R-03 | Offline quickstart example, TSX fixture, and CI workflow | implemented | passed | sampled | not_deployed | accepted | [Worklog](work/2026-11.md) |

## Verification Coverage & Limits (2026-11-29)
- **Replay (`passed`):** `packages/mcp-server` (`29/29` unit & CLI/harness tests including `76` shared drift conformance cases, `16/16` `bench/run.mjs --strict`), Python tools (`13/13`), `project_records.py` suite (`15/15`), `examples/quickstart` unittest (`1/1`), strict drift checks (`check_record_drift.py` + `pk-mcp drift`), `sync_catalog.py --check`, and `bench/score-blind.mjs` dry-run/join pipeline.
- **Sandbox (`sampled`):** `7` pinned GitHub repos (`24/24` probes in `external.mjs`), a 30-run `claude-sonnet-5-5` SigMap paired test (`-20.3%` input tokens), plus a 162-run (`164`-grade) `claude-sonnet-5-5` V1/V2 paired study across a 624-file private full-stack monorepo, `honojs/hono`, and `BurntSushi/ripgrep` (Track B records + drift: `-59.4%` to `-66.5%` input tokens, `-63.3%` to `-82.3%` tool calls, `2.00` vs `1.00` drift catch; bare-code single small-file and deferred `ToolSearch` runs remain mixed/net-positive cost). Repository remains `PRIVATE` with Docs off (`404`); npm package publishing remains `not_deployed`.

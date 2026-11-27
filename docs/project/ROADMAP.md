---
schema: "project-records/v1"
kind: "roadmap"
id: "project-knowledge-roadmap"
updated: "2026-11-27"
---
# Roadmap (`0.1.x`)

Baseline: [Scope](SCOPE.md).

| Requirement | Deliverable | Implementation | Replay | Sandbox | Deployment | Acceptance | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R-01 | Unified TypeScript + Tree-sitter MCP server and `pk-mcp` CLI | implemented | passed | sampled | not_deployed | pending | [Architecture](ARCHITECTURE.md) |
| R-02 | Catalog allowlist, `<=250` line slices, opt-in `dedup`, and drift checks | implemented | passed | sampled | not_deployed | pending | [Decision D-0001](decisions/D-0001-mcp-and-records-architecture.md) |
| R-03 | Offline quickstart example, TSX fixture, and CI workflow | implemented | passed | sampled | not_deployed | pending | [Worklog](work/2026-11.md) |

## Verification Coverage & Limits (2026-11-27)
- **Replay (`passed`):** `packages/mcp-server` (`20/20` unit & CLI tests, `16/16` `bench/run.mjs --strict`), Python tools (`7/7`), `project_records.py` suite (`15/15`), `examples/quickstart` unittest (`1/1`), strict drift checks (`check_record_drift.py` + `pk-mcp drift`), and `npm pack` packaging (`5` dist files).
- **Sandbox (`sampled`):** Isolated temp-directory MCP/drift/scale runs plus `7` pinned GitHub repos (`24/24` probes in `external.mjs`). Earlier blinded `claude-sonnet-5-5` client runs (`0/15` calls pre-fix due to deferred `ToolSearch`) predate Item 1–3 fixes; `packages/mcp-server/bench/client-bench.mjs` passes `--dry-run` and awaits opt-in `--execute` approval before re-opening public release (`Acceptance: pending`).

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
| R-01 | Unified TypeScript + Tree-sitter MCP server and `pk-mcp` CLI | implemented | passed | sampled | not_deployed | accepted | [Architecture](ARCHITECTURE.md) |
| R-02 | Catalog allowlist, `<=250` line slices, opt-in `dedup`, and drift checks | implemented | passed | sampled | not_deployed | accepted | [Decision D-0001](decisions/D-0001-mcp-and-records-architecture.md) |
| R-03 | Offline quickstart example, TSX fixture, and CI workflow | implemented | passed | sampled | not_deployed | accepted | [Worklog](work/2026-11.md) |

## Verification Coverage & Limits (2026-11-27)
- **Replay (`passed`):** `packages/mcp-server` (`20/20` unit & CLI tests, `16/16` `bench/run.mjs --strict`), Python tools (`7/7`), `project_records.py` suite (`15/15`), `examples/quickstart` unittest (`1/1`), strict drift checks (`check_record_drift.py` + `pk-mcp drift`), and `npm pack` packaging (`5` dist files).
- **Sandbox (`sampled`):** Isolated temp-directory MCP/drift/scale runs, `7` pinned GitHub repos (`24/24` probes in `external.mjs`), and a 30-run blinded `claude-sonnet-5-5` SigMap paired test via `bench/client-bench.mjs --execute` (`ENABLE_TOOL_SEARCH=false`, `15/15` `pk-mcp` adoption, `30/30` blind-scored `2/2`, `-20.3%` input tokens, `-22.6%` tool calls; Task 2 exact-constant grep `+18.6%` more). Maintainer reviewed and accepted (`Acceptance: accepted`) on `2026-11-27`; npm package registry publishing remains `not_deployed` (`0.1.x` out of scope).

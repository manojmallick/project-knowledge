---
schema: "project-records/v1"
kind: "decision"
id: "D-0001"
updated: "2026-11-28"
status: "observed"
decision_maker: "Manoj Mallick"
basis: "observed_implementation"
decided: "2026-11-25"
recorded: "2026-11-25"
evidence: ["docs/project/SCOPE.md"]
code_refs: [{"path": "packages/mcp-server/src/cli.ts", "verified_hash": "2e5c8559ad80"}, {"path": "tools/check_record_drift.py", "verified_hash": "57c1195909d1"}]
supersedes: []
---
# D-0001 — MCP Server and Bounded Record Architecture

Implement repository context retrieval as a local TypeScript MCP server (`packages/mcp-server`) paired with standalone Python validation and drift scripts (`tools/`). Enforce catalog-only file reads, `256 KiB` record/evidence bounds (`1 MiB` and `<= 16 KiB` single-line non-binary bounds for catalogued code), integer `<= 250`-line range reads, opt-in session deduplication (`dedup`), CRLF/YAML-tolerant `code_refs` checking, and zero auto-acceptance in review helpers.

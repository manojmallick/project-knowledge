---
schema: "project-records/v1"
kind: "scope"
id: "project-knowledge-scope"
updated: "2026-11-25"
---
# Scope

Target boundary for Project Knowledge `v0.1.0`.

## In Scope
- `packages/mcp-server/`: Local stdio MCP server and `pk-mcp` CLI (`serve`, `context`, `outline`, `range`, `drift`).
- `tools/`: Portable `project-records/v1` validator, catalog sync, SHA-256 `code_refs` drift checker, and hardened spec review prompt packager.
- `examples/quickstart/` and `packages/mcp-server/bench/fixtures/tsx-app/`: Self-contained offline examples and tests.
- `docs/`: Documentation pages and static viewer for local or Pages hosting.

## Out of Scope (`0.1.0`)
- Hosted SaaS MCP endpoints or remote APIs.
- Automatic acceptance of proposed decisions by LLM output.
- Persistent on-disk symbol databases across processes or multi-repo federation.
- Production package registry publishing prior to repository sign-off.

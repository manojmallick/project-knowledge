---
schema: "project-records/v1"
kind: "project"
id: "quickstart-example"
updated: "2026-11-23"
baseline: "quickstart-user-guide-20261123"
scope: "docs/project/SCOPE.md"
architecture: "docs/project/ARCHITECTURE.md"
roadmap: "docs/project/ROADMAP.md"
decisions: "docs/project/DECISIONS.md"
worklog: "docs/project/work/2026-11.md"
---
# Quickstart Example Project

A clean reference project demonstrating portable project records and bounded context prefetch using the knowledge engine.

## Current State

Records initialized, sample services configured in TypeScript (`src/service.ts`, `src/utils.ts`) and Python (`src/calc.py`), and context catalog configured in `knowledge-project.json`.

## Blockers

None currently blocking local record validation or context generation. External deployment is not applicable.

## Next actions

1. Validate project records using local portable validator.
2. Run context queries using the local `pk-mcp` MCP server or CLI.
3. Verify output in a fresh query session.

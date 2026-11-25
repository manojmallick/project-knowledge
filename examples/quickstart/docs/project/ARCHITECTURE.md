---
schema: "project-records/v1"
kind: "architecture"
id: "quickstart-example-architecture"
updated: "2026-11-25"
---
# Quickstart Example architecture

## Structure & Responsibilities
- `src/`: Application source code in TypeScript (`src/service.ts`, `src/utils.ts`) and Python (`src/calc.py`, `src/batch.py`).
- `docs/project/`: Canonical project records including scope, architecture, roadmap, decisions, and monthly worklogs.
- `.mcp.json`: Registers `project-context` against the TypeScript + Tree-sitter MCP server (`packages/mcp-server`).
- `knowledge-project.json`: Engine catalog defining project identity, source roots, code files, and custom records.

## Data Boundaries
- Read-only context queries through the local `project-context` MCP server or `pk-mcp` CLI.
- Project records and validation stay internal to this project repository.

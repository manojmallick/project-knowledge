# Quickstart Example Project

This is a small reference project showing how to combine **Project Knowledge MCP (`pk-mcp`)** with **Portable Project Records** (`project-records/v1`).

## What is in this project?
- **Canonical Records:** `PROJECT.md`, `docs/project/` (`SCOPE.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `DECISIONS.md`, `decisions/`, `work/`).
- **Application Code:**
  - TypeScript: `src/service.ts` (`calculateBudget`), `src/utils.ts` (`formatCurrency`).
  - Python: `src/calc.py` (`calculate_discount`, `process_order`), `src/batch.py` (`process_batch_discounts`).
- **Context Catalog & MCP Config:** `knowledge-project.json` and `.mcp.json` (wired to `packages/mcp-server/dist/index.js`).

## Try It

Ensure `packages/mcp-server` is built first (`cd packages/mcp-server && npm install && npm run build`).

### 1. Sync Code Catalog
```bash
python3 ../../tools/sync_catalog.py --root .
```

### 2. Query Records & Code via MCP CLI (`pk-mcp`)
```bash
node ../../packages/mcp-server/dist/cli.js context --project . --query "What is the project scope and what is excluded?"
node ../../packages/mcp-server/dist/cli.js context --project . --query "Where is calculateBudget?"
node ../../packages/mcp-server/dist/cli.js outline src/calc.py --project .
```

### 3. Validate Records & Drift
```bash
python3 ../../tools/maintain-project-records/scripts/project_records.py validate --root .
python3 ../../tools/check_record_drift.py --root . --strict
```

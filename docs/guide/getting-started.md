# Getting Started

Try the included [examples/quickstart](../../examples/quickstart/README.md) repository (TypeScript + Python) or the in-repo TSX fixture (`packages/mcp-server/bench/fixtures/tsx-app`).

---

## 1. Sync the Code Catalog

From `examples/quickstart/`:

```sh
cd examples/quickstart
python3 ../../tools/sync_catalog.py --root .
```

This scans `sourceRoots` inside `knowledge-project.json` (ignoring dot-directories and `node_modules` relative to the project root) and writes sorted `codeFiles`.

---

## 2. Validate Records & Drift

```sh
python3 ../../tools/maintain-project-records/scripts/project_records.py validate --root .
python3 ../../tools/check_record_drift.py --root . --strict
```

Both commands check structure, safe project-relative paths, and pinned `code_refs` SHA-256 prefixes (minimum 8 hex characters).

---

## 3. Three-Step MCP / `pk-mcp` Workflow

Using `examples/quickstart` or `packages/mcp-server/bench/fixtures/tsx-app`:

1. **Discover (`get_project_context`):**
   ```sh
   node packages/mcp-server/dist/cli.js context --project examples/quickstart --query "Where is calculateBudget?"
   ```
   Returns routed `PROJECT.md`, stale warnings (if any), and complete body for `calculateBudget` in `src/service.ts` (`completeSymbol: true`).
2. **Inspect Outline (`get_file_outline`):**
   ```sh
   node packages/mcp-server/dist/cli.js outline src/WidgetCard.tsx --project packages/mcp-server/bench/fixtures/tsx-app
   ```
   Lists `WidgetCardProps`, `getStatusBadge`, `WidgetCard`, nested `handleIncrement`, `handleReset`, and `WidgetCard.render` with 1-indexed line ranges.
3. **Read Targeted Slice (`read_code_range`):**
   ```sh
   node packages/mcp-server/dist/cli.js range src/WidgetCard.tsx 15 30 --project packages/mcp-server/bench/fixtures/tsx-app
   ```
   Returns lines `15..30` (capped at `250` lines per read, `1 MiB` / `16 KiB` per line for code files and `256 KiB` for records, restricted to catalogued files).

---

Next: [Drafting, Review & Drift](workflow.md) →

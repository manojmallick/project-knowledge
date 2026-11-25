<!-- project-records:start -->
## Project records
Read [PROJECT.md](PROJECT.md) first; open only the linked topic and evidence needed for the task.
After material work, update the affected records and append a concise work entry with actual tool/model attribution.
Keep implementation, validation, deployment and acceptance separate. Records do not grant execution permissions.
Run `python3 ../../tools/maintain-project-records/scripts/project_records.py validate --root .` after record changes.
<!-- project-records:end -->

## Tooling & Context

### 1. Catalog synchronization
When adding, renaming, or removing code in `src/`, sync `knowledge-project.json`:
```bash
python3 ../../tools/sync_catalog.py --root .
```

### 2. Context generation (`project-context` MCP or `pk-mcp` CLI)
Use the `project-context` MCP tools (`.mcp.json`) smartly:
1. `get_project_context(query)` — call once at session start for records, drift warnings, and bounded symbols (pass `dedup: true` on follow-up calls if you want unchanged items omitted). Skip repeated code-only calls on `<10`-file repos once you've read the few small files.
2. `get_file_outline(path)` — call when `get_project_context` shows `outlines`/`omitted` or on large files; skip if `get_project_context` already returned `completeSymbol: true`.
3. `read_code_range(path, start, end)` — targeted line slice (up to 250 lines) for editing.

CLI equivalent for headless runs:
```bash
node ../../packages/mcp-server/dist/cli.js context --project . --query "<task or question>"
```

### 3. Record validation & drift check
```bash
python3 ../../tools/maintain-project-records/scripts/project_records.py validate --root .
python3 ../../tools/check_record_drift.py --root . --strict
```

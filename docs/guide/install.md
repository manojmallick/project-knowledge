# Install

Requires **Node.js 22+** and **Python 3.10+** (standard library only for the Python tools).

---

## 1. Build `packages/mcp-server` (`pk-mcp`)

```sh
git clone https://github.com/manojmallick/project-knowledge.git
cd project-knowledge/packages/mcp-server
npm install
npm run build
```

Verify the build, TypeScript check, and tests:

```sh
npm run typecheck
npm test
npm run bench
```

---

## 2. Connect Your Target Project via `.mcp.json`

Add `.mcp.json` to your target repository (supported by MCP clients such as Claude Code, Codex, Cursor, and Antigravity):

```json
{
  "mcpServers": {
    "project-context": {
      "command": "node",
      "args": ["/path/to/project-knowledge/packages/mcp-server/dist/index.js"]
    }
  }
}
```

If you install the package locally with `npm link` from `packages/mcp-server`, you can invoke `"command": "pk-mcp", "args": ["serve"]`.

> **Claude Code deferred-tool note:** Newer Claude Code versions defer MCP tools behind `ToolSearch` by default. Keep `ToolSearch` allowed if you restrict `--tools`, or launch with `ENABLE_TOOL_SEARCH=false` when you want `get_project_context`, `get_file_outline`, and `read_code_range` exposed directly at startup.

---

## 3. Initialize Records & Code Catalog

From your target project root:

```sh
python3 /path/to/project-knowledge/tools/maintain-project-records/scripts/project_records.py init \
  --root . \
  --project-id my-project \
  --name "My Project" \
  --date 2026-11-25 \
  --agents
```

Then create `knowledge-project.json` with your `sourceRoots` (e.g. `["src"]`) and run:

```sh
python3 /path/to/project-knowledge/tools/sync_catalog.py --root .
python3 /path/to/project-knowledge/tools/maintain-project-records/scripts/project_records.py validate --root .
```

Only files listed in `knowledge-project.json` (and canonical project records) are readable through `get_file_outline` and `read_code_range`.

---

Next: [Getting Started](getting-started.md) →

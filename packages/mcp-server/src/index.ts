#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { getFileAst, sha256 } from "./ast.js";
import { buildProjectContext, resolveCatalogFile, type SessionSeen } from "./records.js";

function parseProjectArg(): string {
  const idx = process.argv.indexOf("--project");
  if (idx !== -1 && process.argv[idx + 1]) {
    return resolve(process.argv[idx + 1]);
  }
  return resolve(process.env.PROJECT_ROOT ?? process.cwd());
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  openWorldHint: false,
};

export async function startMcpServer(projectRoot: string): Promise<void> {
  const sessionSeen: SessionSeen = { docs: new Map(), code: new Map() };

  const server = new Server(
    { name: "project-knowledge-mcp", version: "0.1.1" },
    {
      capabilities: { tools: {} },
      instructions:
        "Search codebase via get_project_context for cross-file flows, symbols, or PROJECT.md/docs drift alerts (dedup=true on repeats). On large files, call get_file_outline then read_code_range; for 1 constant use Grep/Read.",
    },
  );

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "get_project_context",
      description:
        "Search codebase symbols, functions, callees, and PROJECT.md/docs records with drift checks.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          budget: { type: "number", description: "Max tokens (4000)." },
          dedup: { type: "boolean", description: "Omit repeats." },
        },
        required: ["query"],
      },
    },
    {
      name: "get_file_outline",
      description:
        "AST symbol outline (functions, classes, constants, line ranges) for a file.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          limit: { type: "number", description: "Default 150." },
          offset: { type: "number", description: "Default 0." },
          includeCalls: { type: "boolean", description: "Include calls." },
        },
        required: ["path"],
      },
    },
    {
      name: "read_code_range",
      description:
        "Read 1-based code line range (max 250) from a catalogued file.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string" },
          start: { type: "number" },
          end: { type: "number" },
        },
        required: ["path", "start", "end"],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name, arguments: args = {} } = request.params;

  try {
    if (name === "get_project_context") {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("'query' must be a non-empty string");
      const budget = typeof args.budget === "number" && Number.isFinite(args.budget) && args.budget > 0 ? args.budget : 4000;
      const dedup = args.dedup === true;
      const result = await buildProjectContext(projectRoot, query, budget, sessionSeen, dedup);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }

    if (name === "get_file_outline") {
      const relPath = String(args.path ?? "").trim();
      const abs = resolveCatalogFile(projectRoot, relPath);
      const ast = await getFileAst(abs, relPath);
      const limit = typeof args.limit === "number" && args.limit > 0 ? Math.min(500, Math.floor(args.limit)) : 150;
      const offset = typeof args.offset === "number" && args.offset >= 0 ? Math.floor(args.offset) : 0;
      const includeCalls = args.includeCalls === true;
      const sliced = ast.symbols.slice(offset, offset + limit).map(s => ({
        symbol: s.symbol,
        kind: s.kind,
        start: s.start,
        end: s.end,
        ...(s.parent ? { parent: s.parent } : {}),
        ...(includeCalls && s.calls.length ? { calls: s.calls } : {}),
      }));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              path: relPath,
              totalLines: ast.totalLines,
              sha256: ast.sha256,
              totalSymbols: ast.symbols.length,
              truncated: offset + sliced.length < ast.symbols.length,
              symbols: sliced,
            }),
          },
        ],
      };
    }

    if (name === "read_code_range") {
      const relPath = String(args.path ?? "").trim();
      const abs = resolveCatalogFile(projectRoot, relPath);
      const text = readFileSync(abs, "utf8");
      const lines = text.split(/\r?\n/);
      if (
        typeof args.start !== "number" ||
        typeof args.end !== "number" ||
        !Number.isInteger(args.start) ||
        !Number.isInteger(args.end)
      ) {
        throw new Error("'start' and 'end' must be integers");
      }
      const start = args.start;
      const requestedEnd = args.end;
      if (start < 1 || requestedEnd < start || start > lines.length || requestedEnd - start + 1 > 250) {
        throw new Error(`Range must satisfy 1 <= start <= ${lines.length}, start <= end, and requested span <= 250 lines`);
      }
      const end = Math.min(lines.length, requestedEnd);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              path: relPath,
              start,
              end,
              totalLines: lines.length,
              sha256: sha256(text),
              text: lines.slice(start - 1, end).join("\n"),
            }),
          },
        ],
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (error) {
    return {
      content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
      isError: true,
    };
  }
});

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await startMcpServer(parseProjectArg());
}

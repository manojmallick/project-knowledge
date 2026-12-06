#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { SessionSeen } from "./records.js";

// The engine (TypeScript compiler, tree-sitter grammars, records index) takes 0.5–2 s to load. It is imported
// lazily so `initialize` and `tools/list` answer at once: a client that sees the server still `pending` when
// the session starts hides its tools for that whole session.
type Engine = { ast: typeof import("./ast.js"); records: typeof import("./records.js") };
let enginePromise: Promise<Engine> | undefined;
export function loadEngine(): Promise<Engine> {
  enginePromise ??= Promise.all([import("./ast.js"), import("./records.js")])
    .then(([ast, records]) => ({ ast, records }))
    .catch(error => {
      enginePromise = undefined;
      throw error;
    });
  return enginePromise;
}

function warmEngine(): void {
  void loadEngine().catch(() => undefined);
}

function parseProjectArg(): string {
  const idx = process.argv.indexOf("--project");
  if (idx !== -1 && process.argv[idx + 1]) {
    return resolve(process.argv[idx + 1]);
  }
  return resolve(process.env.PROJECT_ROOT ?? process.cwd());
}

type ToolArgs = Record<string, unknown>;

/** Reject wrong argument types instead of coercing or ignoring them. */
export function requireString(args: ToolArgs, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`'${key}' must be a non-empty string`);
  return v.trim();
}

export function optionalBoolean(args: ToolArgs, key: string): boolean {
  const v = args[key];
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw new Error(`'${key}' must be a boolean`);
  return v;
}

export function optionalNumber(args: ToolArgs, key: string, fallback: number, opts: { min: number; max?: number; integer?: boolean }): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "number" || !Number.isFinite(v) || v < opts.min || (opts.integer && !Number.isInteger(v))) {
    throw new Error(`'${key}' must be ${opts.integer ? "an integer" : "a number"} >= ${opts.min}`);
  }
  return opts.max !== undefined ? Math.min(opts.max, v) : v;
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
        "Use get_project_context first for cross-file how/why questions; on large files get_file_outline, then read_code_range.",
    },
  );

// Warm the engine only after the tool list has gone out, so its synchronous load never delays the handshake.
// The timer covers clients that skip tools/list.
const warmTimer = setTimeout(warmEngine, 1500);
warmTimer.unref();
server.setRequestHandler(ListToolsRequestSchema, async () => {
  setTimeout(warmEngine, 0);
  return { tools: [
    {
      name: "get_project_context",
      description:
        "One call returns full bodies of the functions most relevant to a question, with callers/callees across files, plus PROJECT.md records. Use first for how/why questions spanning files, instead of Grep+Read chains.",
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          budget: { type: "number", description: "Max tokens (4000)." },
          dedup: { type: "boolean", description: "Omit repeats still in context." },
        },
        required: ["query"],
      },
    },
    {
      name: "get_file_outline",
      description:
        "Symbol outline with line ranges for one file. Use it before reading a large file, then read_code_range.",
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
        "Read 1-based lines (max 250) of a catalogued file.",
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
  ] };
});

server.setRequestHandler(CallToolRequestSchema, async request => {
  const { name } = request.params;
  const args: ToolArgs = (request.params.arguments ?? {}) as ToolArgs;

  try {
    const { ast: astEngine, records } = await loadEngine();
    if (name === "get_project_context") {
      const query = requireString(args, "query");
      const budget = optionalNumber(args, "budget", 4000, { min: 1 });
      const dedup = optionalBoolean(args, "dedup");
      const result = await records.buildProjectContext(projectRoot, query, budget, sessionSeen, dedup);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    }

    if (name === "get_file_outline") {
      const relPath = requireString(args, "path");
      const limit = optionalNumber(args, "limit", 150, { min: 1, max: 500, integer: true });
      const offset = optionalNumber(args, "offset", 0, { min: 0, integer: true });
      const includeCalls = optionalBoolean(args, "includeCalls");
      const abs = records.resolveCatalogFile(projectRoot, relPath);
      const ast = await astEngine.getFileAst(abs, relPath);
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
      const relPath = requireString(args, "path");
      if (
        typeof args.start !== "number" ||
        typeof args.end !== "number" ||
        !Number.isInteger(args.start) ||
        !Number.isInteger(args.end)
      ) {
        throw new Error("'start' and 'end' must be integers");
      }
      const abs = records.resolveCatalogFile(projectRoot, relPath);
      const text = readFileSync(abs, "utf8");
      const lines = text.split(/\r?\n/);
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
              sha256: astEngine.sha256(text),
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

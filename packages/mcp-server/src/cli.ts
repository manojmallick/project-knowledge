#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getFileAst, sha256 } from "./ast.js";
import { startMcpServer } from "./index.js";
import { buildProjectContext, checkRepoDrift, resolveCatalogFile } from "./records.js";

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
}

const [cmd, ...rest] = process.argv.slice(2);
const projectRoot = resolve(flagValue(rest, "--project") ?? flagValue(rest, "--root") ?? process.cwd());

if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log(`pk-mcp — Unified daily CLI for Project Knowledge MCP

Usage:
  pk-mcp serve [--project <dir>]
  pk-mcp context --query "<text>" [--project <dir>] [--budget 4000]
  pk-mcp outline <path> [--project <dir>] [--limit 150]
  pk-mcp range <path> <start> <end> [--project <dir>]
  pk-mcp drift [--root <dir>] [--strict]`);
  process.exit(0);
}

if (cmd === "serve") {
  await startMcpServer(projectRoot);
} else if (cmd === "context") {
  const query = flagValue(rest, "--query") ?? rest.find(a => !a.startsWith("-")) ?? "";
  if (!query) throw new Error("Missing --query <text>");
  const budget = Number(flagValue(rest, "--budget") ?? 4000);
  console.log(JSON.stringify(await buildProjectContext(projectRoot, query, budget), null, 2));
} else if (cmd === "outline") {
  const rel = rest.find(a => !a.startsWith("-"));
  if (!rel) throw new Error("Missing <path>");
  const limit = Number(flagValue(rest, "--limit") ?? 150);
  const abs = resolveCatalogFile(projectRoot, rel);
  const ast = await getFileAst(abs, rel);
  console.log(JSON.stringify({
    path: rel,
    totalLines: ast.totalLines,
    sha256: ast.sha256,
    totalSymbols: ast.symbols.length,
    truncated: ast.symbols.length > limit,
    symbols: ast.symbols.slice(0, limit).map(({ calls: _c, ...s }) => s),
  }, null, 2));
} else if (cmd === "range") {
  const positional = rest.filter(a => !a.startsWith("-"));
  const [rel, startStr, endStr] = positional;
  if (!rel || !startStr || !endStr) throw new Error("Usage: pk-mcp range <path> <start> <end>");
  const abs = resolveCatalogFile(projectRoot, rel);
  const text = readFileSync(abs, "utf8");
  const lines = text.split(/\r?\n/);
  const start = Number(startStr);
  const requestedEnd = Number(endStr);
  if (!Number.isInteger(start) || !Number.isInteger(requestedEnd) || start < 1 || requestedEnd < start || start > lines.length || requestedEnd - start + 1 > 250) {
    throw new Error(`Range must satisfy integers 1 <= start <= ${lines.length}, start <= end, and requested span <= 250 lines`);
  }
  const end = Math.min(lines.length, requestedEnd);
  console.log(JSON.stringify({
    path: rel,
    start,
    end,
    totalLines: lines.length,
    sha256: sha256(text),
    text: lines.slice(start - 1, end).join("\n"),
  }, null, 2));
} else if (cmd === "drift") {
  const report = checkRepoDrift(projectRoot);
  console.log(JSON.stringify(report, null, 2));
  if (rest.includes("--strict") && !report.valid) process.exitCode = 1;
} else {
  throw new Error(`Unknown command: ${cmd}`);
}

import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(BENCH_DIR, "..");
const ROOT_DIR = resolve(PKG_DIR, "../..");
const SERVER_DIST = resolve(PKG_DIR, "dist/index.js");
const WORK_DIR = "/tmp/mcp-ext-bench";
const REPORT_DIR = resolve(ROOT_DIR, "reports/external-bench");

class McpClient {
  constructor(projectDir) {
    this.child = spawn("node", [SERVER_DIST, "--project", projectDir], { stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
    this.stderr = "";
    this.child.stderr.on("data", c => { this.stderr += c.toString(); });
    this.child.stdout.on("data", chunk => {
      this.buffer += chunk.toString();
      const lines = this.buffer.split("\n");
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { res, t0 } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          res({ msg, ms: performance.now() - t0 });
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const t0 = performance.now();
    return new Promise((res, rej) => {
      this.pending.set(id, { res, t0 });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`Timeout waiting for ${method}: ${this.stderr}`));
        }
      }, 30000);
    });
  }

  async init() {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "ext-bench", version: "1.0" } });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }

  async callTool(name, args) {
    const { msg, ms } = await this.request("tools/call", { name, arguments: args });
    const text = msg.result?.content?.[0]?.text ?? "";
    const isError = Boolean(msg.result?.isError || msg.error);
    return { ms, text, isError, parsed: !isError && text.startsWith("{") ? JSON.parse(text) : null };
  }

  close() {
    this.child.stdin.end();
    this.child.kill();
  }
}

function collectFiles(repoDir, sourceRoots, extensions, excludePatterns) {
  const results = [];
  const exts = new Set(extensions);
  const walk = dir => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "target" || ent.name === "vendor") continue;
      const full = join(dir, ent.name);
      if (lstatSync(full).isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && exts.has(extname(ent.name).toLowerCase())) {
        const rel = relative(repoDir, full).replace(/\\/g, "/");
        if (excludePatterns.some(p => rel.includes(p))) continue;
        results.push(rel);
      }
    }
  };
  for (const r of sourceRoots) {
    const startDir = resolve(repoDir, r);
    if (existsSync(startDir)) walk(startDir);
  }
  return results.sort();
}

function prepareRepo(cfg) {
  mkdirSync(WORK_DIR, { recursive: true });
  const repoDir = join(WORK_DIR, cfg.id);
  if (!existsSync(join(repoDir, ".git"))) {
    console.log(`Cloning ${cfg.name} (--depth 1) into ${repoDir}...`);
    execFileSync("git", ["clone", "--depth", "1", cfg.url, repoDir], { stdio: "inherit" });
  }
  const codeFiles = collectFiles(repoDir, cfg.sourceRoots, cfg.extensions, cfg.excludePatterns);
  let totalBytes = 0;
  let largest = { path: "", bytes: 0 };
  for (const rel of codeFiles) {
    const size = statSync(join(repoDir, rel)).size;
    totalBytes += size;
    if (size > largest.bytes) largest = { path: rel, bytes: size };
  }

  // Write isolated overlay PROJECT.md + knowledge-project.json (not committed upstream)
  writeFileSync(
    join(repoDir, "PROJECT.md"),
    `---\nschema: "project-records/v1"\nkind: "project"\nid: "${cfg.id}"\nupdated: "2026-11-25"\n---\n# ${cfg.name}\n\nExternal benchmark overlay for ${cfg.name} (${cfg.language}).\n`,
  );
  writeFileSync(
    join(repoDir, "knowledge-project.json"),
    JSON.stringify({ schema: "knowledge-project/v1", projectId: cfg.id, sourceRoots: cfg.sourceRoots, codeFiles }, null, 2),
  );
  return { repoDir, codeFiles, totalTok: Math.ceil(totalBytes / 4), largest };
}

async function benchRepo(cfg) {
  const { repoDir, codeFiles, totalTok, largest } = prepareRepo(cfg);
  const client = new McpClient(repoDir);
  await client.init();

  const cases = [];
  for (const c of cfg.cases) {
    const r1 = await client.callTool(c.tool, c.args);
    const r2 = await client.callTool(c.tool, c.args); // warm
    const outTok = Math.ceil(Buffer.byteLength(r1.text, "utf8") / 4);
    const savedPct = totalTok > 0 ? Number((((totalTok - outTok) / totalTok) * 100).toFixed(2)) : 0;

    const gotSyms = new Set([
      ...(r1.parsed?.code ?? []).map(x => x.symbol),
      ...(r1.parsed?.outlines ?? []).map(x => x.symbol),
    ]);
    const gotPaths = [
      ...(r1.parsed?.code ?? []).map(x => x.path),
      ...(r1.parsed?.outlines ?? []).map(x => x.path),
    ];

    let passed = !r1.isError && Boolean(r1.parsed);
    let reason = "";
    if (passed && c.expectAnySymbol) {
      if (!c.expectAnySymbol.some(s => gotSyms.has(s))) {
        passed = false;
        reason = `expected one of [${c.expectAnySymbol.join(", ")}], got symbols [${[...gotSyms].join(", ") || "none"}]`;
      }
    }
    if (passed && c.expectAnyPathSubstring) {
      if (!c.expectAnyPathSubstring.some(sub => gotPaths.some(p => p.includes(sub)))) {
        passed = false;
        reason = `expected path matching [${c.expectAnyPathSubstring.join(", ")}], got [${gotPaths.join(", ") || "none"}]`;
      }
    }
    cases.push({
      id: c.id,
      passed,
      coldMs: Number(r1.ms.toFixed(1)),
      warmMs: Number(r2.ms.toFixed(1)),
      outTok,
      savedPct,
      codeCount: (r1.parsed?.code ?? []).length,
      outlineCount: (r1.parsed?.outlines ?? []).length,
      gotSymbols: [...gotSyms],
      gotPaths,
      reason,
    });
  }

  // Largest-file outline + range test
  const largeTok = Math.ceil(largest.bytes / 4);
  const rOut = await client.callTool("get_file_outline", { path: largest.path });
  const outLineTok = Math.ceil(Buffer.byteLength(rOut.text, "utf8") / 4);
  const outlineSyms = rOut.parsed?.symbols ?? [];
  let rSlice = null;
  if (outlineSyms.length > 0) {
    const target = outlineSyms[Math.min(1, outlineSyms.length - 1)];
    const end = Math.min(target.end, target.start + 40);
    rSlice = await client.callTool("read_code_range", { path: largest.path, start: target.start, end });
  }
  const sliceTok = rSlice ? Math.ceil(Buffer.byteLength(rSlice.text, "utf8") / 4) : 0;

  client.close();

  const report = {
    schema: "external-bench/v1",
    generatedAt: new Date().toISOString(),
    id: cfg.id,
    name: cfg.name,
    size: cfg.size ?? "Medium",
    language: cfg.language,
    indexedFiles: codeFiles.length,
    catalogTokens: totalTok,
    casesPassed: cases.filter(x => x.passed).length,
    casesTotal: cases.length,
    cases,
    largestFile: {
      path: largest.path,
      totalLines: rOut.parsed?.totalLines ?? 0,
      fullFileTokens: largeTok,
      outlineMs: Number(rOut.ms.toFixed(1)),
      outlineSymbols: outlineSyms.length,
      totalSymbols: rOut.parsed?.totalSymbols ?? outlineSyms.length,
      truncated: Boolean(rOut.parsed?.truncated),
      outlineTokens: outLineTok,
      outlineSavedPct: largeTok > 0 ? Number((((largeTok - outLineTok) / largeTok) * 100).toFixed(1)) : 0,
      sliceMs: rSlice ? Number(rSlice.ms.toFixed(1)) : null,
      sliceTokens: sliceTok,
      sliceSavedPct: largeTok > 0 && rSlice ? Number((((largeTok - sliceTok) / largeTok) * 100).toFixed(1)) : 0,
    },
  };

  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(join(REPORT_DIR, `${cfg.id}.json`), JSON.stringify(report, null, 2) + "\n");
  return report;
}

function writeCombinedReport(reports) {
  const rows = reports.map(r => {
    const avgCold = (r.cases.reduce((s, c) => s + c.coldMs, 0) / r.cases.length).toFixed(1);
    const avgWarm = (r.cases.reduce((s, c) => s + c.warmMs, 0) / r.cases.length).toFixed(1);
    const avgSave = (r.cases.reduce((s, c) => s + c.savedPct, 0) / r.cases.length).toFixed(1);
    return `| ${r.name} | ${r.language} | ${r.indexedFiles} | ${r.catalogTokens.toLocaleString()} | ${r.casesPassed}/${r.casesTotal} | ${avgCold}ms / ${avgWarm}ms | -${avgSave}% | -${r.largestFile.outlineSavedPct}% / -${r.largestFile.sliceSavedPct}% |`;
  });

  const gaps = [];
  for (const r of reports) {
    for (const c of r.cases.filter(x => !x.passed)) {
      gaps.push(`- **${r.name} / ${c.id}**: ${c.reason}`);
    }
    if (r.largestFile.outlineSymbols === 0) {
      gaps.push(`- **${r.name} / Largest File (${r.largestFile.path})**: 0 AST symbols extracted!`);
    }
  }

  const md = [
    "# External Popular GitHub Repo Benchmark Report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Summary Matrix",
    "",
    "| Repository | Language | Indexed Files | Raw Catalog Tokens | Recall | Mean Cold / Warm | Context Savings | Largest File Outline / Slice Savings |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
    "## Observed Real-World Gaps & Failures",
    "",
    ...(gaps.length ? gaps : ["- All curated target probes passed."]),
    "",
    "## Per-Repo Details",
    "",
    ...reports.flatMap(r => [
      `### ${r.name} (\`${r.id}\`)`,
      `- Largest file: \`${r.largestFile.path}\` (${r.largestFile.totalLines} lines, ${r.largestFile.fullFileTokens} tok) → outline ${r.largestFile.outlineSymbols} symbols (${r.largestFile.outlineTokens} tok, ${r.largestFile.outlineMs}ms), slice ${r.largestFile.sliceTokens} tok (${r.largestFile.sliceMs}ms)`,
      ...r.cases.map(c => `- [${c.passed ? "PASS" : "FAIL"}] \`${c.id}\`: ${c.coldMs}ms cold / ${c.warmMs}ms warm, ${c.outTok} tok (-${c.savedPct}%), symbols=[${c.gotSymbols.join(", ")}]${c.reason ? ` — **${c.reason}**` : ""}`),
      "",
    ]),
  ].join("\n");

  writeFileSync(join(REPORT_DIR, "RESULTS.md"), md);
  return md;
}

const repoArgIdx = process.argv.indexOf("--repo");
const combineOnly = process.argv.includes("--combine");
const allRepos = JSON.parse(readFileSync(join(BENCH_DIR, "external-repos.json"), "utf8")).repos;

if (combineOnly) {
  const loaded = allRepos
    .map(r => join(REPORT_DIR, `${r.id}.json`))
    .filter(p => existsSync(p))
    .map(p => JSON.parse(readFileSync(p, "utf8")));
  const md = writeCombinedReport(loaded);
  console.log(md);
} else if (repoArgIdx !== -1 && process.argv[repoArgIdx + 1]) {
  const targetId = process.argv[repoArgIdx + 1];
  const cfg = allRepos.find(r => r.id === targetId);
  if (!cfg) throw new Error(`Unknown repo id: ${targetId}`);
  const rep = await benchRepo(cfg);
  console.log(JSON.stringify(rep, null, 2));
} else {
  const reports = [];
  for (const cfg of allRepos) reports.push(await benchRepo(cfg));
  console.log(writeCombinedReport(reports));
}

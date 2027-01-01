import { execFileSync, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(BENCH_DIR, "..");
const ROOT_DIR = resolve(PKG_DIR, "../..");
const SERVER_DIST = resolve(PKG_DIR, "dist/index.js");
const DRIFT_SCRIPT = resolve(ROOT_DIR, "tools/check_record_drift.py");

class McpClient {
  constructor(projectDir) {
    this.child = spawn("node", [SERVER_DIST, "--project", projectDir], { stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = "";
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
          rej(new Error(`Timeout waiting for ${method}`));
        }
      }, 15000);
    });
  }

  async init() {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "bench", version: "1.0" } });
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

function repoBaselineTokens(projectDir) {
  const cat = JSON.parse(readFileSync(join(projectDir, "knowledge-project.json"), "utf8"));
  let codeBytes = 0;
  for (const f of cat.codeFiles ?? []) {
    try { codeBytes += statSync(join(projectDir, f)).size; } catch {}
  }
  let docBytes = 0;
  try { docBytes += statSync(join(projectDir, "PROJECT.md")).size; } catch {}
  for (const r of cat.records ?? []) {
    try { docBytes += statSync(join(projectDir, r.path)).size; } catch {}
  }
  return { codeTok: Math.ceil(codeBytes / 4), docTok: Math.ceil(docBytes / 4), totalTok: Math.ceil((codeBytes + docBytes) / 4) };
}

async function runRealRepoSuite() {
  const cases = JSON.parse(readFileSync(join(BENCH_DIR, "cases.json"), "utf8")).realRepos;
  const byProject = new Map();
  for (const c of cases) {
    const proj = resolve(PKG_DIR, c.project);
    if (!byProject.has(proj)) byProject.set(proj, []);
    byProject.get(proj).push(c);
  }

  const results = [];
  for (const [proj, group] of byProject) {
    const base = repoBaselineTokens(proj);
    const client = new McpClient(proj);
    await client.init();
    for (const c of group) {
      const r1 = await client.callTool(c.tool, c.args);
      const r2 = await client.callTool(c.tool, c.args); // warm cache call
      const outTok = Math.ceil(Buffer.byteLength(r1.text, "utf8") / 4);
      let refTok = base.totalTok;
      if (c.baseline === "docs") refTok = base.docTok;
      if (c.baselineFile) refTok = Math.ceil(statSync(join(proj, c.baselineFile)).size / 4);
      const savedPct = refTok > 0 ? Number((((refTok - outTok) / refTok) * 100).toFixed(1)) : 0;

      let passed = !r1.isError && Boolean(r1.parsed);
      let note = "";
      if (passed && c.expectSources) {
        const got = new Set((r1.parsed.sources ?? []).map(s => s.path));
        const missing = c.expectSources.filter(s => !got.has(s));
        if (missing.length) { passed = false; note = `missing sources: ${missing.join(", ")}`; }
      }
      if (passed && c.expectSymbols) {
        const got = new Set((r1.parsed.code ?? []).map(x => x.symbol));
        const missing = c.expectSymbols.filter(s => !got.has(s));
        if (missing.length) { passed = false; note = `missing symbols: ${missing.join(", ")}`; }
      }
      if (passed && c.expectOutlines) {
        const got = new Set((r1.parsed.outlines ?? []).map(x => x.symbol));
        const missing = c.expectOutlines.filter(s => !got.has(s));
        if (missing.length) { passed = false; note = `missing outlines: ${missing.join(", ")}`; }
      }
      if (passed && c.expectOutlineSymbols) {
        const got = new Set((r1.parsed.symbols ?? []).map(x => x.symbol));
        const missing = c.expectOutlineSymbols.filter(s => !got.has(s));
        if (missing.length) { passed = false; note = `missing outline symbols: ${missing.join(", ")}`; }
      }
      if (passed && c.expectTextIncludes) {
        if (!(r1.parsed.text ?? "").includes(c.expectTextIncludes)) {
          passed = false;
          note = `text missing '${c.expectTextIncludes}'`;
        }
      }
      results.push({ suite: "real-repo", id: c.id, passed, coldMs: Number(r1.ms.toFixed(1)), warmMs: Number(r2.ms.toFixed(1)), outTok, baselineTok: refTok, savedPct, note });
    }
    client.close();
  }
  return results;
}

async function runPolyglotSuite() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-bench-poly-"));
  const results = [];
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"poly\"\n---\n# Poly\n");
    const files = {
      "src/app.ts": "export const double = (x: number) => x * 2;\nexport function greet(name: string) { return `hi ${name}`; }\n",
      "src/worker.py": "async def fetch_data(url):\n    def inner():\n        return url\n    return inner()\n",
      "src/main.go": "package main\nfunc compute(x int) int { return x + 1 }\n",
      "src/lib.rs": "pub struct Meter { val: i32 }\nimpl Meter {\n    pub fn read(&self) -> i32 { self.val }\n}\n",
      "src/calc.cpp": "class Calc { public: int sub(int a, int b); };\nint Calc::add(int a, int b) { return a + b; }\n",
      "src/run.sh": "#!/usr/bin/env bash\nrun_job() {\n  echo ok\n}\n",
    };
    for (const [rel, content] of Object.entries(files)) writeFileSync(join(dir, rel), content);
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({ schema: "knowledge-project/v1", projectId: "poly", codeFiles: Object.keys(files) }));

    const client = new McpClient(dir);
    await client.init();
    const probes = [
      { id: "POLY-TS-ARROW-EXPR", path: "src/app.ts", expect: ["double", "greet"] },
      { id: "POLY-PY-ASYNC", path: "src/worker.py", expect: ["fetch_data", "inner"] },
      { id: "POLY-GO-FUNC", path: "src/main.go", expect: ["compute"] },
      { id: "POLY-RS-IMPL", path: "src/lib.rs", expect: ["Meter", "read"] },
      { id: "POLY-CPP-OUTLINE", path: "src/calc.cpp", expect: ["Calc", "add"] },
      { id: "POLY-SH-FUNC", path: "src/run.sh", expect: ["run_job"] },
    ];
    for (const p of probes) {
      const r = await client.callTool("get_file_outline", { path: p.path });
      const got = new Set((r.parsed?.symbols ?? []).map(s => s.symbol));
      const missing = p.expect.filter(s => !got.has(s));
      results.push({
        suite: "polyglot-ast",
        id: p.id,
        passed: !r.isError && missing.length === 0,
        coldMs: Number(r.ms.toFixed(1)),
        note: missing.length ? `missed: ${missing.join(", ")} (got: ${[...got].join(", ") || "none"})` : "",
      });
    }
    client.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

async function runDriftSuite() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-bench-drift-"));
  const results = [];
  try {
    cpSync(resolve(ROOT_DIR, "examples/quickstart"), dir, { recursive: true });
    writeFileSync(join(dir, "src/batch.py"), readFileSync(join(dir, "src/batch.py"), "utf8") + "\n# drift probe\n");

    const client = new McpClient(dir);
    await client.init();
    const r = await client.callTool("get_project_context", { query: "What is D-0002 batch discount processing?" });
    await client.close();

    const d2 = (r.parsed?.sources ?? []).find(s => s.path.includes("D-0002"));
    const mcpDetected = Boolean(d2?.stale && (d2.staleReasons ?? []).some(x => x.includes("src/batch.py")));
    results.push({
      suite: "drift",
      id: "DRIFT-MCP-STALE",
      passed: mcpDetected,
      coldMs: Number(r.ms.toFixed(1)),
      note: mcpDetected ? "" : "MCP did not flag stale code_refs on modified src/batch.py",
    });

    let cliDetected = false;
    try {
      execFileSync("python3", [DRIFT_SCRIPT, "--root", dir, "--strict"], { stdio: "pipe" });
    } catch {
      cliDetected = true;
    }
    results.push({
      suite: "drift",
      id: "DRIFT-CLI-STRICT",
      passed: cliDetected,
      note: cliDetected ? "" : "check_record_drift.py --strict did not fail on modified file",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}

async function runScaleAndCrossFileSuite() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-bench-scale-"));
  const results = [];
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"scale\"\n---\n# Scale\n");
    const codeFiles = [];
    for (let i = 0; i < 200; i++) {
      const rel = `src/mod_${String(i).padStart(3, "0")}.ts`;
      codeFiles.push(rel);
      const body = i === 185
        ? "import { computeTaxHelper } from './mod_010.js';\nexport function calculateFinalTariff(amount: number) { return computeTaxHelper(amount); }\n"
        : i === 10
          ? "export function computeTaxHelper(x: number) { return x * 1.21; }\n"
          : `export function fn_${i}(x: number) { return x + ${i}; }\n`;
      writeFileSync(join(dir, rel), body);
    }
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({ schema: "knowledge-project/v1", projectId: "scale", codeFiles }));

    const client = new McpClient(dir);
    await client.init();
    const rScale = await client.callTool("get_project_context", { query: "Where is calculateFinalTariff?" });
    const gotScale = new Set((rScale.parsed?.code ?? []).map(c => c.symbol));
    results.push({
      suite: "scale-stress",
      id: "SCALE-200-FILES",
      passed: gotScale.has("calculateFinalTariff"),
      coldMs: Number(rScale.ms.toFixed(1)),
      note: gotScale.has("calculateFinalTariff") ? "indexed 200 files (>64 cap)" : "missed target in 200-file repo",
    });

    const gotCross = gotScale.has("computeTaxHelper");
    results.push({
      suite: "scale-stress",
      id: "CROSS-FILE-CALLEE",
      passed: gotCross,
      note: gotCross ? "" : "directCalls lists computeTaxHelper, but cross-file callee body is not auto-fetched",
    });
    client.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 1,000-file warm latency probe
  const dir1k = mkdtempSync(join(tmpdir(), "mcp-bench-1k-"));
  try {
    mkdirSync(join(dir1k, "src"), { recursive: true });
    writeFileSync(join(dir1k, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"scale1k\"\n---\n# Scale1k\n");
    const files1k = [];
    for (let i = 0; i < 1000; i++) {
      const rel = `src/mod_${String(i).padStart(4, "0")}.ts`;
      files1k.push(rel);
      const body = i === 888
        ? "export function computeEnterpriseTariff(x: number) { return x * 1.19; }\n"
        : `export function helper_${i}(x: number) { return x + ${i}; }\n`;
      writeFileSync(join(dir1k, rel), body);
    }
    writeFileSync(join(dir1k, "knowledge-project.json"), JSON.stringify({ schema: "knowledge-project/v1", projectId: "scale1k", codeFiles: files1k }));

    const client1k = new McpClient(dir1k);
    await client1k.init();
    const rCold = await client1k.callTool("get_project_context", { query: "Where is computeEnterpriseTariff?" });
    // 11 warm lookups, each of a different function, so that one slow sample cannot decide the result.
    // The median limit is the performance check. The ceiling on the slowest call catches a call that stalls.
    // It is generous on purpose: the first warm call is regularly the slowest (up to about 80 ms on a developer
    // machine), and shared CI machines are slower and add scheduling and garbage-collection pauses.
    const WARM_MEDIAN_LIMIT_MS = 25;
    const WARM_MAX_LIMIT_MS = 250;
    const warmTargets = [7, 97, 187, 277, 367, 420, 511, 601, 701, 801, 997].map(n => `helper_${n}`);
    const warmMs = [];
    const missed = [];
    for (const target of warmTargets) {
      const r = await client1k.callTool("get_project_context", { query: `Where is ${target}?` });
      warmMs.push(r.ms);
      if (!(r.parsed?.code ?? []).some(c => c.symbol === target)) missed.push(target);
    }
    client1k.close();
    const sorted = [...warmMs].sort((a, b) => a - b);
    const [minMs, medianMs, maxMs] = [sorted[0], sorted[Math.floor(sorted.length / 2)], sorted[sorted.length - 1]];
    if (!(rCold.parsed?.code ?? []).some(c => c.symbol === "computeEnterpriseTariff")) missed.unshift("computeEnterpriseTariff");
    results.push({
      suite: "scale-stress",
      id: "SCALE-1000-FILES",
      passed: missed.length === 0 && medianMs < WARM_MEDIAN_LIMIT_MS && maxMs < WARM_MAX_LIMIT_MS,
      coldMs: Number(rCold.ms.toFixed(1)),
      warmMs: Number(medianMs.toFixed(1)),
      note: `1000 files indexed; ${warmTargets.length} warm lookups min/median/max ${minMs.toFixed(1)}/${medianMs.toFixed(1)}/${maxMs.toFixed(1)}ms (limits: median < ${WARM_MEDIAN_LIMIT_MS}, max < ${WARM_MAX_LIMIT_MS})${missed.length ? `; not found: ${missed.join(", ")}` : ""}`,
    });
  } finally {
    rmSync(dir1k, { recursive: true, force: true });
  }
  return results;
}

const all = [
  ...(await runRealRepoSuite()),
  ...(await runPolyglotSuite()),
  ...(await runDriftSuite()),
  ...(await runScaleAndCrossFileSuite()),
];

const passed = all.filter(x => x.passed).length;
const failed = all.filter(x => !x.passed);
const tokCases = all.filter(x => x.savedPct !== undefined);
const moreTokensCases = tokCases.filter(x => x.outTok > x.baselineTok);

function formatTokenSummary(r) {
  if (r.savedPct === undefined) return "";
  if (r.outTok <= r.baselineTok) {
    const pct = r.baselineTok > 0 ? (((r.baselineTok - r.outTok) / r.baselineTok) * 100).toFixed(1) : "0.0";
    return ` | ${r.outTok}/${r.baselineTok} tok (saves ${pct}%)`;
  }
  const pct = r.baselineTok > 0 ? (((r.outTok - r.baselineTok) / r.baselineTok) * 100).toFixed(1) : "0.0";
  return ` | ${r.outTok}/${r.baselineTok} tok (uses ${pct}% more)`;
}

console.log("\n=== MCP Benchmark Summary ===");
console.log("(PASS = expected content/constraints matched; token deltas vs raw baseline shown alongside)");
for (const r of all) {
  const status = r.passed ? "PASS" : "FAIL";
  const timing = r.coldMs !== undefined ? (r.warmMs !== undefined ? `${r.coldMs}ms cold / ${r.warmMs}ms warm` : `${r.coldMs}ms`) : "-";
  const savings = formatTokenSummary(r);
  const note = r.note ? ` | ${r.note}` : "";
  console.log(`[${status}] ${r.suite}/${r.id} | ${timing}${savings}${note}`);
}

console.log(`\nTotal: ${passed}/${all.length} passed (PASS = expected content/checks matched). ${moreTokensCases.length}/${tokCases.length} token-measured case(s) used more tokens than baseline.`);
if (failed.length) {
  console.log("\n=== Still Not Working / Known Gaps ===");
  for (const f of failed) {
    console.log(`- ${f.id}: ${f.note}`);
  }
}

writeFileSync(join(BENCH_DIR, "latest-results.json"), JSON.stringify({ generatedAt: new Date().toISOString(), passed, total: all.length, results: all }, null, 2) + "\n");
if (process.argv.includes("--strict") && failed.length > 0) {
  process.exitCode = 1;
}

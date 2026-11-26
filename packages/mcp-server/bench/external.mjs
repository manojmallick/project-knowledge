import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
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

export function validateRepoPinConfig(cfg) {
  if (!cfg || typeof cfg !== "object") {
    throw new Error("Repository config must be an object");
  }
  if (!cfg.commit || typeof cfg.commit !== "string") {
    throw new Error(`Repository '${cfg.id ?? "unknown"}' is missing a pinned commit SHA`);
  }
  if (!/^[0-9a-f]{40}$/i.test(cfg.commit)) {
    throw new Error(`Repository '${cfg.id ?? "unknown"}' commit '${cfg.commit}' must be a full 40-character hex SHA`);
  }
  if (!cfg.url || !cfg.url.startsWith("https://")) {
    throw new Error(`Repository '${cfg.id ?? "unknown"}' url must use https://`);
  }
  return cfg.commit.toLowerCase();
}

export function calcSavedPct(outTok, baselineTok) {
  if (baselineTok <= 0) return 0;
  return Number((((baselineTok - outTok) / baselineTok) * 100).toFixed(1));
}

export function formatDeltaPhrase(outTok, baselineTok, label) {
  if (outTok <= baselineTok) {
    const pct = baselineTok > 0 ? (((baselineTok - outTok) / baselineTok) * 100).toFixed(1) : "0.0";
    return `saves ${pct}% vs ${label}`;
  }
  const pct = baselineTok > 0 ? (((outTok - baselineTok) / baselineTok) * 100).toFixed(1) : "0.0";
  return `uses ${pct}% more vs ${label}`;
}

export function formatTokenComparison(outTok, baselineTok, label) {
  return `${outTok.toLocaleString("en-US")}/${baselineTok.toLocaleString("en-US")} tok (${formatDeltaPhrase(outTok, baselineTok, label)})`;
}

export function evaluateCaseExpectations(spec, parsed) {
  const gotSyms = new Set([
    ...(parsed?.code ?? []).map(x => x.symbol),
    ...(parsed?.outlines ?? []).map(x => x.symbol),
  ]);
  const gotPaths = [
    ...(parsed?.code ?? []).map(x => x.path),
    ...(parsed?.outlines ?? []).map(x => x.path),
  ];

  const expectedSyms = spec.expectAnySymbol ?? [];
  const expectedSubs = spec.expectAnyPathSubstring ?? [];
  const matchedSymbols = expectedSyms.filter(s => gotSyms.has(s));
  const missedSymbols = expectedSyms.filter(s => !gotSyms.has(s));
  const matchedPaths = expectedSubs.filter(sub => gotPaths.some(p => p.includes(sub)));
  const missedPaths = expectedSubs.filter(sub => !gotPaths.some(p => p.includes(sub)));

  const matchedExpected = [
    ...matchedSymbols.map(s => `symbol:${s}`),
    ...matchedPaths.map(p => `path:${p}`),
  ];
  const missedExpected = [
    ...missedSymbols.map(s => `symbol:${s}`),
    ...missedPaths.map(p => `path:${p}`),
  ];

  const failures = [];
  if (expectedSyms.length > 0 && matchedSymbols.length === 0) {
    failures.push(`expected one of symbols [${expectedSyms.join(", ")}], got [${[...gotSyms].join(", ") || "none"}]`);
  }
  if (expectedSubs.length > 0 && matchedPaths.length === 0) {
    failures.push(`expected path matching [${expectedSubs.join(", ")}], got [${gotPaths.join(", ") || "none"}]`);
  }

  return {
    passed: failures.length === 0,
    reason: failures.join("; "),
    matchedExpected,
    missedExpected,
    gotSymbols: [...gotSyms],
    gotPaths,
  };
}

function computeAnswerFilesTokens(repoDir, cfgId, caseId, answerFiles) {
  if (!Array.isArray(answerFiles) || answerFiles.length === 0) {
    throw new Error(`Case ${cfgId}/${caseId} must specify non-empty answerFiles`);
  }
  const unique = [...new Set(answerFiles)];
  const repoReal = resolve(repoDir);
  let totalBytes = 0;
  for (const rel of unique) {
    const abs = resolve(repoDir, rel);
    if (!abs.startsWith(repoReal + "/") || !existsSync(abs) || lstatSync(abs).isSymbolicLink()) {
      throw new Error(`Case ${cfgId}/${caseId} answerFile missing or invalid at pinned commit: ${rel}`);
    }
    totalBytes += statSync(abs).size;
  }
  return { answerFiles: unique, answerFilesTokens: Math.ceil(totalBytes / 4) };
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

function ensurePinnedCheckout(repoDir, cfg) {
  const pinnedSha = validateRepoPinConfig(cfg);
  if (!existsSync(join(repoDir, ".git"))) {
    mkdirSync(repoDir, { recursive: true });
    console.log(`Cloning ${cfg.name} at pinned commit ${pinnedSha.slice(0, 12)} into ${repoDir}...`);
    execFileSync("git", ["-C", repoDir, "init"], { stdio: "inherit" });
    execFileSync("git", ["-C", repoDir, "remote", "add", "origin", cfg.url], { stdio: "inherit" });
    execFileSync("git", ["-C", repoDir, "fetch", "--depth", "1", "origin", pinnedSha], { stdio: "inherit" });
    execFileSync("git", ["-C", repoDir, "checkout", "--force", "FETCH_HEAD"], { stdio: "inherit" });
  } else {
    const head = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim().toLowerCase();
    let originUrl = "";
    try {
      originUrl = execFileSync("git", ["-C", repoDir, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
    } catch {
      originUrl = "";
    }
    if (originUrl !== cfg.url) {
      if (originUrl) {
        execFileSync("git", ["-C", repoDir, "remote", "set-url", "origin", cfg.url], { stdio: "inherit" });
      } else {
        execFileSync("git", ["-C", repoDir, "remote", "add", "origin", cfg.url], { stdio: "inherit" });
      }
    }
    if (head !== pinnedSha) {
      console.log(`Updating ${cfg.name} to pinned commit ${pinnedSha.slice(0, 12)}...`);
      execFileSync("git", ["-C", repoDir, "fetch", "--depth", "1", "origin", pinnedSha], { stdio: "inherit" });
      execFileSync("git", ["-C", repoDir, "checkout", "--force", pinnedSha], { stdio: "inherit" });
    }
  }
  execFileSync("git", ["-C", repoDir, "reset", "--hard", pinnedSha], { stdio: "pipe" });
  return execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim().toLowerCase();
}

function prepareRepo(cfg) {
  mkdirSync(WORK_DIR, { recursive: true });
  const repoDir = join(WORK_DIR, cfg.id);
  const actualSha = ensurePinnedCheckout(repoDir, cfg);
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
    `---\nschema: "project-records/v1"\nkind: "project"\nid: "${cfg.id}"\nupdated: "2026-11-26"\n---\n# ${cfg.name}\n\nExternal benchmark overlay for ${cfg.name} (${cfg.language}, commit ${actualSha.slice(0, 12)}).\n`,
  );
  writeFileSync(
    join(repoDir, "knowledge-project.json"),
    JSON.stringify({ schema: "knowledge-project/v1", projectId: cfg.id, sourceRoots: cfg.sourceRoots, codeFiles }, null, 2),
  );
  return { repoDir, actualSha, codeFiles, totalTok: Math.ceil(totalBytes / 4), largest };
}

async function benchRepo(cfg) {
  const { repoDir, actualSha, codeFiles, totalTok, largest } = prepareRepo(cfg);
  const client = new McpClient(repoDir);
  await client.init();

  const cases = [];
  for (const c of cfg.cases) {
    const { answerFiles, answerFilesTokens } = computeAnswerFilesTokens(repoDir, cfg.id, c.id, c.answerFiles);
    const r1 = await client.callTool(c.tool, c.args);
    const r2 = await client.callTool(c.tool, c.args); // warm
    const outTok = Math.ceil(Buffer.byteLength(r1.text, "utf8") / 4);
    const catalogSavedPct = calcSavedPct(outTok, totalTok);
    const answerSavedPct = calcSavedPct(outTok, answerFilesTokens);

    let evalRes;
    if (r1.isError || !r1.parsed) {
      evalRes = {
        passed: false,
        reason: r1.isError ? (r1.text || "MCP tool returned error") : "MCP tool returned non-JSON response",
        matchedExpected: [],
        missedExpected: [
          ...(c.expectAnySymbol ?? []).map(s => `symbol:${s}`),
          ...(c.expectAnyPathSubstring ?? []).map(p => `path:${p}`),
        ],
        gotSymbols: [],
        gotPaths: [],
      };
    } else {
      evalRes = evaluateCaseExpectations(c, r1.parsed);
    }

    cases.push({
      id: c.id,
      passed: evalRes.passed,
      coldMs: Number(r1.ms.toFixed(1)),
      warmMs: Number(r2.ms.toFixed(1)),
      outTok,
      catalogTokens: totalTok,
      catalogSavedPct,
      answerFiles,
      answerFilesTokens,
      answerSavedPct,
      matchedExpected: evalRes.matchedExpected,
      missedExpected: evalRes.missedExpected,
      codeCount: (r1.parsed?.code ?? []).length,
      outlineCount: (r1.parsed?.outlines ?? []).length,
      gotSymbols: evalRes.gotSymbols,
      gotPaths: evalRes.gotPaths,
      reason: evalRes.reason,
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
    schema: "external-bench/v2",
    generatedAt: new Date().toISOString(),
    id: cfg.id,
    name: cfg.name,
    commit: actualSha,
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
      outlineSavedPct: calcSavedPct(outLineTok, largeTok),
      sliceMs: rSlice ? Number(rSlice.ms.toFixed(1)) : null,
      sliceTokens: sliceTok,
      sliceSavedPct: rSlice ? calcSavedPct(sliceTok, largeTok) : 0,
    },
  };

  mkdirSync(REPORT_DIR, { recursive: true });
  writeFileSync(join(REPORT_DIR, `${cfg.id}.json`), JSON.stringify(report, null, 2) + "\n");
  return report;
}

export function writeCombinedReport(reports, options = {}) {
  const writeFiles = options.writeFiles !== false;
  const rows = reports.map(r => {
    const avgCold = (r.cases.reduce((s, c) => s + c.coldMs, 0) / r.cases.length).toFixed(1);
    const avgWarm = (r.cases.reduce((s, c) => s + c.warmMs, 0) / r.cases.length).toFixed(1);
    const totalOutTok = r.cases.reduce((s, c) => s + c.outTok, 0);
    const totalCatalogTok = r.cases.reduce((s, c) => s + c.catalogTokens, 0);
    const totalAnswerTok = r.cases.reduce((s, c) => s + c.answerFilesTokens, 0);
    const catDelta = formatDeltaPhrase(totalOutTok, totalCatalogTok, "whole catalog");
    const ansDelta = formatDeltaPhrase(totalOutTok, totalAnswerTok, "answer files");
    const outDelta = formatDeltaPhrase(r.largestFile.outlineTokens, r.largestFile.fullFileTokens, "full file");
    const sliceDelta = formatDeltaPhrase(r.largestFile.sliceTokens, r.largestFile.fullFileTokens, "full file");
    const shortSha = (r.commit ?? "unpinned").slice(0, 12);
    return `| ${r.name} (\`${shortSha}\`) | ${r.language} | ${r.indexedFiles} | ${r.catalogTokens.toLocaleString("en-US")} | ${r.casesPassed}/${r.casesTotal} | ${avgCold}ms / ${avgWarm}ms | ${catDelta} | ${ansDelta} | ${outDelta} / ${sliceDelta} |`;
  });

  const allCases = reports.flatMap(r => r.cases.map(c => ({ repo: r.name, ...c })));
  const moreThanAnswer = allCases.filter(c => c.outTok > c.answerFilesTokens);
  const moreThanCatalog = allCases.filter(c => c.outTok > c.catalogTokens);

  const gaps = [];
  for (const r of reports) {
    for (const c of r.cases.filter(x => !x.passed)) {
      gaps.push(`- **${r.name} / ${c.id}**: ${c.reason} (matched=[${c.matchedExpected.join(", ") || "none"}], missed=[${c.missedExpected.join(", ") || "none"}])`);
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
    "Token comparisons report **vs whole catalog** (all indexed files) and **vs answer files** (reading the full ground-truth files holding the answer).",
    "",
    "## Summary Matrix",
    "",
    "| Repository (Commit) | Language | Indexed Files | Raw Catalog Tokens | Recall | Mean Cold / Warm | Vs Whole Catalog | Vs Answer Files | Largest File Outline / Slice (vs Full File) |",
    "| --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- |",
    ...rows,
    "",
    `Token overhead summary: ${moreThanAnswer.length}/${allCases.length} case(s) used more tokens than reading the full answer files; ${moreThanCatalog.length}/${allCases.length} used more tokens than the whole catalog.`,
    "",
    "## Observed Real-World Gaps & Failures",
    "",
    ...(gaps.length ? gaps : ["- All curated target probes passed (check per-repo details for partial expected-item matches and token overheads)."]),
    "",
    "## Per-Repo Details",
    "",
    ...reports.flatMap(r => [
      `### ${r.name} (\`${r.id}\` @ \`${(r.commit ?? "").slice(0, 12)}\`)`,
      `- Largest file: \`${r.largestFile.path}\` (${r.largestFile.totalLines} lines, ${r.largestFile.fullFileTokens.toLocaleString("en-US")} tok) → outline ${r.largestFile.outlineSymbols} symbols (${formatTokenComparison(r.largestFile.outlineTokens, r.largestFile.fullFileTokens, "full file")}, ${r.largestFile.outlineMs}ms), slice (${formatTokenComparison(r.largestFile.sliceTokens, r.largestFile.fullFileTokens, "full file")}, ${r.largestFile.sliceMs}ms)`,
      ...r.cases.map(c => {
        const matchSummary = `matched=[${c.matchedExpected.join(", ") || "none"}]${c.missedExpected.length ? `, missed=[${c.missedExpected.join(", ")}]` : ""}`;
        const gotSummary = `got=[${c.gotSymbols.join(", ")}]`;
        const ansNote = `answerFiles=[${c.answerFiles.join(", ")}]`;
        return `- [${c.passed ? "PASS" : "FAIL"}] \`${c.id}\`: ${c.coldMs}ms cold / ${c.warmMs}ms warm | ${formatTokenComparison(c.outTok, c.catalogTokens, "whole catalog")} | ${formatTokenComparison(c.outTok, c.answerFilesTokens, "answer files")} | ${ansNote} | ${matchSummary} | ${gotSummary}${c.reason ? ` — **${c.reason}**` : ""}`;
      }),
      "",
    ]),
  ].join("\n");

  if (writeFiles) {
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(join(REPORT_DIR, "RESULTS.md"), md + "\n");
  }
  return md;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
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
}

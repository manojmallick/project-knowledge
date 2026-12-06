import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(BENCH_DIR, "..");
const ROOT_DIR = resolve(PKG_DIR, "../..");
const SERVER_DIST = resolve(PKG_DIR, "dist/index.js");
const SYNC_SCRIPT = resolve(ROOT_DIR, "tools/sync_catalog.py");

export const SCRATCH_REMOVE_PATHS = [
  "AGENTS.md",
  "CLAUDE.md",
  ".mcp.json",
  ".claude",
  ".git/hooks",
  ".context",
  ".contextignore",
  ".contextignore.example",
  "gen-context.config.json",
  "gen-context.config.json.example",
  "gen-context.js",
  "gen-project-map.js",
  "llms.txt",
  "llms-full.txt",
  "CONTRIBUTORS.md",
  "CHANGELOG.md",
  "docs",
  "docs-vp",
  "benchmarks",
];

export const DEFAULT_TASKS = [
  {
    task: 1,
    plainSearchFavored: true,
    prompt: "What exact placeholder string template does scan() emit when it detects a secret in signature strings, why does it skip patterns flagged textOnly, and what does it return if an error occurs?",
  },
  {
    task: 2,
    plainSearchFavored: true,
    prompt: "What is OWNED_WALK_MAX_DEPTH, what marker stops _walkOwned() from recursing into nested/vendored repositories, and what specific directory issue on SigMap's own repo motivated that stop rule?",
  },
  {
    task: 3,
    plainSearchFavored: false,
    prompt: "How does the background process know it is already running, and what do check, start and stop return, including for a process it may not signal?",
  },
  {
    task: 4,
    plainSearchFavored: false,
    prompt: "How is an evidence bundle for a task kept within a size limit and fingerprinted, and how are related tests and risk labels chosen?",
  },
  {
    task: 5,
    plainSearchFavored: false,
    prompt: "When is the whole signature cache discarded, what happens if finding changed files fails, and why does removing deleted entries cover the entire cache?",
  },
];

const PK_MCP_TOOLS = [
  "mcp__project-context__get_project_context",
  "mcp__project-context__get_file_outline",
  "mcp__project-context__read_code_range",
];

/** Build balanced paired schedule alternating starting arm per task across repeats. */
export function buildRunSchedule(taskSpec = DEFAULT_TASKS.length, repeats = 3) {
  const taskIds = Array.isArray(taskSpec)
    ? taskSpec.map(t => (typeof t === "number" ? t : t.task))
    : Array.from({ length: taskSpec }, (_, i) => i + 1);
  const schedule = [];
  let runIndex = 1;
  for (let repeat = 1; repeat <= repeats; repeat++) {
    taskIds.forEach((task, idxPos) => {
      const oddBaselineFirst = idxPos % 2 === 0;
      const startBaseline = repeat % 2 === 1 ? oddBaselineFirst : !oddBaselineFirst;
      const arms = startBaseline ? ["without_pk_mcp", "with_pk_mcp"] : ["with_pk_mcp", "without_pk_mcp"];
      arms.forEach((arm, idx) => {
        schedule.push({ runIndex: runIndex++, task, repeat, arm, firstInPair: idx === 0 });
      });
    });
  }
  return schedule;
}

/** Write anonymized answer markdown without arm labels, tool names, or cost metrics. */
export function formatBlindedAnswer(taskNum, answerText) {
  return `Task: ${taskNum}\n\n${String(answerText ?? "").trim()}\n`;
}

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function fmtPctDelta(after, before) {
  if (!before) return "n/a";
  const pct = ((after - before) / before) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

/** Aggregate run telemetry for one experimental arm with input+cache tokens weighted first. */
export function summarizeArmRuns(runs) {
  let succeeded = 0;
  let failed = 0;
  let retried = 0;
  let pkMcpUsedRuns = 0;
  let inputTokens = 0;
  let cacheWriteTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let totalToolCalls = 0;
  let totalCostUsd = 0;
  const durations = [];
  const toolCounts = {};

  for (const r of runs) {
    if (r.status === "success") succeeded++;
    else failed++;
    if (r.retried) retried++;
    if ((r.pkMcpCalls ?? 0) > 0) pkMcpUsedRuns++;
    inputTokens += r.inputTokens ?? 0;
    cacheWriteTokens += r.cacheWriteTokens ?? 0;
    cacheReadTokens += r.cacheReadTokens ?? 0;
    outputTokens += r.outputTokens ?? 0;
    totalToolCalls += r.toolCalls ?? 0;
    totalCostUsd += r.costUsd ?? 0;
    if (typeof r.durationMs === "number" && r.durationMs > 0) durations.push(r.durationMs);
    for (const [tool, count] of Object.entries(r.toolCounts ?? {})) {
      toolCounts[tool] = (toolCounts[tool] ?? 0) + (count ?? 0);
    }
  }

  return {
    totalRuns: runs.length,
    succeeded,
    failed,
    retried,
    pkMcpUsedRuns,
    totalInputTokens: inputTokens + cacheWriteTokens + cacheReadTokens,
    inputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    outputTokens,
    totalToolCalls,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    medianDurationMs: percentile(durations, 50),
    p95DurationMs: percentile(durations, 95),
    toolCounts,
  };
}

/** Render summary markdown for a completed real-client benchmark run. */
export function formatClientMetricsMarkdown(report) {
  const rows = Object.entries(report.byArm).map(([arm, s]) =>
    `| \`${arm}\` | ${s.succeeded}/${s.totalRuns} (${s.failed} fail) | ${s.retried} | ${s.pkMcpUsedRuns}/${s.totalRuns} | unscored (blind) | ${s.totalInputTokens.toLocaleString("en-US")} | ${s.outputTokens.toLocaleString("en-US")} | ${s.totalToolCalls} | ${s.medianDurationMs ?? 0}ms / ${s.p95DurationMs ?? 0}ms | \$${s.totalCostUsd.toFixed(4)} | ${s.cacheWriteTokens.toLocaleString("en-US")} | ${s.cacheReadTokens.toLocaleString("en-US")} |`,
  );
  const failures = report.runs.filter(r => r.status !== "success" || r.retried);
  const failLines = failures.length === 0
    ? ["- None (`0` failed/retried attempts)."]
    : failures.map(r => `- Run #${r.runIndex} (T${r.task} R${r.repeat} \`${r.arm}\`): status=${r.status}, retried=${r.retried}${r.error ? ` (${r.error})` : ""}`);

  const taskIds = [...new Set(report.runs.map(r => r.task))].sort((a, b) => a - b);
  const hasTelemetry = report.runs.some(r => r.inputTokens !== undefined || r.toolCalls !== undefined);
  const taskLines = [];
  if (hasTelemetry && taskIds.length > 0) {
    taskLines.push(
      "## Per-Task Breakdown",
      "",
      "| Task | Category | `pk-mcp` Used | `without` Input Tok | `with` Input Tok | Input Delta | Output Delta | Tool Calls (`wo` / `wi`) | Cost (`wo` / `wi`) |",
      "| ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | --- |",
    );
    for (const t of taskIds) {
      const tRuns = report.runs.filter(r => r.task === t);
      const wo = summarizeArmRuns(tRuns.filter(r => r.arm === "without_pk_mcp"));
      const wi = summarizeArmRuns(tRuns.filter(r => r.arm === "with_pk_mcp"));
      const cat = tRuns[0]?.plainSearchFavored ? "plainSearchFavored" : "concept/cross-layer";
      taskLines.push(
        `| T${t} | ${cat} | ${wi.pkMcpUsedRuns}/${wi.totalRuns} | ${wo.totalInputTokens.toLocaleString("en-US")} | ${wi.totalInputTokens.toLocaleString("en-US")} | ${fmtPctDelta(wi.totalInputTokens, wo.totalInputTokens)} | ${fmtPctDelta(wi.outputTokens, wo.outputTokens)} | ${wo.totalToolCalls} / ${wi.totalToolCalls} | \$${wo.totalCostUsd.toFixed(4)} / \$${wi.totalCostUsd.toFixed(4)} |`,
      );
    }
    taskLines.push("", "## Category Split (`plainSearchFavored` vs Concept/Cross-Layer)", "");
    for (const [label, pred] of [
      ["plainSearchFavored=true", r => Boolean(r.plainSearchFavored)],
      ["plainSearchFavored=false", r => !r.plainSearchFavored],
    ]) {
      const sub = report.runs.filter(pred);
      if (sub.length === 0) continue;
      const wo = summarizeArmRuns(sub.filter(r => r.arm === "without_pk_mcp"));
      const wi = summarizeArmRuns(sub.filter(r => r.arm === "with_pk_mcp"));
      taskLines.push(`- **${label}** (${wi.totalRuns} pairs): input ${fmtPctDelta(wi.totalInputTokens, wo.totalInputTokens)}, output ${fmtPctDelta(wi.outputTokens, wo.outputTokens)}, tool calls ${fmtPctDelta(wi.totalToolCalls, wo.totalToolCalls)}, \`pk-mcp\` used ${wi.pkMcpUsedRuns}/${wi.totalRuns}`);
    }
    const wiAll = report.byArm.with_pk_mcp;
    if (wiAll?.toolCounts && Object.keys(wiAll.toolCounts).length > 0) {
      taskLines.push("", "## Tool Call Mix (`with_pk_mcp` Arm)", "");
      for (const [tool, count] of Object.entries(wiAll.toolCounts).sort((a, b) => b[1] - a[1])) {
        taskLines.push(`- \`${tool}\`: ${count}`);
      }
    }
    taskLines.push("");
  }

  return [
    "# Real-Client Paired Benchmark Metrics & Blind ID Mapping (Unscored)",
    "",
    `Generated: ${report.generatedAt}`,
    `Model: \`${report.model}\` | Tool Mode: \`${report.toolMode}\` | Strict MCP: \`true\`${report.stoppedEarly ? " | **STOPPED EARLY (budget cap)**" : ""}`,
    "",
    "## Aggregate Summary (Primary Metrics First; Cost Secondary)",
    "",
    "| Arm | Succeeded / Total | Retried | `pk-mcp` Used | Correctness | Total Input Tokens (`in + write + read`) | Output Tokens | Tool Calls | Median / P95 Wall | Cost USD (Secondary) | Cache Write | Cache Read |",
    "| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
    ...taskLines,
    "## Failed or Retried Runs",
    "",
    ...failLines,
    "",
  ].join("\n");
}

function stripAllMarkdownExcept(dir, keepRels) {
  let removed = 0;
  const walk = absDir => {
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const childAbs = join(absDir, ent.name);
      const rel = relative(dir, childAbs).split("\\").join("/");
      if (ent.isDirectory()) {
        walk(childAbs);
      } else if (/\.(?:md|mdx)$/i.test(ent.name) && !keepRels.has(rel)) {
        rmSync(childAbs, { force: true });
        removed++;
      }
    }
  };
  walk(dir);
  return removed;
}

function collectSeededRecordFiles(dstDir) {
  const projDir = join(dstDir, "docs/project");
  if (!existsSync(projDir)) return [];
  const recs = [];
  const walk = absDir => {
    for (const ent of readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (ent.name.startsWith(".")) continue;
      const childAbs = join(absDir, ent.name);
      if (lstatSync(childAbs).isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        walk(childAbs);
      } else if (ent.name.endsWith(".md")) {
        const rel = relative(dstDir, childAbs).split("\\").join("/");
        if (!rel.startsWith("docs/project/work/")) {
          const base = posix.basename(rel, ".md").toLowerCase();
          recs.push({ path: rel, topics: [base, ...(rel.includes("/decisions/") ? ["decision"] : [])] });
        }
      }
    }
  };
  walk(projDir);
  return recs;
}

function scrubAndSeedScratchCopy(srcRepo, dstDir, sourceRoots, options = {}) {
  const { stripPaths = [], stripExtraMarkdown = false, seedRecordsDir = "" } = options;
  cpSync(srcRepo, dstDir, {
    recursive: true,
    filter: src => {
      const rel = relative(srcRepo, src);
      if (!rel) return true;
      return !rel.split(/[\\/]/).some(p => p === ".git" || p === "node_modules");
    },
  });
  for (const rel of [...SCRATCH_REMOVE_PATHS, ...stripPaths]) {
    const cleanRel = rel.replace(/^[/\\]+/, "");
    if (cleanRel) rmSync(join(dstDir, cleanRel), { recursive: true, force: true });
  }
  const removedMarkdownCount = stripExtraMarkdown ? stripAllMarkdownExcept(dstDir, new Set()) : 0;

  const projectId = "scratch-client-bench";
  let seededRecords = [];
  if (seedRecordsDir) {
    const srcSeed = resolve(seedRecordsDir);
    const seedProject = join(srcSeed, "PROJECT.md");
    const seedDocs = join(srcSeed, "docs/project");
    if (existsSync(seedProject)) {
      writeFileSync(join(dstDir, "PROJECT.md"), readFileSync(seedProject, "utf8"));
    } else {
      writeFileSync(
        join(dstDir, "PROJECT.md"),
        `---\nschema: "project-records/v1"\nkind: "project"\nid: "${projectId}"\n---\n# ${projectId}\n`,
      );
    }
    if (existsSync(seedDocs)) {
      cpSync(seedDocs, join(dstDir, "docs/project"), { recursive: true });
      seededRecords = collectSeededRecordFiles(dstDir);
    }
  } else {
    writeFileSync(
      join(dstDir, "PROJECT.md"),
      `---\nschema: "project-records/v1"\nkind: "project"\nid: "${projectId}"\n---\n# ${projectId}\n`,
    );
  }
  writeFileSync(
    join(dstDir, "knowledge-project.json"),
    JSON.stringify({
      schema: "knowledge-project/v1",
      projectId,
      sourceRoots,
      ...(seededRecords.length > 0 ? { records: seededRecords } : {}),
    }, null, 2) + "\n",
  );
  execFileSync("python3", [SYNC_SCRIPT, "--root", dstDir], { stdio: "pipe" });
  return { removedMarkdownCount, seededRecordsCount: seededRecords.length };
}

function verifyMcpOnScratch(scratchDir, sampleQuery, extraCheckRels = [], expectSeededDocs = false) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("node", [SERVER_DIST, "--project", scratchDir], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", c => { stdout += c.toString(); });
    child.stderr.on("data", c => { stderr += c.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(`pk-mcp failed on scratch (${code}): ${stderr}`));
      const replies = stdout.split("\n").filter(Boolean).map(l => JSON.parse(l));
      const toolsMsg = replies.find(m => m.id === 2);
      const ctxMsg = replies.find(m => m.id === 3);
      const ctxJson = JSON.parse(ctxMsg?.result?.content?.[0]?.text ?? "{}");
      const removeCheckPaths = expectSeededDocs
        ? SCRATCH_REMOVE_PATHS.filter(rel => rel !== "docs")
        : SCRATCH_REMOVE_PATHS;
      const strippedPresent = [...removeCheckPaths, ...extraCheckRels].filter(rel => existsSync(join(scratchDir, rel)));
      if (expectSeededDocs && existsSync(join(scratchDir, "docs"))) {
        for (const ent of readdirSync(join(scratchDir, "docs"))) {
          if (ent !== "project") strippedPresent.push(`docs/${ent}`);
        }
      }
      resolvePromise({
        ok: (toolsMsg?.result?.tools?.length ?? 0) === 3 && !ctxMsg?.result?.isError && strippedPresent.length === 0,
        tools: (toolsMsg?.result?.tools ?? []).map(t => t.name),
        totalCatalogFiles: ctxJson.totalCatalogFiles ?? 0,
        seededSources: (ctxJson.sources ?? []).map(s => s.path),
        staleDocs: (ctxJson.sources ?? []).filter(s => s.stale).map(s => s.path),
        strippedPresent,
      });
    });
    for (const msg of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "dry-run", version: "1.0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_project_context", arguments: { query: sampleQuery } } },
    ]) {
      child.stdin.write(JSON.stringify(msg) + "\n");
    }
    child.stdin.end();
  });
}

function resolveClaudeBinary() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const localCandidate = join(homedir(), ".local/bin/claude");
  return existsSync(localCandidate) ? localCandidate : "claude";
}

function invokeClaudeRun({ claudeBin, cwd, mcpConfigPath, mcpEnv, arm, prompt, model, toolMode }) {
  const builtIn = toolMode === "search" && arm === "with_pk_mcp" ? "Read,Grep,Glob,ToolSearch" : "Read,Grep,Glob";
  const allowedTools = arm === "with_pk_mcp"
    ? [...(toolMode === "search" ? ["Read", "Grep", "Glob", "ToolSearch"] : ["Read", "Grep", "Glob"]), ...PK_MCP_TOOLS]
    : ["Read", "Grep", "Glob"];
  const args = [
    "-p", prompt,
    "--model", model,
    "--output-format", "stream-json",
    "--verbose",
    "--setting-sources", "project,local",
    "--strict-mcp-config",
    "--tools", builtIn,
    "--allowedTools", allowedTools.join(","),
    ...(arm === "with_pk_mcp" ? ["--mcp-config", mcpConfigPath] : []),
  ];
  const rawOut = execFileSync(claudeBin, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    timeout: 240_000,
    env: { ...process.env, ...mcpEnv },
  });
  let initEvt = null;
  let resultEvt = null;
  const toolCounts = {};
  let pkMcpCalls = 0;
  let totalToolCalls = 0;
  for (const line of rawOut.split("\n")) {
    if (!line.trim()) continue;
    let evt;
    try { evt = JSON.parse(line); } catch { continue; }
    if (evt.type === "system" && evt.subtype === "init") {
      initEvt = evt;
    } else if (evt.type === "assistant" && Array.isArray(evt.message?.content)) {
      for (const block of evt.message.content) {
        if (block.type === "tool_use" && block.name) {
          toolCounts[block.name] = (toolCounts[block.name] ?? 0) + 1;
          totalToolCalls++;
          if (block.name.startsWith("mcp__project-context__")) pkMcpCalls++;
        }
      }
    } else if (evt.type === "result") {
      resultEvt = evt;
    }
  }
  if (!resultEvt || resultEvt.is_error || resultEvt.subtype === "error_during_execution") {
    throw new Error(`Claude run returned error result: ${resultEvt?.result ?? resultEvt?.subtype ?? "missing result event"}`);
  }
  const u = resultEvt.usage ?? {};
  return {
    rawOut,
    answer: resultEvt.result ?? "",
    inputTokens: u.input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    costUsd: resultEvt.total_cost_usd ?? 0,
    numTurns: resultEvt.num_turns ?? 0,
    durationMs: resultEvt.duration_ms ?? 0,
    toolCalls: totalToolCalls,
    pkMcpCalls,
    toolCounts,
    initCheck: initEvt
      ? {
          tools: initEvt.tools ?? [],
          mcpServers: initEvt.mcp_servers ?? [],
          plugins: initEvt.plugins ?? [],
          permissionDenials: resultEvt.permission_denials ?? [],
        }
      : null,
  };
}

function parseCliArgs(argv) {
  const getFlag = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const rawMaxBudget = Number(getFlag("--max-budget-usd", "35"));
  if (!Number.isFinite(rawMaxBudget) || rawMaxBudget <= 0) {
    throw new Error(`Invalid --max-budget-usd '${getFlag("--max-budget-usd", "")}' (expected positive number)`);
  }
  return {
    execute: argv.includes("--execute"),
    repo: getFlag("--repo", ""),
    sourceRoots: getFlag("--source-roots", "src,packages,scripts").split(",").map(s => s.trim()).filter(Boolean),
    tasksFile: getFlag("--tasks-file", ""),
    repeats: Number(getFlag("--repeats", "3")),
    runId: getFlag("--run-id", "run-1"),
    outDir: resolve(getFlag("--out-dir", resolve(ROOT_DIR, "reports/client-bench"))),
    model: getFlag("--model", "claude-sonnet-5-5"),
    toolMode: getFlag("--tool-mode", "inline"),
    maxBudgetUsd: rawMaxBudget,
    stripPaths: getFlag("--strip-paths", "").split(",").map(s => s.trim()).filter(Boolean),
    stripExtraMarkdown: argv.includes("--strip-extra-markdown"),
    keepTranscripts: argv.includes("--keep-transcripts"),
    seedRecordsDir: getFlag("--seed-records-dir", ""),
  };
}

function writeReportFiles(runDir, opts, mcpEnv, runRecords, stoppedEarly) {
  const report = {
    generatedAt: new Date().toISOString(),
    model: opts.model,
    toolMode: opts.toolMode,
    maxBudgetUsd: opts.maxBudgetUsd,
    stoppedEarly,
    envFlags: mcpEnv,
    totalRuns: runRecords.length,
    byArm: {
      without_pk_mcp: summarizeArmRuns(runRecords.filter(r => r.arm === "without_pk_mcp")),
      with_pk_mcp: summarizeArmRuns(runRecords.filter(r => r.arm === "with_pk_mcp")),
    },
    runs: runRecords,
  };
  writeFileSync(join(runDir, "mapping-and-metrics.json"), JSON.stringify(report, null, 2) + "\n");
  writeFileSync(join(runDir, "METRICS.md"), formatClientMetricsMarkdown(report));
  return report;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!opts.repo) {
    throw new Error("Missing --repo <path-to-target-repo> (default runs --dry-run with 0 model calls; pass --execute for opt-in live runs)");
  }
  if (!["inline", "search"].includes(opts.toolMode)) {
    throw new Error(`Invalid --tool-mode '${opts.toolMode}' (expected 'inline' or 'search')`);
  }
  const tasks = opts.tasksFile
    ? JSON.parse(readFileSync(resolve(opts.tasksFile), "utf8"))
    : DEFAULT_TASKS;
  const runDir = join(opts.outDir, opts.runId);
  if (opts.execute && existsSync(runDir)) {
    throw new Error(`Refusing to overwrite existing run output directory: ${runDir}`);
  }

  const mcpEnv = {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    ...(opts.toolMode === "inline" ? { ENABLE_TOOL_SEARCH: "false" } : {}),
  };
  const schedule = buildRunSchedule(tasks, opts.repeats);
  const scratchBase = mkdtempSync(join(tmpdir(), "pk-client-bench-"));

  try {
    const baselineDir = join(scratchBase, "baseline");
    const mcpDir = join(scratchBase, "mcp");
    const scratchOpts = {
      stripPaths: opts.stripPaths,
      stripExtraMarkdown: opts.stripExtraMarkdown,
      seedRecordsDir: opts.seedRecordsDir,
    };
    scrubAndSeedScratchCopy(resolve(opts.repo), baselineDir, opts.sourceRoots, scratchOpts);
    const seedStats = scrubAndSeedScratchCopy(resolve(opts.repo), mcpDir, opts.sourceRoots, scratchOpts);
    const mcpConfigPath = join(scratchBase, "mcp-config.json");
    writeFileSync(mcpConfigPath, JSON.stringify({
      mcpServers: {
        "project-context": { command: "node", args: [SERVER_DIST, "--project", mcpDir] },
      },
    }, null, 2) + "\n");

    const scratchVerify = await verifyMcpOnScratch(mcpDir, tasks[0].prompt, opts.stripPaths, Boolean(opts.seedRecordsDir));
    if (!scratchVerify.ok) {
      throw new Error(`Scratch pk-mcp verification failed: ${JSON.stringify(scratchVerify)}`);
    }

    if (!opts.execute) {
      console.log(JSON.stringify({
        mode: "dry-run",
        executedModelCalls: 0,
        model: opts.model,
        toolMode: opts.toolMode,
        maxBudgetUsd: opts.maxBudgetUsd,
        stripExtraMarkdown: opts.stripExtraMarkdown,
        seedRecordsDir: opts.seedRecordsDir ? resolve(opts.seedRecordsDir) : null,
        seedStats,
        mcpEnv,
        scheduledRuns: schedule.length,
        estimatedCostUsdRange: [Number((schedule.length * 0.03).toFixed(2)), Number((schedule.length * 0.08).toFixed(2))],
        scratchVerify,
      }, null, 2));
      return;
    }

    const claudeBin = resolveClaudeBinary();
    mkdirSync(join(runDir, "answers"), { recursive: true });
    const runRecords = [];
    let cumulativeCostUsd = 0;
    let stoppedEarly = false;

    for (const item of schedule) {
      if (item.firstInPair && cumulativeCostUsd >= opts.maxBudgetUsd) {
        stoppedEarly = true;
        console.error(`[budget-guard] Stopping before T${item.task} R${item.repeat}: spent \$${cumulativeCostUsd.toFixed(4)} >= cap \$${opts.maxBudgetUsd}`);
        break;
      }
      const taskObj = tasks.find(t => t.task === item.task) ?? tasks[item.task - 1];
      const answerId = randomBytes(6).toString("hex");
      const cwd = item.arm === "with_pk_mcp" ? mcpDir : baselineDir;
      console.error(`[${item.runIndex}/${schedule.length}] T${item.task} R${item.repeat} ${item.arm}...`);
      let telemetry;
      let status = "success";
      let retried = false;
      let errorMsg;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          telemetry = invokeClaudeRun({
            claudeBin,
            cwd,
            mcpConfigPath,
            mcpEnv,
            arm: item.arm,
            prompt: taskObj.prompt,
            model: opts.model,
            toolMode: opts.toolMode,
          });
          status = "success";
          break;
        } catch (err) {
          errorMsg = err instanceof Error ? err.message : String(err);
          status = "failed";
          if (attempt === 1) retried = true;
        }
      }
      cumulativeCostUsd += telemetry?.costUsd ?? 0;
      writeFileSync(join(runDir, "answers", `${answerId}.md`), formatBlindedAnswer(item.task, telemetry?.answer ?? ""));
      // Raw stream-json, kept outside answers/ so the blind judge never sees it.
      if (opts.keepTranscripts && telemetry?.rawOut) {
        mkdirSync(join(runDir, "transcripts"), { recursive: true });
        writeFileSync(join(runDir, "transcripts", `${answerId}.jsonl`), telemetry.rawOut);
      }
      runRecords.push({
        runIndex: item.runIndex,
        answerId,
        answerFile: `answers/${answerId}.md`,
        task: item.task,
        plainSearchFavored: Boolean(taskObj.plainSearchFavored),
        repeat: item.repeat,
        arm: item.arm,
        firstInPair: item.firstInPair,
        status,
        retried,
        ...(errorMsg && status !== "success" ? { error: errorMsg } : {}),
        pkMcpCalls: telemetry?.pkMcpCalls ?? 0,
        inputTokens: telemetry?.inputTokens ?? 0,
        cacheWriteTokens: telemetry?.cacheWriteTokens ?? 0,
        cacheReadTokens: telemetry?.cacheReadTokens ?? 0,
        outputTokens: telemetry?.outputTokens ?? 0,
        toolCalls: telemetry?.toolCalls ?? 0,
        numTurns: telemetry?.numTurns ?? 0,
        durationMs: telemetry?.durationMs ?? 0,
        costUsd: telemetry?.costUsd ?? 0,
        toolCounts: telemetry?.toolCounts ?? {},
        ...(telemetry?.initCheck ? { initCheck: telemetry.initCheck } : {}),
      });
      if (!item.firstInPair) {
        writeReportFiles(runDir, opts, mcpEnv, runRecords, false);
      }
    }

    const report = writeReportFiles(runDir, opts, mcpEnv, runRecords, stoppedEarly);
    console.log(formatClientMetricsMarkdown(report));
  } finally {
    rmSync(scratchBase, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

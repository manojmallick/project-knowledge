import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const LEAK_PATTERNS = [
  /\bwith_pk_mcp\b/i,
  /\bwithout_pk_mcp\b/i,
  /\bfirstInPair\b/,
  /\btotalInputTokens\b/,
  /\btotal_cost_usd\b/,
];

function resolveClaudeBinary() {
  if (process.env.CLAUDE_BIN) return process.env.CLAUDE_BIN;
  const localCandidate = join(homedir(), ".local/bin/claude");
  return existsSync(localCandidate) ? localCandidate : "claude";
}

/** Validate that blinded answer markdown files match Task header format and lack arm/metric leaks. */
export function parseBlindedAnswerFile(rawText, fileName) {
  const m = rawText.match(/^Task:\s*(\d+)\s*\r?\n\r?\n([\s\S]*)$/);
  if (!m) {
    throw new Error(`Invalid blinded answer format in ${fileName} (expected leading 'Task: <N>')`);
  }
  for (const pat of LEAK_PATTERNS) {
    if (pat.test(rawText)) {
      throw new Error(`Blinding leak detected in ${fileName}: matched ${pat}`);
    }
  }
  return {
    task: Number(m[1]),
    answerText: m[2].trim(),
  };
}

/** Extract strict JSON grade object from a blind judge response. */
export function parseJudgeResponse(rawOutput) {
  const candidates = [];
  const trimmed = String(rawOutput ?? "").trim();
  if (trimmed) candidates.push(trimmed);
  for (const match of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    candidates.push(match[1].trim());
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === "object" && [0, 1, 2].includes(parsed.score)) {
        return {
          score: parsed.score,
          passedChecks: Array.isArray(parsed.passedChecks) ? parsed.passedChecks.map(String) : [],
          missedChecks: Array.isArray(parsed.missedChecks) ? parsed.missedChecks.map(String) : [],
          notes: String(parsed.notes ?? "").trim(),
        };
      }
    } catch {
      // Try next JSON candidate
    }
  }
  throw new Error(`Unable to parse strict 0/1/2 JSON score from judge output: ${trimmed.slice(0, 200)}`);
}

function summarizeJoinedSlice(rows) {
  const n = rows.length;
  const sum = key => rows.reduce((acc, r) => acc + (r[key] ?? 0), 0);
  const full2 = rows.filter(r => r.score === 2).length;
  const part1 = rows.filter(r => r.score === 1).length;
  const zero0 = rows.filter(r => r.score === 0).length;
  const meanScore = n > 0 ? sum("score") / n : 0;
  const pkUsed = rows.filter(r => (r.pkMcpCalls ?? 0) > 0).length;
  return {
    runs: n,
    full2,
    part1,
    zero0,
    meanScore: Number(meanScore.toFixed(3)),
    pkUsed,
    totalInputTokens: sum("totalInputTokens"),
    outputTokens: sum("outputTokens"),
    toolCalls: sum("toolCalls"),
    costUsd: Number(sum("costUsd").toFixed(6)),
  };
}

function fmtDeltaPct(after, before) {
  if (!before) return "n/a";
  const pct = ((after - before) / before) * 100;
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

/** Join blinded scores with arm mapping and format per-arm, per-task, and V1-vs-V2 comparisons. */
export function buildJoinedScorecard(mappingReport, scoresReport, baselineJoined = null) {
  const scoreById = new Map((scoresReport.grades ?? []).map(g => [g.answerId, g]));
  const joinedRuns = (mappingReport.runs ?? []).map(r => {
    const grade = scoreById.get(r.answerId);
    const totalInput = (r.inputTokens ?? 0) + (r.cacheWriteTokens ?? 0) + (r.cacheReadTokens ?? 0);
    return {
      ...r,
      totalInputTokens: totalInput,
      score: grade?.score ?? null,
      passedChecks: grade?.passedChecks ?? [],
      missedChecks: grade?.missedChecks ?? [],
      judgeNotes: grade?.notes ?? "",
    };
  });

  const gradedOnly = joinedRuns.filter(r => r.score !== null);
  const withoutArm = summarizeJoinedSlice(gradedOnly.filter(r => r.arm === "without_pk_mcp"));
  const withArm = summarizeJoinedSlice(gradedOnly.filter(r => r.arm === "with_pk_mcp"));

  const taskIds = [...new Set(joinedRuns.map(r => r.task))].sort((a, b) => a - b);
  const byTask = {};
  for (const t of taskIds) {
    const tRows = gradedOnly.filter(r => r.task === t);
    byTask[String(t)] = {
      plainSearchFavored: Boolean(tRows[0]?.plainSearchFavored),
      without_pk_mcp: summarizeJoinedSlice(tRows.filter(r => r.arm === "without_pk_mcp")),
      with_pk_mcp: summarizeJoinedSlice(tRows.filter(r => r.arm === "with_pk_mcp")),
    };
  }

  const lines = [
    "# Blinded Real-Client Scorecard",
    "",
    `Model: \`${mappingReport.model}\` | Tool Mode: \`${mappingReport.toolMode}\` | Graded Runs: ${gradedOnly.length}/${joinedRuns.length}`,
    "",
    "## Overall Arm Comparison (Blinded Scores Joined After Grading)",
    "",
    "| Arm | Runs | `2/2` / `1/2` / `0/2` | Mean Score | `pk-mcp` Used | Total Input Tokens | Output Tokens | Tool Calls | Cost USD |",
    "| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| \`without_pk_mcp\` | ${withoutArm.runs} | ${withoutArm.full2} / ${withoutArm.part1} / ${withoutArm.zero0} | ${withoutArm.meanScore.toFixed(3)} | ${withoutArm.pkUsed}/${withoutArm.runs} | ${withoutArm.totalInputTokens.toLocaleString("en-US")} | ${withoutArm.outputTokens.toLocaleString("en-US")} | ${withoutArm.toolCalls} | \$${withoutArm.costUsd.toFixed(4)} |`,
    `| \`with_pk_mcp\` | ${withArm.runs} | ${withArm.full2} / ${withArm.part1} / ${withArm.zero0} | ${withArm.meanScore.toFixed(3)} | ${withArm.pkUsed}/${withArm.runs} | ${withArm.totalInputTokens.toLocaleString("en-US")} | ${withArm.outputTokens.toLocaleString("en-US")} | ${withArm.toolCalls} | \$${withArm.costUsd.toFixed(4)} |`,
    `| **Delta (\`with\` vs \`without\`)** | — | — | ${(withArm.meanScore - withoutArm.meanScore >= 0 ? "+" : "") + (withArm.meanScore - withoutArm.meanScore).toFixed(3)} | — | ${fmtDeltaPct(withArm.totalInputTokens, withoutArm.totalInputTokens)} | ${fmtDeltaPct(withArm.outputTokens, withoutArm.outputTokens)} | ${fmtDeltaPct(withArm.toolCalls, withoutArm.toolCalls)} | ${fmtDeltaPct(withArm.costUsd, withoutArm.costUsd)} |`,
    "",
    "## Per-Task Breakdown",
    "",
    "| Task | Category | `without` Mean (`2/1/0`) | `with` Mean (`2/1/0`) | `pk-mcp` Used | Input Tok Delta | Output Tok Delta | Tool Calls Delta |",
    "| ---: | --- | --- | --- | ---: | ---: | ---: | ---: |",
  ];

  for (const t of taskIds) {
    const entry = byTask[String(t)];
    const wo = entry.without_pk_mcp;
    const wi = entry.with_pk_mcp;
    const cat = entry.plainSearchFavored ? "plainSearchFavored" : "concept/cross-layer";
    lines.push(
      `| T${t} | ${cat} | ${wo.meanScore.toFixed(2)} (${wo.full2}/${wo.part1}/${wo.zero0}) | ${wi.meanScore.toFixed(2)} (${wi.full2}/${wi.part1}/${wi.zero0}) | ${wi.pkUsed}/${wi.runs} | ${fmtDeltaPct(wi.totalInputTokens, wo.totalInputTokens)} | ${fmtDeltaPct(wi.outputTokens, wo.outputTokens)} | ${fmtDeltaPct(wi.toolCalls, wo.toolCalls)} |`,
    );
  }

  if (baselineJoined?.byArm?.with_pk_mcp && baselineJoined?.byArm?.without_pk_mcp) {
    const bWo = baselineJoined.byArm.without_pk_mcp;
    const bWi = baselineJoined.byArm.with_pk_mcp;
    lines.push(
      "",
      "## V2 vs V1 Progress (With `pk-mcp` Arm)",
      "",
      `- **V1 (\`with_pk_mcp\` vs \`without_pk_mcp\`):** input ${fmtDeltaPct(bWi.totalInputTokens, bWo.totalInputTokens)}, tool calls ${fmtDeltaPct(bWi.toolCalls, bWo.toolCalls)}, mean score ${bWi.meanScore.toFixed(3)} vs ${bWo.meanScore.toFixed(3)}, adoption ${bWi.pkUsed}/${bWi.runs}`,
      `- **V2 (\`with_pk_mcp\` vs \`without_pk_mcp\`):** input ${fmtDeltaPct(withArm.totalInputTokens, withoutArm.totalInputTokens)}, tool calls ${fmtDeltaPct(withArm.toolCalls, withoutArm.toolCalls)}, mean score ${withArm.meanScore.toFixed(3)} vs ${withoutArm.meanScore.toFixed(3)}, adoption ${withArm.pkUsed}/${withArm.runs}`,
    );
  }

  return {
    joinedData: {
      generatedAt: new Date().toISOString(),
      model: mappingReport.model,
      toolMode: mappingReport.toolMode,
      byArm: { without_pk_mcp: withoutArm, with_pk_mcp: withArm },
      byTask,
      runs: joinedRuns,
    },
    markdown: lines.join("\n") + "\n",
  };
}

function invokeBlindJudge({ claudeBin, model, taskObj, answerText }) {
  const prompt = [
    "Grade the candidate answer strictly against the frozen rubric checks.",
    "Return ONLY valid JSON with keys: score (0, 1, or 2), passedChecks (string[]), missedChecks (string[]), notes (string).",
    "Scoring rule: 2 = all checks clearly & accurately met with no fabricated claims; 1 = core answer right with minor omission; 0 = missing core answer or fabricated facts/files.",
    "",
    `Question: ${taskObj.prompt}`,
    "",
    "Required Rubric Checks:",
    ...taskObj.checks.map((c, idx) => `${idx + 1}. ${c}`),
    "",
    "Candidate Answer:",
    answerText,
  ].join("\n");

  const rawOut = execFileSync(
    claudeBin,
    ["-p", prompt, "--model", model, "--output-format", "stream-json", "--verbose", "--tools", ""],
    { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 120_000 },
  );
  let resultEvt = null;
  for (const line of rawOut.split("\n")) {
    if (!line.trim()) continue;
    try {
      const evt = JSON.parse(line);
      if (evt.type === "result") resultEvt = evt;
    } catch {
      // Ignore non-JSON line
    }
  }
  if (!resultEvt || resultEvt.is_error) {
    throw new Error(`Judge invocation failed: ${resultEvt?.result ?? "missing result event"}`);
  }
  const parsed = parseJudgeResponse(resultEvt.result);
  return {
    ...parsed,
    costUsd: resultEvt.total_cost_usd ?? 0,
  };
}

function parseCliArgs(argv) {
  const getFlag = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  return {
    execute: argv.includes("--execute"),
    join: argv.includes("--join"),
    answersDir: getFlag("--answers-dir", ""),
    rubricPath: getFlag("--rubric", ""),
    outPath: getFlag("--out", ""),
    mappingPath: getFlag("--mapping", ""),
    scoresPath: getFlag("--scores", ""),
    baselineJoinPath: getFlag("--baseline-join", ""),
    outDir: getFlag("--out-dir", ""),
    model: getFlag("--model", "claude-sonnet-5-5"),
    maxBudgetUsd: Number(getFlag("--max-budget-usd", "5")),
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.join) {
    if (!opts.mappingPath || !opts.scoresPath) {
      throw new Error("--join requires --mapping <mapping-and-metrics.json> and --scores <blind-scores.json>");
    }
    const mappingReport = JSON.parse(readFileSync(resolve(opts.mappingPath), "utf8"));
    const scoresReport = JSON.parse(readFileSync(resolve(opts.scoresPath), "utf8"));
    const baseline = opts.baselineJoinPath ? JSON.parse(readFileSync(resolve(opts.baselineJoinPath), "utf8")) : null;
    const { joinedData, markdown } = buildJoinedScorecard(mappingReport, scoresReport, baseline);
    const targetDir = opts.outDir ? resolve(opts.outDir) : dirname(resolve(opts.mappingPath));
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, "joined-results.json"), JSON.stringify(joinedData, null, 2) + "\n");
    writeFileSync(join(targetDir, "SCORECARD.md"), markdown);
    console.log(markdown);
    return;
  }

  if (!opts.answersDir || !opts.rubricPath) {
    throw new Error("Usage: node bench/score-blind.mjs --answers-dir <dir> --rubric <rubric.json> [--execute --out <blind-scores.json> --max-budget-usd 5] | --join ...");
  }
  const answersDir = resolve(opts.answersDir);
  const rubric = JSON.parse(readFileSync(resolve(opts.rubricPath), "utf8"));
  const rubricByTask = new Map((Array.isArray(rubric) ? rubric : rubric.tasks ?? []).map(t => [Number(t.task), t]));
  const files = readdirSync(answersDir).filter(f => f.endsWith(".md")).sort();
  if (files.length === 0) throw new Error(`No .md answer files found in ${answersDir}`);

  const parsedAnswers = [];
  for (const fileName of files) {
    const parsed = parseBlindedAnswerFile(readFileSync(join(answersDir, fileName), "utf8"), fileName);
    const taskObj = rubricByTask.get(parsed.task);
    if (!taskObj || !Array.isArray(taskObj.checks) || taskObj.checks.length === 0) {
      throw new Error(`Missing rubric checks for task ${parsed.task} (referenced by ${fileName})`);
    }
    parsedAnswers.push({
      answerId: fileName.replace(/\.md$/, ""),
      task: parsed.task,
      answerText: parsed.answerText,
      taskObj,
    });
  }

  if (!opts.execute) {
    console.log(JSON.stringify({
      mode: "dry-run",
      executedModelCalls: 0,
      verifiedBlindedAnswers: parsedAnswers.length,
      tasksCovered: [...new Set(parsedAnswers.map(a => a.task))].sort((a, b) => a - b),
      maxBudgetUsd: opts.maxBudgetUsd,
      estimatedCostUsdRange: [Number((parsedAnswers.length * 0.005).toFixed(2)), Number((parsedAnswers.length * 0.015).toFixed(2))],
    }, null, 2));
    return;
  }

  if (!opts.outPath) throw new Error("--execute requires --out <blind-scores.json>");
  const claudeBin = resolveClaudeBinary();
  const grades = [];
  let spentUsd = 0;
  let stoppedEarly = false;
  for (const item of parsedAnswers) {
    if (spentUsd >= opts.maxBudgetUsd) {
      stoppedEarly = true;
      break;
    }
    const g = invokeBlindJudge({
      claudeBin,
      model: opts.model,
      taskObj: item.taskObj,
      answerText: item.answerText,
    });
    spentUsd += g.costUsd ?? 0;
    grades.push({
      answerId: item.answerId,
      task: item.task,
      score: g.score,
      passedChecks: g.passedChecks,
      missedChecks: g.missedChecks,
      notes: g.notes,
      costUsd: g.costUsd,
    });
  }
  const outReport = {
    generatedAt: new Date().toISOString(),
    judgeModel: opts.model,
    gradedCount: grades.length,
    totalAnswers: parsedAnswers.length,
    stoppedEarly,
    totalJudgeCostUsd: Number(spentUsd.toFixed(6)),
    grades,
  };
  const resolvedOut = resolve(opts.outPath);
  mkdirSync(dirname(resolvedOut), { recursive: true });
  writeFileSync(resolvedOut, JSON.stringify(outReport, null, 2) + "\n");
  console.log(JSON.stringify({ gradedCount: grades.length, totalJudgeCostUsd: outReport.totalJudgeCostUsd, stoppedEarly, outPath: resolvedOut }, null, 2));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

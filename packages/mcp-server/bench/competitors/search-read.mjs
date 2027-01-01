import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { getFileAst } from "../../dist/ast.js";

const COMP_DIR = dirname(fileURLToPath(import.meta.url));
const BENCH_DIR = resolve(COMP_DIR, "..");
const WORK_DIR = process.env.BENCH_WORK_DIR || "/tmp/mcp-ext-bench";
const OUT_BASE = process.env.BENCH_COMP_OUT || "/tmp/bench-competitors";

const STOPWORDS = new Set([
  "how", "does", "do", "where", "what", "when", "which", "why", "who", "is", "are",
  "the", "and", "or", "in", "for", "of", "to", "a", "an", "work", "works",
  "implemented", "defined", "middleware", "class", "classes", "function", "functions",
  "method", "methods", "application", "module", "file", "calls", "call", "uses", "use",
]);

function collectFiles(repoDir, cfg) {
  const results = [];
  const exts = new Set(cfg.extensions);
  const walk = dir => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "target" || ent.name === "vendor") continue;
      const full = join(dir, ent.name);
      if (lstatSync(full).isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && exts.has(extname(ent.name).toLowerCase())) {
        const rel = relative(repoDir, full).replace(/\\/g, "/");
        if (cfg.excludePatterns.some(p => rel.includes(p))) continue;
        results.push(rel);
      }
    }
  };
  for (const r of cfg.sourceRoots) {
    const startDir = resolve(repoDir, r);
    if (existsSync(startDir)) walk(startDir);
  }
  return results.sort();
}

function extractQueryTerms(query) {
  const pathHints = (query.match(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]*/g) ?? []).map(p => p.replace(/[?.,:;]+$/, ""));
  const words = query.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  const terms = [];
  const seen = new Set();
  for (const w of words) {
    if (w.length < 2 || STOPWORDS.has(w.toLowerCase())) continue;
    if (!seen.has(w)) { seen.add(w); terms.push(w); }
  }
  return { terms, pathHints };
}

function defMatchScore(lineText, term) {
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b(?:export\\s+)?(?:async\\s+)?(?:class|interface|type|function|def|func|struct|trait|enum|impl)\\b[^\\n]*\\b${esc}\\b`).test(lineText)) return 10;
  if (new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:fn|struct|enum|trait|impl)\\b[^\\n]*\\b${esc}\\b`).test(lineText)) return 10;
  if (new RegExp(`\\b${esc}\\b`).test(lineText)) return 3;
  if (lineText.toLowerCase().includes(term.toLowerCase())) return 1;
  return 0;
}

export async function runSuite(specPath, outPath, label) {
  const REPOS = JSON.parse(readFileSync(specPath, "utf8")).repos;
  const out = [];
  for (const cfg of REPOS) {
    const repoDir = resolve(WORK_DIR, cfg.id);
    const files = collectFiles(repoDir, cfg);
    for (const c of cfg.cases) {
      const t0 = performance.now();
      const { terms, pathHints } = extractQueryTerms(c.args.query);
      const hits = [];
      for (const rel of files) {
        const abs = join(repoDir, rel);
        if (statSync(abs).size > 1024 * 1024) continue;
        const lines = readFileSync(abs, "utf8").split(/\r?\n/);
        const relLower = rel.toLowerCase();
        const matchedTerms = new Set();
        let bestLine = 1;
        let bestLineScore = 0;
        let fileScore = 0;
        for (const h of pathHints) if (relLower.includes(h.toLowerCase())) fileScore += 8;
        for (const t of terms) if (relLower.includes(t.toLowerCase())) { fileScore += 3; matchedTerms.add(t.toLowerCase()); }
        for (let i = 0; i < lines.length; i++) {
          const ln = lines[i];
          let ls = 0;
          for (const t of terms) {
            const s = defMatchScore(ln, t);
            if (s > 0) { ls += s; matchedTerms.add(t.toLowerCase()); }
          }
          if (ls > bestLineScore) { bestLineScore = ls; bestLine = i + 1; }
        }
        if (matchedTerms.size > 0 || fileScore > 0) {
          hits.push({ rel, abs, lines, bestLine, score: matchedTerms.size * 10 + bestLineScore + fileScore });
        }
      }
      hits.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
      const snippets = [];
      const gotSyms = new Set();
      const gotPaths = [];
      for (const h of hits.slice(0, 3)) {
        const start = Math.max(1, h.bestLine - 10);
        const end = Math.min(h.lines.length, start + 59);
        const slice = h.lines.slice(start - 1, end).join("\n");
        snippets.push({ path: h.rel, start, end, text: slice });
        gotPaths.push(h.rel);
        const ast = await getFileAst(h.abs, h.rel);
        for (const sym of ast.symbols) {
          if (sym.start <= end && sym.end >= start) gotSyms.add(sym.symbol);
        }
      }
      const payload = JSON.stringify({ snippets });
      const outTok = Math.ceil(Buffer.byteLength(payload, "utf8") / 4);
      const ms = Number((performance.now() - t0).toFixed(1));
      const expectedSyms = c.expectAnySymbol ?? [];
      const expectedSubs = c.expectAnyPathSubstring ?? [];
      const matchedSyms = expectedSyms.filter(s => gotSyms.has(s));
      const matchedPaths = expectedSubs.filter(sub => gotPaths.some(p => p.includes(sub)));
      const totalReq = expectedSyms.length + expectedSubs.length;
      const matchedCount = matchedSyms.length + matchedPaths.length;
      const status = matchedCount === 0 ? "fail" : matchedCount === totalReq ? "full" : "partial";
      out.push({ repo: cfg.id, id: c.id, kind: c.kind ?? "set1", status, outTok, ms, matchedCount, totalReq, gotPaths, missedSyms: expectedSyms.filter(s => !gotSyms.has(s)), missedPaths: expectedSubs.filter(sub => !gotPaths.some(p => p.includes(sub))) });
    }
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(out, null, 2));
  console.log(`${label} => FULL: ${out.filter(x => x.status === "full").length} PARTIAL: ${out.filter(x => x.status === "partial").length} FAIL: ${out.filter(x => x.status === "fail").length} AVG_TOK: ${Math.round(out.reduce((s, x) => s + x.outTok, 0) / out.length)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runSuite(resolve(BENCH_DIR, "external-repos.json"), resolve(OUT_BASE, "results_set1_after/search_read.json"), "Search+Read SET1-AFTER");
  await runSuite(resolve(BENCH_DIR, "external-set2.json"), resolve(OUT_BASE, "results_set2/search_read.json"), "Search+Read SET2");
}

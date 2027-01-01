import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { getFileAst } from "../../dist/ast.js";

const COMP_DIR = dirname(fileURLToPath(import.meta.url));
const BENCH_DIR = resolve(COMP_DIR, "..");
const WORK_DIR = process.env.BENCH_WORK_DIR || "/tmp/mcp-ext-bench";
const OUT_BASE = process.env.BENCH_COMP_OUT || "/tmp/bench-competitors";
const VEC_DIR = process.env.CC_VEC_DIR || resolve(OUT_BASE, "cc-vecs");
const CC_CORE_ENTRY = process.env.CC_CORE_ENTRY || "/tmp/bench-competitors/cc-mcp/node_modules/@zilliz/claude-context-core/dist/index.js";

process.env.EMBEDDING_BATCH_SIZE = process.env.EMBEDDING_BATCH_SIZE || "32";
const require = createRequire(import.meta.url);

function collectFiles(repoDir, cfg) {
  const results = [];
  const exts = new Set(cfg.extensions);
  const walk = dir => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith(".") || ["node_modules", "target", "vendor"].includes(ent.name)) continue;
      const full = join(dir, ent.name);
      if (lstatSync(full).isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && exts.has(extname(ent.name).toLowerCase())) {
        const rel = relative(repoDir, full).replace(/\\/g, "/");
        if (cfg.excludePatterns.some(p => rel.includes(p))) continue;
        results.push(full);
      }
    }
  };
  for (const r of cfg.sourceRoots) {
    const startDir = resolve(repoDir, r);
    if (existsSync(startDir)) walk(startDir);
  }
  return results.sort();
}

function truncateContent(content, maxLength = 5000) {
  if (content.length <= maxLength) return content;
  return content.slice(0, maxLength) + "\n... [truncated]";
}

class MemoryHybridVectorDB {
  constructor() { this.cols = new Map(); }
  async createCollection(name) { this.cols.set(name, []); }
  async createHybridCollection(name) { this.cols.set(name, []); }
  async dropCollection(name) { this.cols.delete(name); }
  async hasCollection(name) { return this.cols.has(name); }
  async listCollections() { return [...this.cols.keys()]; }
  async insert(name, docs) { this.cols.get(name).push(...docs); }
  async insertHybrid(name, docs) { this.cols.get(name).push(...docs); }
  async delete(name, ids) {
    const set = new Set(ids);
    this.cols.set(name, (this.cols.get(name) ?? []).filter(d => !set.has(d.id)));
  }
  async query(name, _f, _fields, limit = 10) {
    return (this.cols.get(name) ?? []).slice(0, limit).map(d => ({ id: d.id, relativePath: d.relativePath }));
  }
  async getCollectionDescription() { return ""; }
  async checkCollectionLimit() { return true; }
  async getCollectionRowCount(name) { return (this.cols.get(name) ?? []).length; }
  cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  }
  sparseScore(query, text) {
    const qToks = new Set((query.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter(t => t.length >= 2));
    if (qToks.size === 0) return 0;
    const low = text.toLowerCase();
    let hits = 0;
    for (const t of qToks) {
      if (low.includes(t)) hits++;
    }
    return hits / qToks.size;
  }
  async search(name, vec, opts = {}) {
    const docs = this.cols.get(name) ?? [];
    const scored = docs.map(d => ({ document: d, score: this.cosine(vec, d.vector) }));
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, opts.topK ?? 10);
  }
  async hybridSearch(name, reqs, opts = {}) {
    const docs = this.cols.get(name) ?? [];
    const denseReq = reqs.find(r => r.anns_field === "vector");
    const sparseReq = reqs.find(r => r.anns_field === "sparse_vector");
    const limit = opts.limit ?? 10;
    const k = opts.rerank?.params?.k ?? 100;
    const denseRanked = docs.map((d, idx) => ({ idx, s: this.cosine(denseReq.data, d.vector) })).sort((a, b) => b.s - a.s);
    const sparseRanked = docs.map((d, idx) => ({ idx, s: this.sparseScore(sparseReq.data, d.content + "\n" + d.relativePath) })).sort((a, b) => b.s - a.s);
    const rrf = new Map();
    denseRanked.forEach((x, r) => rrf.set(x.idx, (rrf.get(x.idx) ?? 0) + 1 / (k + r + 1)));
    sparseRanked.forEach((x, r) => { if (x.s > 0) rrf.set(x.idx, (rrf.get(x.idx) ?? 0) + 1 / (k + r + 1)); });
    return [...rrf.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([idx, score]) => ({ document: docs[idx], score }));
  }
}

async function evalCases(ctx, cfg, repoDir, cases, stats) {
  const out = [];
  for (const c of cases) {
    const t0 = performance.now();
    const res = await ctx.semanticSearch(repoDir, c.args.query, 10, 0.3);
    const searchMs = Number((performance.now() - t0).toFixed(1));
    const formatted = res.map((r, i) => {
      const loc = `${r.relativePath}:${r.startLine}-${r.endLine}`;
      const body = truncateContent(r.content, 5000);
      return `${i + 1}. Code snippet (${r.language}) [${cfg.id}]\n   Location: ${loc}\n   Rank: ${i + 1}\n   Context: \n\`\`\`${r.language}\n${body}\n\`\`\`\n`;
    }).join("\n");
    const msgText = `Found ${res.length} results for query: "${c.args.query}" in codebase '${repoDir}'\n\n${formatted}`;
    const outTok = Math.ceil(Buffer.byteLength(msgText, "utf8") / 4);

    const gotSyms = new Set();
    const gotPaths = [];
    for (const r of res) {
      gotPaths.push(r.relativePath);
      try {
        const ast = await getFileAst(join(repoDir, r.relativePath), r.relativePath);
        for (const sym of ast.symbols) {
          if (sym.start <= r.endLine && sym.end >= r.startLine) gotSyms.add(sym.symbol);
        }
      } catch {}
    }

    const expectedSyms = c.expectAnySymbol ?? [];
    const expectedSubs = c.expectAnyPathSubstring ?? [];
    const matchedSyms = expectedSyms.filter(s => gotSyms.has(s));
    const matchedPaths = expectedSubs.filter(sub => gotPaths.some(p => p.includes(sub)));
    const totalReq = expectedSyms.length + expectedSubs.length;
    const matchedCount = matchedSyms.length + matchedPaths.length;
    const status = matchedCount === 0 ? "fail" : matchedCount === totalReq ? "full" : "partial";
    out.push({
      repo: cfg.id, id: c.id, kind: c.kind ?? "set1", status, outTok, ms: searchMs,
      indexMs: stats.indexMs, indexedFiles: stats.indexedFiles, totalChunks: stats.totalChunks,
      matchedCount, totalReq, matchedSyms, missedSyms: expectedSyms.filter(s => !gotSyms.has(s)),
      matchedPaths, missedPaths: expectedSubs.filter(sub => !gotPaths.some(p => p.includes(sub))),
    });
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log = () => {};
  console.warn = () => {};
  const core = require(CC_CORE_ENTRY);
  const emb = new core.OllamaEmbedding({
    model: process.env.OLLAMA_MODEL || "nomic-embed-text",
    host: process.env.OLLAMA_HOST || "http://127.0.0.1:11434",
  });
  const SET1 = JSON.parse(readFileSync(resolve(BENCH_DIR, "external-repos.json"), "utf8")).repos;
  const SET2 = JSON.parse(readFileSync(resolve(BENCH_DIR, "external-set2.json"), "utf8")).repos;
  const set2ByRepo = new Map(SET2.map(r => [r.id, r]));

  mkdirSync(VEC_DIR, { recursive: true });
  const set1Rows = [];
  const set2Rows = [];
  for (const cfg of SET1) {
    const repoDir = resolve(WORK_DIR, cfg.id);
    const vecPath = resolve(VEC_DIR, `${cfg.id}.json`);
    const vdb = new MemoryHybridVectorDB();
    const ctx = new core.Context({
      embedding: emb,
      vectorDatabase: vdb,
      codeSplitter: new core.AstCodeSplitter(2500, 300),
    });
    const colName = ctx.getCollectionName(repoDir);
    let stats;
    if (existsSync(vecPath)) {
      const cached = JSON.parse(readFileSync(vecPath, "utf8"));
      await vdb.createHybridCollection(colName);
      await vdb.insertHybrid(colName, cached.docs);
      stats = { indexedFiles: cached.indexedFiles, totalChunks: cached.totalChunks, indexMs: cached.indexMs };
    } else {
      const catalogAbs = collectFiles(repoDir, cfg);
      ctx.getCodeFiles = async () => catalogAbs;
      const idx0 = performance.now();
      const st = await ctx.indexCodebase(repoDir, undefined, true);
      const indexMs = Number((performance.now() - idx0).toFixed(1));
      stats = { indexedFiles: st.indexedFiles, totalChunks: st.totalChunks, indexMs };
      const docs = vdb.cols.get(colName) ?? [];
      writeFileSync(vecPath, JSON.stringify({ ...stats, docs }));
    }
    set1Rows.push(...await evalCases(ctx, cfg, repoDir, cfg.cases, stats));
    const s2 = set2ByRepo.get(cfg.id);
    if (s2) set2Rows.push(...await evalCases(ctx, cfg, repoDir, s2.cases, stats));
  }
  mkdirSync(resolve(OUT_BASE, "results_set1_after"), { recursive: true });
  mkdirSync(resolve(OUT_BASE, "results_set2"), { recursive: true });
  writeFileSync(resolve(OUT_BASE, "results_set1_after/claude_context.json"), JSON.stringify(set1Rows, null, 2));
  writeFileSync(resolve(OUT_BASE, "results_set2/claude_context.json"), JSON.stringify(set2Rows, null, 2));
}

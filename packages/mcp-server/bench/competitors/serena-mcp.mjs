import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { getFileAst } from "../../dist/ast.js";

const COMP_DIR = dirname(fileURLToPath(import.meta.url));
const BENCH_DIR = resolve(COMP_DIR, "..");
const WORK_DIR = process.env.BENCH_WORK_DIR || "/tmp/mcp-ext-bench";
const OUT_BASE = process.env.BENCH_COMP_OUT || "/tmp/bench-competitors";
const SERENA_BIN = process.env.SERENA_BIN || "/tmp/bench-competitors/serena-venv/bin/serena";

const STOPWORDS = new Set([
  "how", "does", "do", "where", "what", "when", "which", "why", "who", "is", "are",
  "the", "and", "or", "in", "for", "of", "to", "a", "an", "work", "works",
  "implemented", "defined", "middleware", "class", "classes", "function", "functions",
  "method", "methods", "application", "module", "file", "calls", "call", "uses", "use",
]);

function extractTerms(query) {
  const pathHints = (query.match(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]*/g) ?? []).map(p => p.replace(/[?.,:;]+$/, "").replace(/\/$/, ""));
  const words = query.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  const terms = [], seen = new Set();
  for (const w of words) {
    if (w.length < 2 || STOPWORDS.has(w.toLowerCase())) continue;
    if (!seen.has(w)) { seen.add(w); terms.push(w); }
  }
  terms.sort((a, b) => (/[A-Z_]/.test(a) ? 0 : 1) - (/[A-Z_]/.test(b) ? 0 : 1));
  return { terms, pathHints };
}

class SerenaClient {
  constructor(repoDir) {
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:${process.env.HOME ?? ""}/go/bin:${process.env.HOME ?? ""}/.cargo/bin:${process.env.PATH ?? ""}`,
    };
    this.child = spawn(SERENA_BIN, [
      "start-mcp-server", "--project", repoDir, "--context", "ide",
      "--agent-interface", "tools", "--enable-web-dashboard", "false",
      "--open-web-dashboard", "false", "--log-level", "WARNING",
    ], { stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.stderr = "";
    this.nextId = 1;
    this.pending = new Map();
    this.child.stderr.on("data", d => { this.stderr += d.toString(); });
    this.child.stdout.on("data", d => {
      this.buf += d.toString();
      const lines = this.buf.split("\n");
      this.buf = lines.pop() ?? "";
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const m = JSON.parse(l);
          if (m.id !== undefined && this.pending.has(m.id)) {
            const { res, timer } = this.pending.get(m.id);
            clearTimeout(timer);
            this.pending.delete(m.id);
            res(m);
          }
        } catch {}
      }
    });
  }
  req(method, params = {}, timeoutMs = 120000) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`Timeout waiting for ${method}: ${this.stderr.slice(-300)}`));
        }
      }, timeoutMs);
      this.pending.set(id, { res, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init() {
    await this.req("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "bench", version: "1" } });
    this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }
  async callTool(name, args) {
    const t0 = performance.now();
    const msg = await this.req("tools/call", { name, arguments: args });
    const ms = performance.now() - t0;
    const text = msg.result?.content?.[0]?.text ?? "";
    const isError = Boolean(msg.result?.isError || msg.error);
    return { ms, text, isError, bytes: Buffer.byteLength(text, "utf8") };
  }
  close() {
    try { this.child.stdin.end(); this.child.kill(); } catch {}
  }
}

function addNamePathSegments(np, gotSyms) {
  for (const rawSeg of String(np ?? "").split("/")) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    gotSyms.add(seg);
    const base = seg.replace(/\[\d+\]$/, "");
    if (base) gotSyms.add(base);
  }
}

function collectSymbolLeavesFromFind(arr, allowedPath, gotPaths, gotSyms) {
  for (const item of arr) {
    const rp = item.relative_path;
    if (!allowedPath(rp)) continue;
    gotPaths.add(rp);
    addNamePathSegments(item.name_path, gotSyms);
    for (const child of item.children ?? []) {
      addNamePathSegments(child.name_path, gotSyms);
    }
  }
}

async function collectRefs(refsObj, allowedPath, repoDir, gotPaths, gotSyms) {
  for (const [rp, byKind] of Object.entries(refsObj)) {
    if (!allowedPath(rp) || typeof byKind !== "object" || !byKind) continue;
    for (const [kind, items] of Object.entries(byKind)) {
      if (!Array.isArray(items)) continue;
      const isFileWrapper = ["File", "Module", "Package", "Namespace"].includes(kind);
      for (const item of items) {
        if (!isFileWrapper) {
          gotPaths.add(rp);
          addNamePathSegments(item.name_path, gotSyms);
          const snippet = String(item.content_around_reference ?? "");
          const bl = item.body_location;
          if (bl && typeof bl.start_line === "number") {
            try {
              const ast = await getFileAst(join(repoDir, rp), rp);
              for (const sym of ast.symbols) {
                if (sym.start <= bl.end_line + 1 && sym.end >= bl.start_line + 1 && snippet.includes(sym.symbol)) {
                  gotSyms.add(sym.symbol);
                }
              }
            } catch {}
          }
        }
      }
    }
  }
}

export async function runSuite(specPath, outPath, label) {
  const REPOS = JSON.parse(readFileSync(specPath, "utf8")).repos;
  const results = [];
  for (const cfg of REPOS) {
    const repoDir = resolve(WORK_DIR, cfg.id);
    const client = new SerenaClient(repoDir);
    let initOk = true;
    try { await client.init(); } catch { initOk = false; }

    const roots = cfg.sourceRoots.map(r => r === "." ? "" : r.replace(/\/$/, "") + "/");
    const allowedPath = p => {
      if (!p) return false;
      const norm = p.replace(/\\/g, "/");
      if (cfg.excludePatterns.some(pat => norm.includes(pat))) return false;
      return roots.includes("") || roots.some(r => norm.startsWith(r));
    };

    for (const c of cfg.cases) {
      const t0 = performance.now();
      let totalBytes = 0, calls = 0, errorMsg = null;
      const gotSyms = new Set(), gotPaths = new Set();

      if (!initOk) {
        errorMsg = "Serena MCP failed to initialize";
      } else if (c.kind === "caller") {
        const target = c.targetSymbol;
        const fRes = await client.callTool("find_symbol", { name_path_pattern: target, include_body: false, max_answer_chars: 12000 });
        calls++; totalBytes += fRes.bytes;
        if (fRes.isError && /language server|not installed/i.test(fRes.text)) {
          errorMsg = fRes.text.split("\n")[0];
        } else if (fRes.text.startsWith("[")) {
          try {
            const defs = JSON.parse(fRes.text).filter(d => allowedPath(d.relative_path));
            defs.sort((a, b) => (a.relative_path.endsWith("index.ts") ? 1 : 0) - (b.relative_path.endsWith("index.ts") ? 1 : 0));
            for (const def of defs.slice(0, 2)) {
              const rRes = await client.callTool("find_referencing_symbols", {
                name_path: def.name_path,
                relative_path: def.relative_path,
                max_answer_chars: 24000,
              });
              calls++; totalBytes += rRes.bytes;
              if (rRes.text.startsWith("{")) {
                await collectRefs(JSON.parse(rRes.text), allowedPath, repoDir, gotPaths, gotSyms);
              }
            }
          } catch {}
        }
        if (!errorMsg && gotPaths.size === 0 && target) {
          const pRes = await client.callTool("search_for_pattern", {
            substring_pattern: `\\b${target}\\b`,
            max_answer_chars: 12000,
            context_lines_before: 10,
            context_lines_after: 10,
          });
          calls++; totalBytes += pRes.bytes;
          if (!pRes.isError && pRes.text.startsWith("{")) {
            try {
              const byFile = JSON.parse(pRes.text);
              for (const rp of Object.keys(byFile)) {
                if (!allowedPath(rp)) continue;
                gotPaths.add(rp);
                const snippet = Array.isArray(byFile[rp]) ? byFile[rp].join("\n") : String(byFile[rp]);
                try {
                  const ast = await getFileAst(join(repoDir, rp), rp);
                  for (const sym of ast.symbols) {
                    if (sym.symbol !== target && snippet.includes(sym.symbol)) gotSyms.add(sym.symbol);
                  }
                } catch {}
              }
            } catch {}
          }
        }
      } else {
        const { terms, pathHints } = extractTerms(c.args.query);
        const relHint = pathHints[0];
        const queried = terms.slice(0, 4);
        for (const term of queried) {
          if (totalBytes > 48000) break;
          const args = { name_path_pattern: term, include_body: true, max_answer_chars: 12000 };
          if (relHint) args.relative_path = relHint;
          let r = await client.callTool("find_symbol", args);
          calls++; totalBytes += r.bytes;
          if (r.isError) {
            if (/language server manager is not initialized|not installed/i.test(r.text)) {
              errorMsg = r.text.split("\n")[0];
              break;
            }
            continue;
          }
          if (!r.text.startsWith("[") && /too long|max_answer_chars/i.test(r.text)) {
            const oArgs = { name_path_pattern: term, include_body: false, depth: 1, max_answer_chars: 12000 };
            if (relHint) oArgs.relative_path = relHint;
            r = await client.callTool("find_symbol", oArgs);
            calls++; totalBytes += r.bytes;
          }
          if (r.text.startsWith("[")) {
            try { collectSymbolLeavesFromFind(JSON.parse(r.text), allowedPath, gotPaths, gotSyms); } catch {}
          }
        }
        if (!errorMsg && gotPaths.size === 0 && queried.length > 0) {
          const pat = queried.join("|");
          const args = { substring_pattern: pat, max_answer_chars: 12000, context_lines_before: 2, context_lines_after: 20 };
          if (relHint) args.relative_path = relHint;
          const r = await client.callTool("search_for_pattern", args);
          calls++; totalBytes += r.bytes;
          if (!r.isError && r.text.startsWith("{")) {
            try {
              const byFile = JSON.parse(r.text);
              for (const rp of Object.keys(byFile)) {
                if (!allowedPath(rp)) continue;
                gotPaths.add(rp);
                const snippet = Array.isArray(byFile[rp]) ? byFile[rp].join("\n") : String(byFile[rp]);
                try {
                  const ast = await getFileAst(join(repoDir, rp), rp);
                  for (const sym of ast.symbols) {
                    if (snippet.includes(sym.symbol)) gotSyms.add(sym.symbol);
                  }
                } catch {}
              }
            } catch {}
          }
        }
      }

      const ms = Number((performance.now() - t0).toFixed(1));
      const outTok = Math.ceil(totalBytes / 4);
      const expectedSyms = c.expectAnySymbol ?? [];
      const expectedSubs = c.expectAnyPathSubstring ?? [];
      const matchedSyms = expectedSyms.filter(s => gotSyms.has(s));
      const matchedPaths = expectedSubs.filter(sub => [...gotPaths].some(p => p.includes(sub)));
      const totalReq = expectedSyms.length + expectedSubs.length;
      const matchedCount = matchedSyms.length + matchedPaths.length;
      const status = errorMsg ? "fail" : matchedCount === 0 ? "fail" : matchedCount === totalReq ? "full" : "partial";
      results.push({
        repo: cfg.id, id: c.id, kind: c.kind ?? "set1", status, outTok, ms, calls, errorMsg,
        matchedCount, totalReq,
        matchedSyms, missedSyms: expectedSyms.filter(s => !gotSyms.has(s)),
        matchedPaths, missedPaths: expectedSubs.filter(sub => ![...gotPaths].some(p => p.includes(sub))),
      });
    }
    client.close();
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(results, null, 2));
  const full = results.filter(x => x.status === "full").length;
  const part = results.filter(x => x.status === "partial").length;
  const fail = results.filter(x => x.status === "fail").length;
  console.log(`${label} TOTAL => ${full} full / ${part} partial / ${fail} fail | avgTok=${Math.round(results.reduce((s, x) => s + x.outTok, 0) / results.length)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runSuite(resolve(BENCH_DIR, "external-repos.json"), resolve(OUT_BASE, "results_set1_after/serena_complete_24.json"), "SERENA-SET1-AFTER");
  await runSuite(resolve(BENCH_DIR, "external-set2.json"), resolve(OUT_BASE, "results_set2/serena.json"), "SERENA-SET2");
  await runSuite(resolve(BENCH_DIR, "external-set3.json"), resolve(OUT_BASE, "results_set3/serena.json"), "SERENA-SET3");
}

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { evaluateCaseExpectations } from "../external.mjs";

const COMP_DIR = dirname(fileURLToPath(import.meta.url));
const BENCH_DIR = resolve(COMP_DIR, "..");
const PKG_DIR = resolve(BENCH_DIR, "..");
const SERVER_DIST = resolve(PKG_DIR, "dist/index.js");
const WORK_DIR = process.env.BENCH_WORK_DIR || "/tmp/mcp-ext-bench";
const OUT_PATH = process.env.BENCH_OUT_PATH || "/tmp/bench-competitors/results_set2/pk_mcp.json";
const SET2_PATH = resolve(BENCH_DIR, "external-set2.json");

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
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rej(new Error(`Timeout waiting for ${method}: ${this.stderr}`));
        }
      }, 30000);
      timer.unref?.();
    });
  }
  async init() {
    await this.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "set2", version: "1.0" } });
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

const SET2 = JSON.parse(readFileSync(SET2_PATH, "utf8")).repos;
const rows = [];
for (const cfg of SET2) {
  const repoDir = resolve(WORK_DIR, cfg.id);
  const client = new McpClient(repoDir);
  await client.init();
  for (const c of cfg.cases) {
    const r = await client.callTool("get_project_context", c.args);
    const outTok = Math.ceil(Buffer.byteLength(r.text, "utf8") / 4);
    const evalRes = r.isError || !r.parsed
      ? { passed: false, matchStatus: "fail", reason: r.text, matchedExpected: [], missedExpected: [...(c.expectAnySymbol ?? []), ...(c.expectAnyPathSubstring ?? [])], gotSymbols: [], gotPaths: [] }
      : evaluateCaseExpectations(c, r.parsed);
    rows.push({
      repo: cfg.id, id: c.id, kind: c.kind, status: evalRes.matchStatus,
      outTok, ms: Number(r.ms.toFixed(1)),
      matchedExpected: evalRes.matchedExpected,
      missedExpected: evalRes.missedExpected,
      gotSymbols: evalRes.gotSymbols,
      gotPaths: evalRes.gotPaths,
    });
  }
  client.close();
}

mkdirSync(dirname(OUT_PATH), { recursive: true });
writeFileSync(OUT_PATH, JSON.stringify(rows, null, 2));
const f = rows.filter(x => x.status === "full").length;
const p = rows.filter(x => x.status === "partial").length;
const x = rows.filter(x => x.status === "fail").length;
console.log(`PK-MCP SET2 => ${f} full / ${p} partial / ${x} fail | avgTok=${Math.round(rows.reduce((s, r) => s + r.outTok, 0) / rows.length)}`);
process.exit(0);

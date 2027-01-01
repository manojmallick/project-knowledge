// Indexing must never freeze or crash the server, whatever a grammar does with a file.
// Runs in its own process: grammar failure counts are process-wide.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIST = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const TIME_LIMIT_MS = 60_000;

function writeProject(files, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-robust-"));
  const all = { "PROJECT.md": "# P\n", "knowledge-project.json": JSON.stringify({ codeFiles: Object.keys(files) }), ...files, ...extra };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

/** One long-lived server; every call must answer before the shared deadline or the test fails. */
function startServer(projectDir) {
  const child = spawn("node", [SERVER_DIST, "--project", projectDir], { stdio: ["pipe", "pipe", "pipe"] });
  const waiting = new Map();
  let buffer = "";
  let nextId = 1;
  let dead = null;
  child.stdout.on("data", chunk => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines.filter(l => l.trim())) {
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.resolve(msg.result);
      waiting.delete(msg.id);
    }
  });
  child.on("exit", (code, signal) => {
    dead = `server exited (code=${code} signal=${signal})`;
    for (const w of waiting.values()) w.reject(new Error(dead));
  });
  const deadline = Date.now() + TIME_LIMIT_MS;
  const request = (method, params) => new Promise((res, rej) => {
    if (dead) return rej(new Error(dead));
    const id = nextId++;
    const timer = setTimeout(() => rej(new Error(`no answer to ${method} within ${TIME_LIMIT_MS} ms: server is frozen`)), Math.max(1, deadline - Date.now()));
    waiting.set(id, { resolve: v => { clearTimeout(timer); res(v); }, reject: e => { clearTimeout(timer); rej(e); } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  return {
    init: () => request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "robust", version: "1" } }),
    call: async (name, args) => {
      const result = await request("tools/call", { name, arguments: args });
      const text = result.content[0].text;
      return { isError: Boolean(result.isError), text, json: result.isError ? null : JSON.parse(text) };
    },
    stop: () => child.kill("SIGKILL"),
  };
}

test("100 heredoc and 100 case shell scripts index within the time limit and leave the server healthy", { timeout: TIME_LIMIT_MS + 10_000 }, async () => {
  const files = {};
  const heredoc = i => `emit_${i}() {\n  cat <<EOF\nrow ${i}\nEOF\n}\n`;
  const caseOf = i => `route_${i}() {\n  case "$1" in\n    a) echo "}" ;;\n    *) echo ${i} ;;\n  esac\n}\n`;
  for (let i = 0; i < 100; i++) files[`scripts/h${String(i).padStart(3, "0")}.sh`] = heredoc(i);
  for (let i = 0; i < 100; i++) files[`scripts/c${String(i).padStart(3, "0")}.sh`] = caseOf(i);
  const calc = "def final_total(x):\n    return x + 1\n";
  files["src/zz_calc.py"] = calc;
  files["src/zz_engine.go"] = "package main\n\nfunc StartEngine() int {\n\treturn 1\n}\n";
  const pin = createHash("sha256").update(calc.trimEnd()).digest("hex").slice(0, 12);
  const dir = writeProject(files, {
    "docs/project/decisions/D-0001-x.md": `---\ncode_refs: [{"path": "src/zz_calc.py", "symbol": "final_total", "verified_hash": "${pin}"}]\n---\n\n# D-0001 totals\n\nfinal_total adds one.\n`,
  });
  const server = startServer(dir);
  try {
    await server.init();

    const first = await server.call("get_project_context", { query: "How does route_7 work?" });
    assert.equal(first.isError, false, first.text);
    assert.equal(first.json.skippedFiles, undefined, `shell scripts stay indexed: ${JSON.stringify(first.json.skippedFiles)}`);
    assert.ok(first.json.code.some(c => c.symbol === "route_7"), "a case script is searchable");

    const outline = await server.call("get_file_outline", { path: "scripts/h042.sh" });
    assert.deepEqual(outline.json.symbols.map(s => s.symbol), ["emit_42"]);

    // Other grammars, and the symbol-pin verifier, must be unaffected by everything above.
    const py = await server.call("get_project_context", { query: "How does final_total work?" });
    assert.ok(py.json.code.some(c => c.symbol === "final_total"), "python is still indexed");
    assert.ok(!py.text.includes("symbol pin") && !py.text.includes('"stale":true'), `python symbol pin still verifies: ${py.text.slice(0, 400)}`);
    const go = await server.call("get_file_outline", { path: "src/zz_engine.go" });
    assert.deepEqual(go.json.symbols.map(s => s.symbol), ["StartEngine"]);

    // Edited scripts are parsed again in the same process; the server must still answer.
    for (let i = 0; i < 100; i++) writeFileSync(join(dir, `scripts/h${String(i).padStart(3, "0")}.sh`), heredoc(i + 1000));
    const again = await server.call("get_project_context", { query: "How does emit_1005 work?" });
    assert.ok(again.json.code.some(c => c.symbol === "emit_1005"), "re-indexed heredoc script is searchable");
  } finally {
    server.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real grammar crashes are contained: 100 of them, then other grammars still parse", { timeout: TIME_LIMIT_MS }, async () => {
  const { parseForIndex, GrammarFailure, GrammarSwitchedOff, MAX_GRAMMAR_FAILURES, loadIndexRuntime } = await import("../dist/treesitter.js");
  const heredoc = "f() {\n  cat <<EOF\nx\nEOF\n}\n";
  const caseStatement = 'g() {\n  case "$1" in\n    a) echo ;;\n  esac\n}\n';
  const root = tree => tree.rootNode.type;
  let crashed = 0;
  let switchedOff = 0;
  const before = await loadIndexRuntime();
  for (let i = 0; i < 100; i++) {
    await assert.rejects(parseForIndex("tree-sitter-bash.wasm", i % 2 ? heredoc : caseStatement, root), err => {
      assert.ok(err instanceof GrammarFailure, `unexpected error: ${err}`);
      if (err instanceof GrammarSwitchedOff) switchedOff++;
      else crashed++;
      return true;
    });
    assert.equal(await parseForIndex("tree-sitter-python.wasm", "def f():\n    return 1\n", root), "module");
  }
  assert.equal(crashed, MAX_GRAMMAR_FAILURES, "each real crash is caught, up to the cap");
  assert.equal(switchedOff, 100 - MAX_GRAMMAR_FAILURES, "after the cap the grammar is not called again");
  assert.notEqual(await loadIndexRuntime(), before);
});

test("a grammar fault in any other language skips that file with a reason, recovers, and is not retried", async () => {
  const { loadIndexRuntime } = await import("../dist/treesitter.js");
  const { getFileAst } = await import("../dist/ast.js");
  const { buildProjectContext, resolveCatalogFile } = await import("../dist/records.js");
  const dir = writeProject({
    "src/a_bad.py": "def poisoned():\n    return 1\n",
    "src/b_good.py": "def keep_running():\n    return 2\n",
  });
  try {
    // No Python input is known to crash this grammar, so the fault is injected into the live runtime.
    const runtime = await loadIndexRuntime();
    let faults = 0;
    runtime.Parser = class extends runtime.Parser {
      parse(text, ...rest) {
        if (String(text).includes("poisoned")) {
          faults++;
          throw new TypeError("simulated grammar fault");
        }
        return super.parse(text, ...rest);
      }
    };
    const expected = [{ path: "src/a_bad.py", reason: "Grammar failed on catalogued file: src/a_bad.py" }];

    const first = await buildProjectContext(dir, "How does keep_running work?");
    assert.deepEqual(first.skippedFiles, expected);
    assert.ok(first.code.some(c => c.symbol === "keep_running"), "the file after the failing one is still indexed");
    assert.notEqual(await loadIndexRuntime(), runtime, "the runtime that threw is discarded");

    const second = await buildProjectContext(dir, "How does keep_running work?");
    assert.deepEqual(second.skippedFiles, expected);
    assert.equal(faults, 1, "an unchanged failed file is not handed to the grammar again");
    // The same resolution the outline tool uses.
    await assert.rejects(getFileAst(resolveCatalogFile(dir, "src/a_bad.py"), "src/a_bad.py"), { message: expected[0].reason });

    writeFileSync(join(dir, "src/a_bad.py"), "def was_repaired():\n    return 3\n");
    const third = await buildProjectContext(dir, "How does was_repaired work?");
    assert.equal(third.skippedFiles, undefined, "an edited file is tried again");
    assert.ok(third.code.some(c => c.symbol === "was_repaired"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

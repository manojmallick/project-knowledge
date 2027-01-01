import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { sha256 } from "../dist/ast.js";
import { checkRepoDrift, classifyTask, parseCallerIntent } from "../dist/records.js";

const SERVER_DIST = resolve("dist/index.js");
const CLI_DIST = resolve("dist/cli.js");
const QUICKSTART_DIR = resolve("../../examples/quickstart");

function runMcpSession(projectDir, calls) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("node", [SERVER_DIST, "--project", projectDir], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", code => {
      if (code !== 0) return reject(new Error(`Server exited ${code}: ${stderr}`));
      const lines = stdout.split("\n").filter(Boolean).map(l => JSON.parse(l));
      const byId = new Map(lines.filter(l => l.id !== undefined).map(l => [l.id, l]));
      resolvePromise([byId.get(1), byId.get(2), ...calls.map((_, i) => byId.get(10 + i))]);
    });

    const msgs = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      ...calls.map((c, i) => ({ jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: c })),
    ];
    for (const m of msgs) child.stdin.write(JSON.stringify(m) + "\n");
    child.stdin.end();
  });
}

function makeTsxFixture() {
  const dir = mkdtempSync(join(tmpdir(), "mcp-tsx-fixture-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"tsx-fixture\"\n---\n# TSX Fixture\n");
  writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
    schema: "knowledge-project/v1",
    projectId: "tsx-fixture",
    codeFiles: ["src/WidgetCard.tsx"],
  }));
  const lines = [
    "import React, { useState } from 'react';",
    "export interface WidgetCardProps { title: string; }",
    "export function WidgetCard({ title }: WidgetCardProps) {",
    "  const [count, setCount] = useState(0);",
    "  const handleIncrement = () => {",
    "    setCount(c => c + 1);",
    "  };",
    "  return (",
    "    <div>",
    ...Array.from({ length: 320 }, (_, i) => `      <p key={${i}}>{title} {count}</p>`),
    "    </div>",
    "  );",
    "}",
  ];
  writeFileSync(join(dir, "src/WidgetCard.tsx"), lines.join("\n") + "\n");
  return dir;
}

test("unified TypeScript MCP server works on quickstart (TS + Python)", async () => {
  const responses = await runMcpSession(QUICKSTART_DIR, [
    { name: "get_project_context", arguments: { query: "Where is calculateBudget?" } },
    { name: "get_file_outline", arguments: { path: "src/calc.py" } },
    { name: "read_code_range", arguments: { path: "src/service.ts", start: 1, end: 15 } },
    { name: "read_code_range", arguments: { path: "../secret.txt", start: 1, end: 5 } },
  ]);

  const tools = responses[1].result.tools.map(t => t.name);
  assert.deepEqual(tools, ["get_project_context", "get_file_outline", "read_code_range"]);

  const ctx = JSON.parse(responses[2].result.content[0].text);
  assert.equal(ctx.schema, "knowledge-mcp-context/v1");
  assert.ok(ctx.code.some(c => c.symbol === "calculateBudget"));

  const pyOutline = JSON.parse(responses[3].result.content[0].text);
  assert.ok(pyOutline.symbols.some(s => s.symbol === "calculate_discount"));

  const slice = JSON.parse(responses[4].result.content[0].text);
  assert.equal(slice.path, "src/service.ts");
  assert.ok(slice.text.length > 0);

  assert.equal(responses[5].result.isError, true);
});

test("unified TypeScript MCP server handles TSX fixture outlines and range slicing", async () => {
  const dir = makeTsxFixture();
  try {
    const responses = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "How does WidgetCard work?" } },
      { name: "get_file_outline", arguments: { path: "src/WidgetCard.tsx" } },
      { name: "read_code_range", arguments: { path: "src/WidgetCard.tsx", start: 1, end: 12 } },
    ]);

    const ctx = JSON.parse(responses[2].result.content[0].text);
    assert.equal(ctx.totalCatalogFiles, 1);
    assert.ok(ctx.outlines?.some(o => o.symbol === "WidgetCard"), "expected WidgetCard outline");

    const tsxOutline = JSON.parse(responses[3].result.content[0].text);
    assert.ok(tsxOutline.symbols.some(s => s.symbol === "WidgetCard"));
    assert.ok(tsxOutline.symbols.some(s => s.parent === "WidgetCard"), "expected nested inner symbols in TSX");

    const slice = JSON.parse(responses[4].result.content[0].text);
    assert.ok(slice.text.includes("WidgetCard"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unified TypeScript MCP server extracts polyglot Go, Rust, and Bash AST outlines", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-polyglot-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"polyglot\"\n---\n# Polyglot\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "polyglot",
      codeFiles: ["src/main.go", "src/lib.rs", "src/run.sh"],
    }));
    writeFileSync(join(dir, "src/main.go"), "package main\nfunc compute(x int) int {\n\treturn x + 1\n}\n");
    writeFileSync(join(dir, "src/lib.rs"), "pub struct Meter { val: i32 }\npub fn read_meter(m: &Meter) -> i32 {\n    #[allow(unused)]\n    m.val\n}\n");
    writeFileSync(join(dir, "src/run.sh"), "#!/usr/bin/env bash\nrun_job() {\n  echo ok\n}\n");

    const responses = await runMcpSession(dir, [
      { name: "get_file_outline", arguments: { path: "src/main.go" } },
      { name: "get_file_outline", arguments: { path: "src/lib.rs" } },
      { name: "get_file_outline", arguments: { path: "src/run.sh" } },
    ]);

    const goOut = JSON.parse(responses[2].result.content[0].text);
    assert.ok(goOut.symbols.some(s => s.symbol === "compute" && s.kind === "function"));

    const rsOut = JSON.parse(responses[3].result.content[0].text);
    assert.ok(rsOut.symbols.some(s => s.symbol === "Meter" && s.kind === "struct"));
    assert.ok(rsOut.symbols.some(s => s.symbol === "read_meter" && s.kind === "function"));

    const shOut = JSON.parse(responses[4].result.content[0].text);
    assert.ok(shOut.symbols.some(s => s.symbol === "run_job" && s.kind === "function"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 #13: repeat get_project_context returns full text by default; dedup=true omits unchanged", async () => {
  const responses = await runMcpSession(QUICKSTART_DIR, [
    { name: "get_project_context", arguments: { query: "Where is calculateBudget?" } },
    { name: "get_project_context", arguments: { query: "Where is calculateBudget?" } },
    { name: "get_project_context", arguments: { query: "Where is calculateBudget?", dedup: true } },
  ]);

  const first = JSON.parse(responses[2].result.content[0].text);
  const secondDefault = JSON.parse(responses[3].result.content[0].text);
  const thirdDedup = JSON.parse(responses[4].result.content[0].text);

  assert.ok(first.sources[0].text.length > 0);
  assert.ok(secondDefault.sources[0].text.length > 0, "repeat call should return full text by default");
  assert.ok(secondDefault.code[0].text.length > 0, "repeat call should return full code text by default");
  assert.equal(thirdDedup.sources[0].alreadySentInSession, true);
  assert.equal(thirdDedup.sources[0].text, undefined);
  assert.equal(thirdDedup.code[0].alreadySentInSession, true);
  assert.equal(thirdDedup.code[0].text, undefined);
});

test("Stage 2 #1: missing catalogued file deleted mid-session does not crash", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-deleted-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"del\"\n---\n# Del\n");
    writeFileSync(join(dir, "src/keep.ts"), "export function keepAlive() { return 1; }\n");
    writeFileSync(join(dir, "src/temp.ts"), "export function tempGone() { return 2; }\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "del",
      codeFiles: ["src/keep.ts", "src/temp.ts"],
    }));

    const child = spawn("node", [SERVER_DIST, "--project", dir], { stdio: ["pipe", "pipe", "pipe"] });
    const send = obj => child.stdin.write(JSON.stringify(obj) + "\n");
    const lines = [];
    const waitReply = id => new Promise((res, rej) => {
      let timer;
      const check = () => {
        const hit = lines.find(l => l.id === id);
        if (hit) {
          clearTimeout(timer);
          return res(hit);
        }
        setTimeout(check, 10).unref();
      };
      timer = setTimeout(() => rej(new Error(`timeout ${id}`)), 5000);
      timer.unref();
      check();
    });
    let buf = "";
    child.stdout.on("data", d => {
      buf += d.toString();
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const p of parts) if (p.trim()) lines.push(JSON.parse(p));
    });

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    await waitReply(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_project_context", arguments: { query: "Where is tempGone?" } } });
    const r1 = await waitReply(2);
    assert.ok(JSON.parse(r1.result.content[0].text).code.some(c => c.symbol === "tempGone"));

    unlinkSync(join(dir, "src/temp.ts"));
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_project_context", arguments: { query: "Where is tempGone or keepAlive?" } } });
    const r2 = await waitReply(3);
    assert.equal(r2.result.isError, undefined);
    const ctx2 = JSON.parse(r2.result.content[0].text);
    assert.ok(!ctx2.code.some(c => c.symbol === "tempGone"));

    child.stdin.end();
    child.kill();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 #2 & #3: integer bounds, <=250 lines, catalog-only reads, and size limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-bounds-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"bounds\"\n---\n# Bounds\n");
    writeFileSync(join(dir, "src/big.ts"), Array.from({ length: 260 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
    writeFileSync(join(dir, "src/oversized.ts"), "export const x = '" + "a".repeat(300 * 1024) + "';\n");
    writeFileSync(join(dir, "config/secrets.json"), JSON.stringify({ apiKey: "do-not-read" }));
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "bounds",
      codeFiles: ["src/big.ts", "src/oversized.ts"],
    }));

    const responses = await runMcpSession(dir, [
      { name: "read_code_range", arguments: { path: "src/big.ts", start: "x", end: 10 } },
      { name: "read_code_range", arguments: { path: "src/big.ts", start: 1, end: 251 } },
      { name: "read_code_range", arguments: { path: "src/big.ts", start: 1, end: 250 } },
      { name: "read_code_range", arguments: { path: "config/secrets.json", start: 1, end: 1 } },
      { name: "get_file_outline", arguments: { path: "config/secrets.json" } },
      { name: "read_code_range", arguments: { path: "src/oversized.ts", start: 1, end: 1 } },
    ]);

    assert.equal(responses[2].result.isError, true, "start: 'x' must fail");
    assert.equal(responses[3].result.isError, true, "251 lines must fail");
    assert.equal(responses[4].result.isError, undefined, "250 lines must pass");
    assert.equal(responses[5].result.isError, true, "uncatalogued secrets.json range must fail");
    assert.equal(responses[6].result.isError, true, "uncatalogued secrets.json outline must fail");
    assert.equal(responses[7].result.isError, true, "oversized file must fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 #4, #5, #6, #7: record budget omissions, CRLF/block YAML, short hash, and path traversal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-drift-rules-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "docs/project/decisions"), { recursive: true });
    writeFileSync(join(dir, "src/app.ts"), "export function runApp() { return 42; }\n");
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"rules\"\ndecisions: \"docs/project/DECISIONS.md\"\n---\n# Rules\n");
    writeFileSync(join(dir, "docs/project/DECISIONS.md"), "# Decisions\n" + "Long filler line. ".repeat(80) + "\n");
    writeFileSync(
      join(dir, "docs/project/decisions/D-0001-crlf.md"),
      "---\r\nschema: \"project-records/v1\"\r\nid: \"D-0001\"\r\ncode_refs: [{\"path\": \"src/app.ts\", \"verified_hash\": \"deadbeef0000\"}]\r\n---\r\n# D-0001\r\n",
    );
    writeFileSync(
      join(dir, "docs/project/decisions/D-0002-block.md"),
      "---\nschema: \"project-records/v1\"\nid: \"D-0002\"\ncode_refs:\n  - path: src/app.ts\n    verified_hash: abc\nevidence:\n  - ../outside.txt\n---\n# D-0002\n",
    );
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "rules",
      codeFiles: ["src/app.ts"],
      records: [{ path: "docs/project/DECISIONS.md", topics: ["decisions"] }],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "What are D-0001 and D-0002 decisions?", budget: 100 } },
      { name: "get_project_context", arguments: { query: "Check D-0001 and D-0002", budget: 4000 } },
    ]);

    const bounded = JSON.parse(responses[2].result.content[0].text);
    assert.ok(bounded.omitted.some(o => o.includes("record_exceeds_budget")), "budget=100 must omit oversized records");

    const full = JSON.parse(responses[3].result.content[0].text);
    const d1 = full.sources.find(s => s.path.includes("D-0001"));
    const d2 = full.sources.find(s => s.path.includes("D-0002"));
    assert.equal(d1?.stale, true, "CRLF wrong hash must be flagged stale");
    assert.equal(d2?.stale, true, "block YAML short hash and ../ evidence must be flagged stale");
    assert.ok(d2.staleReasons.some(r => r.includes("short") || r.includes("verified_hash")));
    assert.ok(d2.staleReasons.some(r => r.includes("outside") || r.includes("Unsafe")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 #11: Java fixture extracts constructors, records, enums, and class parents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-java-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"java\"\n---\n# Java\n");
    writeFileSync(join(dir, "src/Sample.java"), [
      "public enum Mode { FAST, SAFE }",
      "public record Point(int x, int y) {}",
      "public class Calc {",
      "  public Calc() {}",
      "  public int add(int a, int b) { return a + b; }",
      "}",
    ].join("\n") + "\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "java",
      codeFiles: ["src/Sample.java"],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_file_outline", arguments: { path: "src/Sample.java" } },
    ]);
    const outline = JSON.parse(responses[2].result.content[0].text);
    const byKindAndName = (name, kind) => outline.symbols.find(s => s.symbol === name && s.kind === kind);
    assert.ok(byKindAndName("Mode", "enum"));
    assert.ok(byKindAndName("Point", "record"));
    assert.ok(byKindAndName("Calc", "class"));
    assert.equal(byKindAndName("Calc", "constructor")?.parent, "Calc");
    assert.equal(byKindAndName("add", "method")?.parent, "Calc");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Stage 2 #12: routing sends snake_case and PascalCase to behavior, not iPhone", () => {
  assert.equal(classifyTask("Where is process_batch_discounts?"), "behavior");
  assert.equal(classifyTask("Explain BuildingPassportCard"), "behavior");
  assert.equal(classifyTask("What does calculateBudget do?"), "behavior");
  assert.equal(classifyTask("Does this support iPhone users?"), "facts");
});

test("v0.1.1 #1: fail-closed drift parser covers all docs/project/*.md and formats", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-v011-drift-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "docs/project/decisions"), { recursive: true });
    mkdirSync(join(dir, "docs/project/nested"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export const x = 1;\n");
    const goodHash = sha256(readFileSync(join(dir, "src/a.ts"))).slice(0, 12);
    const badHash = "0000000000000000";
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\n---\n# P\n");

    const cases = [
      { rel: "docs/project/ROADMAP.md", body: `code_refs:\n  - path: src/a.ts\n    verified_hash: ${badHash}`, expectValid: false },
      { rel: "docs/project/nested/extra.md", body: `code_refs:\n- path: src/a.ts\n  verified_hash: ${badHash}`, expectValid: false },
      { rel: "docs/project/decisions/D-0001.md", body: `code_refs: # pinned\n  - path: src/a.ts\n    verified_hash: ${badHash}`, expectValid: false },
      { rel: "docs/project/decisions/D-0002.md", body: `code_refs: [\n  {"path": "src/a.ts", "verified_hash": "${badHash}"}\n]`, expectValid: false },
      { rel: "docs/project/decisions/D-0003.md", body: "code_refs: null", expectValid: false },
      { rel: "docs/project/decisions/D-0004.md", body: "code_refs:", expectValid: false },
      { rel: "docs/project/decisions/D-0005.md", body: "code_refs: [{\"path\": \"src/a.ts\"}]", expectValid: false },
      { rel: "docs/project/decisions/D-0006.md", body: "code_refs: []", expectValid: true },
      { rel: "docs/project/decisions/D-0007.md", body: `code_refs:\n- path: src/a.ts\n  verified_hash: ${goodHash}`, expectValid: true },
      { rel: "docs/project/decisions/D-0008.md", body: `code_refs: # pinned\n  - path: src/a.ts\n    verified_hash: ${goodHash}`, expectValid: true },
      { rel: "docs/project/decisions/D-0009.md", body: `code_refs: [\n  {"path": "src/a.ts", "verified_hash": "${goodHash}"}\n]`, expectValid: true },
    ];

    for (const c of cases) {
      const caseDir = mkdtempSync(join(dir, "case-"));
      mkdirSync(join(caseDir, "src"), { recursive: true });
      mkdirSync(join(caseDir, "docs/project/decisions"), { recursive: true });
      mkdirSync(join(caseDir, "docs/project/nested"), { recursive: true });
      writeFileSync(join(caseDir, "src/a.ts"), "export const x = 1;\n");
      writeFileSync(join(caseDir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\n---\n# P\n");
      writeFileSync(join(caseDir, c.rel), `---\nschema: "project-records/v1"\n${c.body}\n---\n# R\n`);
      const res = checkRepoDrift(caseDir);
      assert.equal(res.valid, c.expectValid, `${c.rel} (${c.body}) expected valid=${c.expectValid}, got ${JSON.stringify(res)}`);
    }

    const rawDocCases = [
      { label: "BOM wrong hash", raw: `\uFEFF---\nschema: "project-records/v1"\ncode_refs: [{"path": "src/a.ts", "verified_hash": "${badHash}"}]\n---\n# R\n`, expectValid: false },
      { label: "BOM valid hash", raw: `\uFEFF---\nschema: "project-records/v1"\ncode_refs: [{"path": "src/a.ts", "verified_hash": "${goodHash}"}]\n---\n# R\n`, expectValid: true },
      { label: "leading blank line wrong hash", raw: `\n\n---\nschema: "project-records/v1"\ncode_refs: [{"path": "src/a.ts", "verified_hash": "${badHash}"}]\n---\n# R\n`, expectValid: false },
      { label: "leading blank line valid hash", raw: `\n\n---\nschema: "project-records/v1"\ncode_refs: [{"path": "src/a.ts", "verified_hash": "${goodHash}"}]\n---\n# R\n`, expectValid: true },
      { label: "quoted double key wrong hash", raw: `---\n"code_refs": [{"path": "src/a.ts", "verified_hash": "${badHash}"}]\n---\n# R\n`, expectValid: false },
      { label: "quoted single key valid hash", raw: `---\n'code_refs':\n  - 'path': src/a.ts\n    "verified_hash": ${goodHash}\n---\n# R\n`, expectValid: true },
      { label: "malformed unclosed ---", raw: `---\nschema: "project-records/v1"\ncode_refs: [{"path": "src/a.ts", "verified_hash": "${badHash}"}]\n# missing close\n`, expectValid: false },
      { label: "malformed 4-dash ----", raw: `----\nschema: "project-records/v1"\ncode_refs: [{"path": "src/a.ts", "verified_hash": "${badHash}"}]\n----\n# R\n`, expectValid: false },
    ];
    for (const rc of rawDocCases) {
      const caseDir = mkdtempSync(join(dir, "raw-"));
      mkdirSync(join(caseDir, "src"), { recursive: true });
      mkdirSync(join(caseDir, "docs/project/decisions"), { recursive: true });
      writeFileSync(join(caseDir, "src/a.ts"), "export const x = 1;\n");
      writeFileSync(join(caseDir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\n---\n# P\n");
      writeFileSync(join(caseDir, "docs/project/decisions/D-0010.md"), rc.raw);
      const res = checkRepoDrift(caseDir);
      assert.equal(res.valid, rc.expectValid, `${rc.label} expected valid=${rc.expectValid}, got ${JSON.stringify(res)}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.1.1 #5 & #6: bench output never uses '--%' and docs/index.html pins marked + DOMPurify with SRI", () => {
  const runSrc = readFileSync(resolve("bench/run.mjs"), "utf8");
  assert.ok(runSrc.includes("uses ") && runSrc.includes("saves "), "bench/run.mjs must format saves/uses more phrasing");
  assert.ok(runSrc.includes("more tokens than"), "bench/run.mjs must report how many cases used more tokens");

  const html = readFileSync(resolve("../../docs/index.html"), "utf8");
  assert.match(html, /https:\/\/cdn\.jsdelivr\.net\/npm\/marked@\d+\.\d+\.\d+\/lib\/marked\.umd\.js/);
  assert.match(html, /https:\/\/cdn\.jsdelivr\.net\/npm\/dompurify@\d+\.\d+\.\d+\/dist\/purify\.min\.js/);
  assert.match(html, /integrity="sha384-[A-Za-z0-9+/=]{64}"/);
  assert.match(html, /crossorigin="anonymous"/);
  assert.match(html, /DOMPurify\.sanitize\(/);
});

test("Step 2 A: external benchmark pins commits, ignores reports/, compares vs catalog & answerFiles, and prints saves/uses more + matched items", async () => {
  const gitignore = readFileSync(resolve("../../.gitignore"), "utf8");
  assert.match(gitignore, /^reports\/$/m, ".gitignore must ignore reports/");

  const extRepos = JSON.parse(readFileSync(resolve("bench/external-repos.json"), "utf8")).repos;
  assert.ok(extRepos.length >= 7);
  for (const r of extRepos) {
    assert.match(r.commit ?? "", /^[0-9a-f]{40}$/i, `${r.id} must pin a 40-hex commit SHA`);
    for (const c of r.cases) {
      assert.ok(Array.isArray(c.answerFiles) && c.answerFiles.length > 0, `${r.id}/${c.id} must list answerFiles`);
    }
  }

  const ext = await import("../bench/external.mjs");
  assert.equal(typeof ext.formatTokenComparison, "function");
  assert.equal(typeof ext.evaluateCaseExpectations, "function");
  assert.equal(typeof ext.validateRepoPinConfig, "function");
  assert.equal(typeof ext.writeCombinedReport, "function");

  assert.throws(() => ext.validateRepoPinConfig({ id: "bad", url: "https://example.com/repo.git" }), /commit/i);
  assert.throws(() => ext.validateRepoPinConfig({ id: "bad", url: "https://example.com/repo.git", commit: "main" }), /40-character/i);

  assert.equal(ext.formatTokenComparison(400, 50000, "whole catalog"), "400/50,000 tok (saves 99.2% vs whole catalog)");
  assert.equal(ext.formatTokenComparison(1200, 1000, "answer files"), "1,200/1,000 tok (uses 20.0% more vs answer files)");

  const evalRes = ext.evaluateCaseExpectations(
    { id: "C1", expectAnySymbol: ["Alpha", "Beta"], expectAnyPathSubstring: ["src/alpha", "src/missing"] },
    { code: [{ symbol: "Alpha", path: "src/alpha.ts" }], outlines: [] },
  );
  assert.equal(evalRes.passed, true);
  assert.deepEqual(evalRes.matchedExpected, ["symbol:Alpha", "path:src/alpha"]);
  assert.deepEqual(evalRes.missedExpected, ["symbol:Beta", "path:src/missing"]);

  const md = ext.writeCombinedReport([{
    schema: "external-bench/v1",
    generatedAt: "2026-11-26T00:00:00Z",
    id: "demo",
    name: "owner/demo",
    commit: "0123456789abcdef0123456789abcdef01234567",
    language: "TypeScript",
    indexedFiles: 10,
    catalogTokens: 10000,
    casesPassed: 1,
    casesFull: 0,
    casesPartial: 1,
    casesFailed: 1,
    casesTotal: 2,
    cases: [
      {
        id: "DEMO-1",
        passed: true,
        matchStatus: "partial",
        coldMs: 1.2,
        warmMs: 0.4,
        outTok: 1200,
        catalogTokens: 10000,
        catalogSavedPct: 88.0,
        answerFiles: ["src/a.ts"],
        answerFilesTokens: 1000,
        answerSavedPct: -20.0,
        matchedExpected: ["symbol:Alpha"],
        missedExpected: ["symbol:Beta"],
        gotSymbols: ["Alpha"],
        gotPaths: ["src/a.ts"],
        reason: "",
      },
      {
        id: "DEMO-FAIL",
        passed: false,
        matchStatus: "fail",
        coldMs: 1.0,
        warmMs: 0.5,
        outTok: 132,
        catalogTokens: 100000,
        catalogSavedPct: null,
        answerFiles: ["src/huge.ts"],
        answerFilesTokens: 50000,
        answerSavedPct: null,
        matchedExpected: [],
        missedExpected: ["symbol:HugeSym"],
        gotSymbols: [],
        gotPaths: [],
        reason: "expected one of symbols [HugeSym], got [none]",
      },
    ],
    largestFile: {
      path: "src/huge.ts",
      totalLines: 0,
      fullFileTokens: 50000,
      outlineMs: 1.0,
      outlineSymbols: 0,
      outlineError: true,
      outlineSkippedReason: "File exceeds 256 KiB limit: src/huge.ts",
      outlineTokens: 12,
      outlineSavedPct: null,
      sliceMs: null,
      sliceTokens: 0,
      sliceSavedPct: null,
    },
  }], { writeFiles: false });

  assert.ok(!/--\d|-\d+(?:\.\d+)?%/.test(md), "Report must not contain '--%' or '-X%' percentages");
  assert.match(md, /0123456789ab/);
  assert.match(md, /vs whole catalog/i);
  assert.match(md, /vs answer files/i);
  assert.match(md, /uses 20\.0% more/);
  assert.match(md, /saves 88\.0%/);
  assert.match(md, /PASS \(partial\)/);
  assert.match(md, /\bn\/a\b/);
  assert.doesNotMatch(md, /100\.0% vs full file/);
  assert.doesNotMatch(md, /99\.9% vs whole catalog/);
  assert.match(md, /matched=\[symbol:Alpha\]/);
  assert.match(md, /missed=\[symbol:Beta\]/);
  assert.match(md, /0 full \/ 1 partial \/ 1 fail/);
});

test("Before Part B #2: get_project_context indexes 280 KiB multi-line source files and skips single-line > 16 KiB, > 1 MiB, or missing files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-skipped-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"skipped\"\n---\n# Skipped\n");
    writeFileSync(join(dir, "src/small.ts"), "export function helloWorld() { return 'ok'; }\n");
    const bigPyLines = Array.from({ length: 6500 }, (_, i) => `def helper_${i}():\n    return ${i}  # padding text for multi-line source size`).concat([
      "class APIRouter:",
      "    def include_router(self, router):",
      "        return router",
    ]);
    writeFileSync(join(dir, "src/large_multiline.py"), bigPyLines.join("\n") + "\n");
    writeFileSync(join(dir, "src/huge.py"), "def oversizedTarget():\n    pass\n# " + "a".repeat(270 * 1024) + "\n");
    const overMibLines = Array.from({ length: 12000 }, (_, i) => `export const item_${i} = "${"x".repeat(90)}";`);
    writeFileSync(join(dir, "src/over_mib.ts"), overMibLines.join("\n") + "\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "skipped",
      codeFiles: ["src/small.ts", "src/large_multiline.py", "src/huge.py", "src/over_mib.ts", "src/missing.ts"],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "Where is APIRouter or helloWorld?" } },
      { name: "get_project_context", arguments: { query: "Where is APIRouter or helloWorld?" } },
      { name: "get_file_outline", arguments: { path: "src/large_multiline.py", limit: 10, offset: 6495 } },
      { name: "read_code_range", arguments: { path: "src/large_multiline.py", start: 13001, end: 13003 } },
      { name: "read_code_range", arguments: { path: "src/huge.py", start: 1, end: 2 } },
      { name: "get_file_outline", arguments: { path: "src/over_mib.ts" } },
    ]);

    for (const idx of [2, 3]) {
      const ctx = JSON.parse(responses[idx].result.content[0].text);
      assert.ok(ctx.code.some(c => c.symbol === "helloWorld"), "small.ts should still work");
      assert.ok(ctx.code.some(c => c.path === "src/large_multiline.py" && c.symbol === "APIRouter"), `Expected 280 KiB multi-line Python APIRouter to be indexed, got ${JSON.stringify(ctx.code.map(c => `${c.path}#${c.symbol}`))}`);
      assert.ok(Array.isArray(ctx.skippedFiles), "skippedFiles array must be present");
      const hugeLine = ctx.skippedFiles.find(s => s.path === "src/huge.py");
      const overMib = ctx.skippedFiles.find(s => s.path === "src/over_mib.ts");
      const missing = ctx.skippedFiles.find(s => s.path === "src/missing.ts");
      assert.ok(hugeLine && /16 KiB/i.test(hugeLine.reason), `Expected 16 KiB line limit skip reason, got ${JSON.stringify(ctx.skippedFiles)}`);
      assert.ok(overMib && /1 MiB/i.test(overMib.reason), `Expected 1 MiB limit skip reason, got ${JSON.stringify(ctx.skippedFiles)}`);
      assert.ok(missing && /missing/i.test(missing.reason), `Expected missing reason, got ${JSON.stringify(ctx.skippedFiles)}`);
      assert.ok(!missing.reason.includes(dir), "Skip reason must not expose host temp directory path");
    }
    assert.equal(responses[4].result.isError, undefined, "280 KiB multi-line file outline must succeed");
    const outline = JSON.parse(responses[4].result.content[0].text);
    assert.ok(outline.totalSymbols >= 6500, `Expected full outline of 280 KiB multi-line file, got ${outline.totalSymbols}`);
    assert.equal(responses[5].result.isError, undefined, "280 KiB multi-line read_code_range must succeed");
    assert.match(JSON.parse(responses[5].result.content[0].text).text, /class APIRouter/);
    assert.equal(responses[6].result.isError, true, "Single-line > 16 KiB file read_code_range must fail");
    assert.equal(responses[7].result.isError, true, "> 1 MiB file get_file_outline must fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Before Part B #1: skippedFiles caps at first 10 with total count and respects response budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-skip-cap-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"skip-cap\"\n---\n# SkipCap\n");
    writeFileSync(join(dir, "src/ok.ts"), "export function okFn() { return 1; }\n");
    const missingPaths = Array.from({ length: 15 }, (_, i) => `src/missing_${String(i + 1).padStart(2, "0")}.ts`);
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "skip-cap",
      codeFiles: ["src/ok.ts", ...missingPaths],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "Where is okFn?" } },
      { name: "get_project_context", arguments: { query: "Where is okFn?", budget: 120 } },
    ]);

    const fullCtx = JSON.parse(responses[2].result.content[0].text);
    assert.equal(fullCtx.skippedFilesCount, 15, "skippedFilesCount must report total skipped count");
    assert.equal(fullCtx.skippedFiles.length, 10, "skippedFiles must cap at first 10 items");
    assert.equal(fullCtx.skippedFiles[0].path, "src/missing_01.ts");
    assert.equal(fullCtx.skippedFiles[9].path, "src/missing_10.ts");
    assert.ok(fullCtx.omitted.some(o => o.includes("skipped_files")), `Expected omitted note for capped skippedFiles, got ${JSON.stringify(fullCtx.omitted)}`);

    const tightCtx = JSON.parse(responses[3].result.content[0].text);
    assert.equal(tightCtx.skippedFilesCount, 15, "tight budget must still report total skippedFilesCount");
    assert.ok(tightCtx.skippedFiles.length < 10, `tight budget (120 tok) must trim skippedFiles below 10, got ${tightCtx.skippedFiles.length}`);
    assert.ok(JSON.stringify(tightCtx.skippedFiles).length <= 300, "tight budget skippedFiles JSON must stay bounded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Before Part B #2b: code & catalog cache invalidates when a catalogued file changes, appears, or disappears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-live-cache-"));
  let child;
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"live-cache\"\n---\n# LiveCache\n");
    writeFileSync(join(dir, "src/a.ts"), "export function alphaOne() { return 1; }\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "live-cache",
      codeFiles: ["src/a.ts", "src/b.ts"],
    }));

    child = spawn("node", [SERVER_DIST, "--project", dir], { stdio: ["pipe", "pipe", "pipe"] });
    const send = obj => child.stdin.write(JSON.stringify(obj) + "\n");
    const lines = [];
    const waitReply = id => new Promise((res, rej) => {
      let timer;
      const check = () => {
        const hit = lines.find(l => l.id === id);
        if (hit) {
          clearTimeout(timer);
          return res(hit);
        }
        setTimeout(check, 10).unref();
      };
      timer = setTimeout(() => rej(new Error(`timeout ${id}`)), 5000);
      timer.unref();
      check();
    });
    let buf = "";
    child.stdout.on("data", d => {
      buf += d.toString();
      const parts = buf.split("\n");
      buf = parts.pop() ?? "";
      for (const p of parts) if (p.trim()) lines.push(JSON.parse(p));
    });

    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    await waitReply(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    // 1. Initial: src/a.ts has alphaOne, src/b.ts is missing -> skippedFiles
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_project_context", arguments: { query: "Where is alphaOne?" } } });
    const ctx1 = JSON.parse((await waitReply(2)).result.content[0].text);
    assert.ok(ctx1.code.some(c => c.symbol === "alphaOne"));
    assert.ok(ctx1.skippedFiles?.some(s => s.path === "src/b.ts"));

    // 2. Immediately modify src/a.ts (same-second edit) and create src/b.ts (without touching knowledge-project.json)
    writeFileSync(join(dir, "src/a.ts"), "export function alphaOne() { return 1; }\nexport function alphaTwo() { return 2; }\n");
    writeFileSync(join(dir, "src/b.ts"), "export function betaAppear() { return 99; }\n");

    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_project_context", arguments: { query: "Where is alphaTwo and betaAppear?" } } });
    const ctx2 = JSON.parse((await waitReply(3)).result.content[0].text);
    assert.ok(ctx2.code.some(c => c.symbol === "alphaTwo"), `Expected changed file symbol alphaTwo, got ${JSON.stringify(ctx2.code.map(c => c.symbol))}`);
    assert.ok(ctx2.code.some(c => c.symbol === "betaAppear"), `Expected newly appeared file symbol betaAppear, got ${JSON.stringify(ctx2.code.map(c => c.symbol))}`);
    assert.equal(ctx2.skippedFiles, undefined, `Expected no skippedFiles once src/b.ts appeared, got ${JSON.stringify(ctx2.skippedFiles)}`);

    // 3. Delete src/b.ts without touching knowledge-project.json
    unlinkSync(join(dir, "src/b.ts"));
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "get_project_context", arguments: { query: "Where is betaAppear?" } } });
    const ctx3 = JSON.parse((await waitReply(4)).result.content[0].text);
    assert.ok(!ctx3.code.some(c => c.symbol === "betaAppear"), "Disappeared src/b.ts must not return betaAppear");
    assert.ok(ctx3.skippedFiles?.some(s => s.path === "src/b.ts"), "Disappeared src/b.ts must be reported in skippedFiles");
  } finally {
    try { child?.stdin.end(); child?.kill(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Item 1a: initialize sends server instructions, tools carry readOnlyHint annotations, and MCP JSON is compact", async () => {
  const responses = await runMcpSession(QUICKSTART_DIR, [
    { name: "get_project_context", arguments: { query: "Where is calculateBudget?" } },
    { name: "get_file_outline", arguments: { path: "src/calc.py" } },
    { name: "read_code_range", arguments: { path: "src/service.ts", start: 1, end: 10 } },
  ]);

  const initRes = responses[0].result;
  assert.ok(typeof initRes.instructions === "string" && initRes.instructions.length > 20, "Server must emit initialize instructions");
  assert.match(initRes.instructions, /get_project_context/);
  assert.match(initRes.instructions, /get_file_outline/);

  const tools = responses[1].result.tools;
  for (const t of tools) {
    assert.equal(t.annotations?.readOnlyHint, true, `${t.name} must advertise readOnlyHint: true`);
    assert.equal(t.annotations?.openWorldHint, false, `${t.name} must advertise openWorldHint: false`);
  }
  const totalSchemaChars = JSON.stringify(tools).length + initRes.instructions.length;
  assert.ok(totalSchemaChars <= 1450, `Expected compact schema + instructions <= 1450 chars, got ${totalSchemaChars}`);

  for (const idx of [2, 3, 4]) {
    const raw = responses[idx].result.content[0].text;
    assert.ok(!raw.includes("\n  \""), `MCP response ${idx} must use compact JSON without pretty indentation`);
  }
  const ctx = JSON.parse(responses[2].result.content[0].text);
  assert.equal(ctx.omitted, undefined, "Empty omitted array should be omitted from compact response");
});

test("Item 1b: body/JSDoc indexing, stemming, and IDF weighting find exact target without noisy verb/property ties", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-item1-search-"));
  try {
    mkdirSync(join(dir, "src/security"), { recursive: true });
    mkdirSync(join(dir, "src/cache"), { recursive: true });
    mkdirSync(join(dir, "src/other"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"item1-search\"\n---\n# Item1 Search\n");

    writeFileSync(join(dir, "src/security/scanner.js"), [
      "/**",
      " * Scan signatures for secrets.",
      " */",
      "export function scan(sigs, filePath) {",
      "  for (const p of PATTERNS) {",
      "    if (p.textOnly) continue;",
      "    return `[REDACTED - ${p.name}]`;",
      "  }",
      "  return { safe: sigs };",
      "}",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/cache/sig-cache.js"), [
      "/**",
      " * Discard the signature cache on version mismatch and prune missing files.",
      " */",
      "export function loadCache(cwd, ver, map) {",
      "  if (ver !== '1') return new Map();",
      "  return map.get('entries');",
      "}",
      "export function pruneMissing(cache) {",
      "  for (const key of cache.keys()) cache.delete(key);",
      "}",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/core.ts"), [
      "export class Ky { run() { return 1; } }",
      "export function createClient() { return new Ky(); }",
      "export function retry(fn) { return fn(); }",
      "export function calculateRetryTimingDelay(n) { return n * 2; }",
    ].join("\n") + "\n");

    // Confounders matching common words ("scan", "skip", "get", "start", "stop")
    writeFileSync(join(dir, "src/other/noise.js"), [
      "export function scan(x) { return x; }",
      "export function skip(x) { return x; }",
      "export function get(url) { return url; }",
      "export function start() { return 1; }",
      "export function stop() { return 0; }",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "item1-search",
      codeFiles: [
        "src/security/scanner.js",
        "src/cache/sig-cache.js",
        "src/core.ts",
        "src/other/noise.js",
      ],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "What placeholder does scan emit when it detects a secret, and why does it skip textOnly patterns?" } },
      { name: "get_project_context", arguments: { query: "When is the signature cache discarded, and why does deleting missing entries remove stale keys?" } },
      { name: "get_project_context", arguments: { query: "Where is Ky class or createClient and how does retry work?" } },
    ]);

    const t1 = JSON.parse(responses[2].result.content[0].text);
    assert.ok(
      t1.code.some(c => c.path === "src/security/scanner.js" && c.symbol === "scan"),
      `Expected scanner.js#scan in T1, got ${JSON.stringify(t1.code.map(c => `${c.path}#${c.symbol}`))}`,
    );
    assert.ok(
      !t1.code.some(c => c.path === "src/other/noise.js" && c.symbol === "skip"),
      `Did not expect unrelated noise.js#skip in T1, got ${JSON.stringify(t1.code.map(c => `${c.path}#${c.symbol}`))}`,
    );

    const t5 = JSON.parse(responses[3].result.content[0].text);
    assert.ok(
      t5.code.some(c => c.path === "src/cache/sig-cache.js" && (c.symbol === "loadCache" || c.symbol === "pruneMissing")),
      `Expected sig-cache.js functions in T5, got ${JSON.stringify(t5.code.map(c => `${c.path}#${c.symbol}`))}`,
    );
    assert.ok(
      !t5.code.some(c => c.path === "src/other/noise.js" && c.symbol === "get"),
      `Must not pull unrelated noise.js#get via map.get(), got ${JSON.stringify(t5.code.map(c => `${c.path}#${c.symbol}`))}`,
    );

    const shortSym = JSON.parse(responses[4].result.content[0].text);
    const shortSyms = shortSym.code.map(c => c.symbol);
    assert.ok(shortSyms.includes("Ky"), `Expected short PascalCase Ky class, got ${JSON.stringify(shortSyms)}`);
    assert.ok(shortSyms.includes("retry"), `Expected explicit 5-char retry symbol, got ${JSON.stringify(shortSyms)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Item 2: enclosing block dedup, exact-anchor priority over Step 4 callees, and case-sensitive exact tiebreak", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-item2-rank-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"item2-rank\"\n---\n# Item2\n");

    writeFileSync(join(dir, "src/smart-router.ts"), [
      "export class SmartRouter {",
      "  private routes: string[] = [];",
      "  match(method: string, path: string) {",
      "    return this.routes.find(r => r === `${method}:${path}`);",
      "  }",
      "  add(method: string, path: string) {",
      "    this.routes.push(`${method}:${path}`);",
      "  }",
      "}",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/gin.go"), [
      "package gin",
      "type Engine struct { trees int }",
      "func New() *Engine { return newEngineConfig(1) }",
      "func (e *Engine) ServeHTTP(w int, req int) {",
      "  helperOne(w)",
      "  helperTwo(req)",
      "  helperThree(w + req)",
      "}",
      "func helperOne(x int) int { return x + 1 }",
      "func helperTwo(x int) int { return x + 2 }",
      "func helperThree(x int) int { return x + 3 }",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/other.go"), [
      "package gin",
      "func New() int { return 0 }",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/routergroup.go"), [
      "package gin",
      "type RouterGroup struct { base string }",
      "func (g *RouterGroup) Handle(method string, path string) { g.addRoute(method, path) }",
      "func (g *RouterGroup) addRoute(method string, path string) { _ = method + path }",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/internal_handler.go"), [
      "package gin",
      "func handle(method string) string { return method }",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "item2-rank",
      codeFiles: [
        "src/smart-router.ts",
        "src/gin.go",
        "src/other.go",
        "src/routergroup.go",
        "src/internal_handler.go",
      ],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "How does SmartRouter match routes?" } },
      { name: "get_project_context", arguments: { query: "Where is Engine or ServeHTTP or New in gin?" } },
      { name: "get_project_context", arguments: { query: "Where is RouterGroup Handle or addRoute?" } },
    ]);

    const hono = JSON.parse(responses[2].result.content[0].text);
    const smartBlocks = hono.code.filter(c => c.path === "src/smart-router.ts");
    assert.equal(smartBlocks.length, 1, `Expected SmartRouter without duplicate nested match block, got ${JSON.stringify(smartBlocks.map(c => c.symbol))}`);
    assert.equal(smartBlocks[0].symbol, "SmartRouter");

    const ginEngine = JSON.parse(responses[3].result.content[0].text);
    const engineSyms = ginEngine.code.map(c => `${c.path}#${c.symbol}`);
    assert.ok(engineSyms.includes("src/gin.go#Engine"), `Expected src/gin.go#Engine, got ${JSON.stringify(engineSyms)}`);
    assert.ok(engineSyms.includes("src/gin.go#ServeHTTP"), `Expected src/gin.go#ServeHTTP, got ${JSON.stringify(engineSyms)}`);
    assert.ok(engineSyms.includes("src/gin.go#New"), `Expected explicit New not starved by Step 4 callees or other.go#New, got ${JSON.stringify(engineSyms)}`);

    const ginRouter = JSON.parse(responses[4].result.content[0].text);
    const routerSyms = ginRouter.code.map(c => c.symbol);
    assert.ok(routerSyms.includes("Handle"), `Expected case-exact Handle to beat lowercase handle, got ${JSON.stringify(routerSyms)}`);
    const handleIdx = routerSyms.indexOf("Handle");
    const lowerIdx = routerSyms.indexOf("handle");
    assert.ok(lowerIdx === -1 || handleIdx < lowerIdx, `Expected Handle (${handleIdx}) ahead of handle (${lowerIdx})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Item 3a-1: pk-mcp CLI subcommands (--help, context, outline, range, drift) and clean non-zero error exit", () => {
  const helpOut = execFileSync("node", [CLI_DIST, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /pk-mcp/);
  assert.match(helpOut, /\bcontext\b/);
  assert.match(helpOut, /\boutline\b/);
  assert.match(helpOut, /\brange\b/);
  assert.match(helpOut, /\bdrift\b/);

  const ctx = JSON.parse(execFileSync("node", [CLI_DIST, "context", "--project", QUICKSTART_DIR, "--query", "Where is calculateBudget?"], { encoding: "utf8" }));
  assert.ok(ctx.code.some(c => c.symbol === "calculateBudget"), "CLI context must return calculateBudget");

  const outline = JSON.parse(execFileSync("node", [CLI_DIST, "outline", "--project", "bench/fixtures/tsx-app", "src/WidgetCard.tsx"], { encoding: "utf8" }));
  assert.ok(outline.symbols.some(s => s.symbol === "WidgetCard"), "CLI outline must list WidgetCard");

  const range = JSON.parse(execFileSync("node", [CLI_DIST, "range", "src/WidgetCard.tsx", "15", "30", "--project", "bench/fixtures/tsx-app"], { encoding: "utf8" }));
  assert.match(range.text, /handleIncrement/);

  const drift = JSON.parse(execFileSync("node", [CLI_DIST, "drift", "--root", QUICKSTART_DIR, "--strict"], { encoding: "utf8" }));
  assert.equal(drift.valid, true);

  for (const badArgs of [["unknown-cmd"], ["context", "--project", QUICKSTART_DIR], ["range", "src/WidgetCard.tsx", "1", "260", "--project", "bench/fixtures/tsx-app"]]) {
    let failedCleanly = false;
    try {
      execFileSync("node", [CLI_DIST, ...badArgs], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      failedCleanly = err.status === 1 && !/^\s+at\s+/m.test(err.stderr ?? "");
      assert.ok(err.status === 1, `Expected exit 1 for ${badArgs.join(" ")}, got ${err.status}`);
      assert.ok(!/^\s+at\s+/m.test(err.stderr ?? ""), `Expected clean CLI error without stack trace, got:\n${err.stderr}`);
    }
    assert.ok(failedCleanly, `Expected failure for ${badArgs.join(" ")}`);
  }
});

test("Item 3a-2: client-bench harness schedules balanced alternating arms, blinds outputs, summarizes stats, and runs --dry-run at $0 cost", async () => {
  const mod = await import("../bench/client-bench.mjs");
  const schedule = mod.buildRunSchedule(5, 3);
  assert.equal(schedule.length, 30);
  const byArm = { without_pk_mcp: 0, with_pk_mcp: 0 };
  const byTaskArm = new Map();
  for (const r of schedule) {
    byArm[r.arm]++;
    const key = `T${r.task}:${r.arm}`;
    byTaskArm.set(key, (byTaskArm.get(key) ?? 0) + 1);
  }
  assert.equal(byArm.without_pk_mcp, 15);
  assert.equal(byArm.with_pk_mcp, 15);
  for (let t = 1; t <= 5; t++) {
    assert.equal(byTaskArm.get(`T${t}:without_pk_mcp`), 3);
    assert.equal(byTaskArm.get(`T${t}:with_pk_mcp`), 3);
  }
  // R1 and R2 reverse starting arm for every task
  for (let t = 1; t <= 5; t++) {
    const r1First = schedule.find(s => s.task === t && s.repeat === 1 && s.firstInPair)?.arm;
    const r2First = schedule.find(s => s.task === t && s.repeat === 2 && s.firstInPair)?.arm;
    assert.notEqual(r1First, r2First, `Repeat 1 and Repeat 2 must alternate starting arm on Task ${t}`);
  }

  const blind = mod.formatBlindedAnswer(3, "Daemon checks PID with signal 0.");
  assert.equal(blind, "Task: 3\n\nDaemon checks PID with signal 0.\n");

  const stats = mod.summarizeArmRuns([
    {
      arm: "with_pk_mcp",
      status: "success",
      retried: false,
      pkMcpCalls: 2,
      inputTokens: 10,
      cacheWriteTokens: 100,
      cacheReadTokens: 1000,
      outputTokens: 50,
      toolCalls: 3,
      costUsd: 0.025,
    },
    {
      arm: "with_pk_mcp",
      status: "failed",
      retried: true,
      pkMcpCalls: 0,
      inputTokens: 5,
      cacheWriteTokens: 20,
      cacheReadTokens: 200,
      outputTokens: 10,
      toolCalls: 1,
      costUsd: 0.005,
    },
  ]);
  assert.equal(stats.totalRuns, 2);
  assert.equal(stats.succeeded, 1);
  assert.equal(stats.failed, 1);
  assert.equal(stats.retried, 1);
  assert.equal(stats.pkMcpUsedRuns, 1);
  assert.equal(stats.totalInputTokens, 1335);
  assert.equal(stats.outputTokens, 60);

  const metricsMd = mod.formatClientMetricsMarkdown({
    generatedAt: "2026-11-27T00:00:00Z",
    model: "claude-sonnet-5-5",
    toolMode: "inline",
    byArm: { without_pk_mcp: stats, with_pk_mcp: stats },
    runs: [{ runIndex: 1, task: 1, repeat: 1, arm: "with_pk_mcp", status: "success", retried: false }],
  });
  assert.match(metricsMd, /- None \(`0` failed\/retried attempts\)\./);

  // Dry-run against a minimal temp repo must scrub excluded context files and verify pk-mcp health with 0 LLM calls
  const repoDir = mkdtempSync(join(tmpdir(), "mcp-client-bench-repo-"));
  const outRoot = mkdtempSync(join(tmpdir(), "mcp-client-bench-out-"));
  try {
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, ".context"), { recursive: true });
    writeFileSync(join(repoDir, "src/index.js"), "export function scan(input) { return '[REDACTED]'; }\n");
    writeFileSync(join(repoDir, "AGENTS.md"), "Strip me in both arms\n");
    writeFileSync(join(repoDir, "CONTRIBUTORS.md"), "Strip me too\n");
    writeFileSync(join(repoDir, ".context/sig-index.json"), "{}\n");

    const dryJson = JSON.parse(execFileSync("node", [
      "bench/client-bench.mjs",
      "--dry-run",
      "--repo", repoDir,
      "--source-roots", "src",
      "--run-id", "unit-dry",
      "--out-dir", outRoot,
      "--tool-mode", "inline",
    ], { encoding: "utf8" }));

    assert.equal(dryJson.mode, "dry-run");
    assert.equal(dryJson.executedModelCalls, 0);
    assert.equal(dryJson.toolMode, "inline");
    assert.equal(dryJson.mcpEnv.ENABLE_TOOL_SEARCH, "false");
    assert.ok(dryJson.scratchVerify.ok, "Scratch pk-mcp verification must pass");
    assert.equal(dryJson.scratchVerify.strippedPresent.length, 0, `Expected AGENTS/CONTRIBUTORS/.context stripped, got ${JSON.stringify(dryJson.scratchVerify.strippedPresent)}`);
    assert.ok(!existsSync(join(outRoot, "unit-dry/mapping-and-metrics.json")), "dry-run must not fake run metrics");
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("Hardening (real-world full-stack): Bash heredoc/case fallback, all-caps HTTP verb guard, and production-over-test damping", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-fullstack-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "src/utils"), { recursive: true });
    mkdirSync(join(dir, "src/features/post"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"fullstack\"\n---\n# Fullstack\n");

    writeFileSync(join(dir, "scripts/snapshot.sh"), [
      "#!/usr/bin/env bash",
      "log() { printf '%s\\n' \"$*\"; }",
      "load_env() {",
      "  case \"$1\" in",
      "    prod) echo production ;;",
      "    *) echo dev ;;",
      "  esac",
      "}",
      "update_snapshot() {",
      "  cat <<EOF",
      "Updating snapshot archive",
      "inner_text_fn() {",
      "EOF",
      "  tool store file update",
      "}",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "src/features/post/types.ts"), "export type Post = { id: string; title: string };\n");
    writeFileSync(join(dir, "src/utils/update-check.ts"), [
      "export function findBlockedKeys(q: Record<string, unknown>) {",
      "  return Object.keys(q).filter(k => k === 'id');",
      "}",
      "export function checkPlainUpdate(req: Record<string, unknown>) {",
      "  return findBlockedKeys(req);",
      "}",
    ].join("\n") + "\n");
    writeFileSync(join(dir, "tests/update-check.test.mjs"), [
      "const update = () => ({ ok: true });",
      "const validation = () => ({ valid: true });",
      "export function checkPlainUpdate(req) {",
      "  // restrict POST /api/update: reject blocked keys, update only plain fields",
      "  const rejected = Object.keys(req).filter(k => k === 'id');",
      "  return { restrict: true, reject: rejected.length > 0, update: req };",
      "}",
      "export { update, validation };",
    ].join("\n") + "\n");

    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "fullstack",
      codeFiles: [
        "scripts/snapshot.sh",
        "src/features/post/types.ts",
        "src/utils/update-check.ts",
        "tests/update-check.test.mjs",
      ],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_file_outline", arguments: { path: "scripts/snapshot.sh" } },
      { name: "get_project_context", arguments: { query: "How does snapshot.sh update_snapshot work?" } },
      { name: "get_project_context", arguments: { query: "How does checkPlainUpdate restrict POST /api/update and reject keys?" } },
    ]);

    assert.equal(responses[2].result.isError, undefined, `Bash outline must not throw WASM error, got ${responses[2].result.content[0].text}`);
    const shOutline = JSON.parse(responses[2].result.content[0].text);
    const shSyms = shOutline.symbols.map(s => s.symbol);
    const updSpan = shOutline.symbols.find(s => s.symbol === "update_snapshot");
    assert.deepEqual([updSpan?.start, updSpan?.end], [9, 15], `update_snapshot spans its heredoc, got ${JSON.stringify(updSpan)}`);
    assert.ok(!shSyms.includes("inner_text_fn"), `A function-looking line inside a heredoc is text, got ${JSON.stringify(shSyms)}`);
    assert.ok(shSyms.includes("log") && shSyms.includes("load_env") && shSyms.includes("update_snapshot"), `Expected extracted bash functions, got ${JSON.stringify(shSyms)}`);

    const shCtx = JSON.parse(responses[3].result.content[0].text);
    assert.equal(shCtx.skippedFiles, undefined, `Bash scripts must not be skipped, got ${JSON.stringify(shCtx.skippedFiles)}`);
    assert.ok(shCtx.code.some(c => c.path === "scripts/snapshot.sh" && c.symbol === "update_snapshot"), `Expected snapshot.sh#update_snapshot, got ${JSON.stringify(shCtx.code.map(c => c.symbol))}`);

    const upCtx = JSON.parse(responses[4].result.content[0].text);
    const upSyms = upCtx.code.map(c => `${c.path}#${c.symbol}`);
    assert.ok(upSyms.includes("src/utils/update-check.ts#checkPlainUpdate"), `Expected checkPlainUpdate, got ${JSON.stringify(upSyms)}`);
    assert.ok(!upSyms.includes("src/features/post/types.ts#Post"), `Must not promote mixed-case Post from uppercase POST verb, got ${JSON.stringify(upSyms)}`);
    const prodAt = upSyms.indexOf("src/utils/update-check.ts#checkPlainUpdate");
    const testAt = upSyms.indexOf("tests/update-check.test.mjs#checkPlainUpdate");
    assert.ok(testAt === -1 || testAt > prodAt, `Test-file copy of checkPlainUpdate must rank after production code (damping), got ${JSON.stringify(upSyms)}`);
    assert.ok(!upSyms.includes("tests/update-check.test.mjs#update"), `Test file helper update must be damped below prod code, got ${JSON.stringify(upSyms)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bash heredoc file with a quoted (( still ends each function at its real closing brace (C23)", async () => {
  const { getFileAst } = await import("../dist/ast.js");
  const dir = mkdtempSync(join(tmpdir(), "mcp-c23-"));
  try {
    const abs = join(dir, "c23.sh");
    writeFileSync(abs, [
      "#!/usr/bin/env bash",
      "aa() {",
      '  echo "((" ; cat <<EOF ; echo "))"',
      "  }",
      "EOF",
      "}",
      "bb() {",
      "  echo bb",
      "}",
    ].join("\n") + "\n");
    const ast = await getFileAst(abs, "c23.sh");
    assert.deepEqual(ast.symbols.map(s => `${s.symbol}:${s.start}-${s.end}`), ["aa:2-6", "bb:7-9"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Phase 0: client-bench strips extra markdown, seeds project records, enforces budget flags, and score-blind validates/joins scorecards at $0", async () => {
  const clientMod = await import("../bench/client-bench.mjs");
  const scoreMod = await import("../bench/score-blind.mjs");
  const richMetrics = clientMod.formatClientMetricsMarkdown({
    generatedAt: "2026-11-27T00:00:00Z",
    model: "claude-sonnet-5-5",
    toolMode: "inline",
    stoppedEarly: false,
    byArm: {
      without_pk_mcp: clientMod.summarizeArmRuns([
        { arm: "without_pk_mcp", status: "success", retried: false, task: 1, plainSearchFavored: true, pkMcpCalls: 0, inputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 20, toolCalls: 2, durationMs: 1000, costUsd: 0.01, toolCounts: { Grep: 1, Read: 1 } },
      ]),
      with_pk_mcp: clientMod.summarizeArmRuns([
        { arm: "with_pk_mcp", status: "success", retried: false, task: 1, plainSearchFavored: true, pkMcpCalls: 1, inputTokens: 150, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 15, toolCalls: 1, durationMs: 700, costUsd: 0.008, toolCounts: { mcp__project_context__get_project_context: 1 } },
      ]),
    },
    runs: [
      { runIndex: 1, task: 1, plainSearchFavored: true, repeat: 1, arm: "without_pk_mcp", status: "success", retried: false, pkMcpCalls: 0, inputTokens: 200, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 20, toolCalls: 2, durationMs: 1000, costUsd: 0.01, toolCounts: { Grep: 1, Read: 1 } },
      { runIndex: 2, task: 1, plainSearchFavored: true, repeat: 1, arm: "with_pk_mcp", status: "success", retried: false, pkMcpCalls: 1, inputTokens: 150, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 15, toolCalls: 1, durationMs: 700, costUsd: 0.008, toolCounts: { mcp__project_context__get_project_context: 1 } },
    ],
  });
  assert.match(richMetrics, /## Per-Task Breakdown/);
  assert.match(richMetrics, /\| T1 \| plainSearchFavored \|/);

  const repoDir = mkdtempSync(join(tmpdir(), "mcp-phase0-repo-"));
  const seedDir = mkdtempSync(join(tmpdir(), "mcp-phase0-seed-"));
  const answersDir = mkdtempSync(join(tmpdir(), "mcp-phase0-ans-"));
  try {
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, "infra"), { recursive: true });
    writeFileSync(join(repoDir, "src/index.ts"), "export function verifyOwner(id: string) { return id.startsWith('usr_'); }\n");
    writeFileSync(join(repoDir, "README.md"), "Prose should be stripped.\n");
    writeFileSync(join(repoDir, "infra/NOTES.md"), "Infra prose should be stripped.\n");

    mkdirSync(join(seedDir, "docs/project/decisions"), { recursive: true });
    writeFileSync(join(seedDir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"seeded-test\"\narchitecture: \"docs/project/ARCHITECTURE.md\"\n---\n# Seeded\n");
    writeFileSync(join(seedDir, "docs/project/ARCHITECTURE.md"), "---\nschema: \"project-records/v1\"\nkind: \"architecture\"\nid: \"arch\"\ncode_refs: [{\"path\": \"src/index.ts\", \"verified_hash\": \"deadbeef0000\"}]\n---\n# Arch\n");

    const drySeeded = JSON.parse(execFileSync("node", [
      "bench/client-bench.mjs",
      "--dry-run",
      "--repo", repoDir,
      "--source-roots", "src,infra",
      "--strip-extra-markdown",
      "--seed-records-dir", seedDir,
      "--max-budget-usd", "25",
    ], { encoding: "utf8" }));
    assert.equal(drySeeded.maxBudgetUsd, 25);
    assert.ok(drySeeded.seedStats.removedMarkdownCount >= 2);
    assert.ok(drySeeded.seedStats.seededRecordsCount >= 1);
    assert.ok(drySeeded.scratchVerify.staleDocs.length >= 1, "Expected intentionally stale code_ref to trigger staleDocs alert in Track B dry-run");

    writeFileSync(join(answersDir, "a1b2c3.md"), "Task: 1\n\nChecks `usr_` prefix cleanly.\n");
    const parsedAns = scoreMod.parseBlindedAnswerFile(readFileSync(join(answersDir, "a1b2c3.md"), "utf8"), "a1b2c3.md");
    assert.equal(parsedAns.task, 1);
    assert.throws(() => scoreMod.parseBlindedAnswerFile("Task: 1\n\nArm: with_pk_mcp\n", "bad.md"));
    const judgeParsed = scoreMod.parseJudgeResponse("```json\n{\"score\":2,\"passedChecks\":[\"c1\"],\"missedChecks\":[],\"notes\":\"exact\"}\n```");
    assert.equal(judgeParsed.score, 2);

    const rubricPath = join(seedDir, "rubric.json");
    writeFileSync(rubricPath, JSON.stringify([{ task: 1, prompt: "What prefix?", checks: ["usr_ prefix"] }]));
    const judgeDry = JSON.parse(execFileSync("node", [
      "bench/score-blind.mjs",
      "--answers-dir", answersDir,
      "--rubric", rubricPath,
    ], { encoding: "utf8" }));
    assert.equal(judgeDry.mode, "dry-run");
    assert.equal(judgeDry.verifiedBlindedAnswers, 1);

    const { joinedData, markdown } = scoreMod.buildJoinedScorecard(
      {
        model: "claude-sonnet-5-5",
        toolMode: "inline",
        runs: [
          { answerId: "a1b2c3", task: 1, plainSearchFavored: true, arm: "with_pk_mcp", pkMcpCalls: 1, inputTokens: 100, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 10, toolCalls: 1, costUsd: 0.01 },
        ],
      },
      { grades: [{ answerId: "a1b2c3", task: 1, score: 2, passedChecks: ["usr_"], missedChecks: [], notes: "ok" }] },
    );
    assert.equal(joinedData.byArm.with_pk_mcp.full2, 1);
    assert.match(markdown, /Blinded Real-Client Scorecard/);

    const customSchedule = clientMod.buildRunSchedule([7, 8], 2);
    assert.deepEqual(
      customSchedule.map(s => [s.task, s.repeat, s.arm]),
      [
        [7, 1, "without_pk_mcp"],
        [7, 1, "with_pk_mcp"],
        [8, 1, "with_pk_mcp"],
        [8, 1, "without_pk_mcp"],
        [7, 2, "with_pk_mcp"],
        [7, 2, "without_pk_mcp"],
        [8, 2, "without_pk_mcp"],
        [8, 2, "with_pk_mcp"],
      ],
    );
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(seedDir, { recursive: true, force: true });
    rmSync(answersDir, { recursive: true, force: true });
  }
});

test("Phase 2: UPPER_SNAKE const & Bash sibling calls, prose-to-UPPER/Pascal guard, .d.ts damping, and filename boost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-phase2-fixes-"));
  try {
    mkdirSync(join(dir, "src/policies"), { recursive: true });
    mkdirSync(join(dir, "src/generated"), { recursive: true });
    mkdirSync(join(dir, "infra"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"phase2\"\n---\n# Phase 2\n");
    writeFileSync(join(dir, "src/policies/can-edit.ts"), [
      "export const RECORD_KEY = /^[a-z0-9-]{1,64}$/;",
      "export function canEdit(userId: string, recordKey: string) {",
      "  return RECORD_KEY.test(recordKey) && Boolean(userId);",
      "}",
    ].join("\n") + "\n");
    writeFileSync(join(dir, "src/generated/noise.d.ts"), "export interface USER { id: string }\nexport interface Profile { name: string }\n");
    writeFileSync(join(dir, "src/generated/meta.ts"), "export const USER = 'user';\nexport const MESSAGE = 'msg';\n");
    mkdirSync(join(dir, "src/shapes"), { recursive: true });
    writeFileSync(join(dir, "src/shapes/types.d.ts"), "export interface RECORD_KEY {\n  pattern: RegExp;\n}\n");
    mkdirSync(join(dir, "src/models"), { recursive: true });
    writeFileSync(join(dir, "src/policies/limits.ts"), "export const TTL = 60;\n");
    writeFileSync(join(dir, "src/models/profile.ts"), "export interface Profile {\n  name: string;\n}\n");
    writeFileSync(join(dir, "src/policies/access-guard.ts"), "export function guardAccess(userId: string, recordKey: string) {\n  return Boolean(userId) && recordKey.length > 0;\n}\n");
    writeFileSync(join(dir, "infra/release.sh"), [
      "#!/usr/bin/env bash",
      "readonly TAG_PATTERN='^v[0-9]+$'",
      "wait_ready() {",
      "  echo checking readiness",
      "}",
      "release_ref() {",
      "  local tag=$1",
      "  wait_ready",
      "}",
    ].join("\n") + "\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "phase2",
      codeFiles: [
        "src/policies/can-edit.ts",
        "src/generated/noise.d.ts",
        "src/generated/meta.ts",
        "src/shapes/types.d.ts",
        "src/models/profile.ts",
        "src/policies/limits.ts",
        "src/policies/access-guard.ts",
        "infra/release.sh",
      ],
    }));

    const responses = await runMcpSession(dir, [
      { name: "get_file_outline", arguments: { path: "src/policies/can-edit.ts" } },
      { name: "get_file_outline", arguments: { path: "infra/release.sh", includeCalls: true } },
      { name: "get_project_context", arguments: { query: "In can-edit.ts, what user and profile properties are checked and what is RECORD_KEY?" } },
      { name: "get_project_context", arguments: { query: "How does release.sh release_ref check readiness?" } },
      { name: "get_project_context", arguments: { query: "In can-edit.ts, which checks run on userId and recordKey?" } },
      { name: "get_project_context", arguments: { query: "What is TTL and how long does it last?" } },
    ]);

    const ownerOut = JSON.parse(responses[2].result.content[0].text);
    assert.ok(ownerOut.symbols.some(s => s.symbol === "RECORD_KEY" && s.kind === "const"), `Expected RECORD_KEY const, got ${JSON.stringify(ownerOut.symbols)}`);

    const shOut = JSON.parse(responses[3].result.content[0].text);
    const deployFn = shOut.symbols.find(s => s.symbol === "release_ref");
    assert.ok(deployFn?.calls?.includes("wait_ready"), `Expected bash sibling call wait_ready in release_ref.calls, got ${JSON.stringify(deployFn)}`);

    const retryOut = JSON.parse(responses[4].result.content[0].text);
    const retryCode = retryOut.code.map(c => `${c.path}#${c.symbol}`);
    assert.ok(retryCode.includes("src/policies/can-edit.ts#RECORD_KEY"));

    const ctxOwner = JSON.parse(responses[4].result.content[0].text);
    const ownerSyms = ctxOwner.code.map(c => `${c.path}#${c.symbol}`);
    assert.ok(ownerSyms.includes("src/policies/can-edit.ts#RECORD_KEY"), `Expected exact RECORD_KEY hit, got ${JSON.stringify(ownerSyms)}`);
    assert.ok(ownerSyms.includes("src/policies/can-edit.ts#canEdit"), `Expected canEdit, got ${JSON.stringify(ownerSyms)}`);
    assert.ok(!ownerSyms.some(s => s.includes(".d.ts")), `A .d.ts declaration must stay damped for a prose query, got ${JSON.stringify(ownerSyms)}`);
    assert.ok(!ownerSyms.includes("src/models/profile.ts#Profile"), `Prose "profile" must not match the type Profile, got ${JSON.stringify(ownerSyms)}`);
    assert.equal(ownerSyms[0], "src/policies/can-edit.ts#RECORD_KEY", `The UPPER_SNAKE constant named in the query must rank first, got ${JSON.stringify(ownerSyms)}`);
    assert.ok(!ownerSyms.some(s => s.includes("generated/")), `Generated/.d.ts/UPPER constants must not pollute lowercase prose queries, got ${JSON.stringify(ownerSyms)}`);

    const ctxDeploy = JSON.parse(responses[5].result.content[0].text);
    const deploySyms = ctxDeploy.code.map(c => `${c.path}#${c.symbol}`);
    const fileCtx = JSON.parse(responses[6].result.content[0].text);
    assert.equal(fileCtx.code[0]?.path, "src/policies/can-edit.ts", `A query that names can-edit.ts must rank its symbols first, got ${JSON.stringify(fileCtx.code.map(c => `${c.path}#${c.symbol}`))}`);
    const ttlCtx = JSON.parse(responses[7].result.content[0].text);
    assert.ok(ttlCtx.code.some(c => c.path === "src/policies/limits.ts" && c.symbol === "TTL"), `A short UPPER constant named in the query must be found, got ${JSON.stringify(ttlCtx.code.map(c => `${c.path}#${c.symbol}`))}`);
    assert.ok(deploySyms.includes("infra/release.sh#release_ref") && deploySyms.includes("infra/release.sh#wait_ready"), `Expected release_ref + callee wait_ready, got ${JSON.stringify(deploySyms)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Hardening regression tests (independent review of 50bea9e)
// ---------------------------------------------------------------------------

const REPO_ROOT = resolve("../..");

function materialiseConformanceCase(doc, c) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-conf-"));
  const files = new Map([
    [doc.codeFile.path, Buffer.from(doc.codeFile.content, "utf8")],
    ["PROJECT.md", Buffer.from(doc.defaultProject, "utf8")],
    ["knowledge-project.json", Buffer.from(JSON.stringify(c.catalog ?? doc.defaultCatalog), "utf8")],
  ]);
  for (const [rel, content] of Object.entries(c.files ?? {})) files.set(rel, Buffer.from(content, "utf8"));
  for (const [rel, content] of Object.entries(c.filesBase64 ?? {})) files.set(rel, Buffer.from(content, "base64"));
  for (const [rel, raw] of files) {
    mkdirSync(resolve(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), raw);
  }
  return dir;
}

function runCli(args, cwd) {
  try {
    return { code: 0, stdout: execFileSync("node", [CLI_DIST, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), stderr: "" };
  } catch (err) {
    return { code: err.status, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
  }
}

test("Hardening: shared drift conformance fixtures give the expected verdict (Node checker)", () => {
  const doc = JSON.parse(readFileSync(join(REPO_ROOT, "tools/drift-conformance.json"), "utf8"));
  assert.ok(doc.cases.length >= 70, "conformance corpus must not shrink");
  const wrong = [];
  for (const c of doc.cases) {
    const dir = materialiseConformanceCase(doc, c);
    try {
      const report = checkRepoDrift(dir);
      if (report.valid !== c.expectValid) wrong.push(`${c.name}: expected valid=${c.expectValid}, got ${report.valid}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  assert.deepEqual(wrong, []);
});

test("Hardening: drift verdict ignores git state (warning only), rejects unknown flags and a missing root", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-dirty-"));
  try {
    mkdirSync(join(dir, "src"));
    mkdirSync(join(dir, "docs/project/decisions"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "# P\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({ codeFiles: ["src/a.py"] }));
    writeFileSync(join(dir, "src/a.py"), "x = 1\n");
    const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "pipe" });
    const rec = join(dir, "docs/project/decisions/D-0001-x.md");
    const pin = () => writeFileSync(rec, `---\ncode_refs:\n  - path: src/a.py\n    verified_hash: ${sha256(readFileSync(join(dir, "src/a.py"))).slice(0, 12)}\n---\n# D\n`);
    pin();
    git("init", "-q", ".");
    git("add", "-A");
    git("commit", "-qm", "init");
    writeFileSync(join(dir, "src/a.py"), "x = 2\n");
    pin(); // hash is correct for the uncommitted content
    const report = checkRepoDrift(dir);
    assert.equal(report.valid, true, "a correct hash must pass before the change is committed");
    assert.ok(report.warnings?.some(w => w.reasons.some(r => r.includes("uncommitted change"))), "uncommitted edits are reported as warnings");

    writeFileSync(join(dir, "src/a.py"), "x = 3\n"); // now the pinned hash is wrong
    assert.equal(runCli(["drift", "--root", dir, "--strict"]).code, 1);
    for (const typo of ["--strcit", "-strict", "--Strict"]) {
      const res = runCli(["drift", "--root", dir, typo]);
      assert.equal(res.code, 1, `misspelled ${typo} must not exit 0 on a stale project`);
      assert.match(res.stderr, /Unknown option/);
    }
    assert.equal(runCli(["drift", "--root", join(dir, "nope"), "--strict"]).code, 1);
    assert.equal(runCli(["context", "--project", dir, "--query", "x", "--budget", "abc"]).code, 1);
    assert.equal(runCli(["outline", "src/a.py", "--project", dir, "--limit", "-1"]).code, 1);
    assert.equal(runCli(["range", "src/a.py", "0x1", "1", "--project", dir]).code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hardening: tools reject wrong argument types and never echo absolute paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-args-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "PROJECT.md"), "# P\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({ codeFiles: ["src/a.ts", "src/gone.ts"] }));
    writeFileSync(join(dir, "src/a.ts"), "export function a() { return 1; }\n");
    const bad = [
      { name: "get_project_context", arguments: { query: 123 } },
      { name: "get_project_context", arguments: { query: "a", budget: "100" } },
      { name: "get_project_context", arguments: { query: "a", budget: 0 } },
      { name: "get_project_context", arguments: { query: "a", dedup: "true" } },
      { name: "get_file_outline", arguments: { path: ["src/a.ts"] } },
      { name: "get_file_outline", arguments: { path: "src/a.ts", limit: 0.5 } },
      { name: "get_file_outline", arguments: { path: "src/a.ts", limit: "2" } },
      { name: "get_file_outline", arguments: { path: "src/a.ts", offset: -1 } },
      { name: "get_file_outline", arguments: { path: "src/a.ts", includeCalls: 1 } },
      { name: "read_code_range", arguments: { path: 5, start: 1, end: 1 } },
      { name: "read_code_range", arguments: { path: "src/gone.ts", start: 1, end: 1 } },
      { name: "get_file_outline", arguments: { path: "src/gone.ts" } },
    ];
    const good = [
      { name: "get_project_context", arguments: { query: "a", budget: 500, dedup: false } },
      { name: "get_file_outline", arguments: { path: "src/a.ts", limit: 100000, offset: 0, includeCalls: true } },
    ];
    const res = await runMcpSession(dir, [...bad, ...good]);
    const results = res.slice(2);
    bad.forEach((call, i) => {
      assert.equal(results[i].result.isError, true, `must be rejected: ${JSON.stringify(call)}`);
      assert.ok(!results[i].result.content[0].text.includes(dir), `error must not contain the absolute project path: ${results[i].result.content[0].text}`);
    });
    good.forEach((call, i) => assert.ok(!results[bad.length + i].result.isError, `must be accepted: ${JSON.stringify(call)}`));

    for (const catalog of ['{"codeFiles":"src/a.ts"}', '{"codeFiles":[1,null]}', '{"records":5}', "[]", "{broken"]) {
      writeFileSync(join(dir, "knowledge-project.json"), catalog);
      const [, , ctx, range] = await runMcpSession(dir, [
        { name: "get_project_context", arguments: { query: "anything here" } },
        { name: "read_code_range", arguments: { path: "PROJECT.md", start: 1, end: 1 } },
      ]);
      for (const r of [ctx, range]) {
        assert.equal(r.result.isError, true);
        assert.match(r.result.content[0].text, /^knowledge-project\.json/, `catalog ${catalog} must give a clear message, got: ${r.result.content[0].text}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hardening: budget bounds records + code + outlines together", async () => {
  const { buildProjectContext } = await import("../dist/records.js");
  for (const query of ["How does checkRepoDrift decide a record is stale?", "buildProjectContext", "What is the project scope?"]) {
    for (const budget of [500, 1000, 2000, 4000]) {
      const out = await buildProjectContext(REPO_ROOT, query, budget);
      const tokens = Math.ceil(JSON.stringify(out).length / 4);
      assert.ok(tokens <= budget, `"${query}" at budget ${budget} returned ~${tokens} tokens`);
      if (budget >= 2000) assert.ok(out.sources.length >= 1 && (out.code.length > 0 || out.outlines?.length > 0 || out.task === "facts"), "a normal budget still returns code or an outline");
    }
  }
  await assert.rejects(() => buildProjectContext(REPO_ROOT, "x", Number.NaN), /budget/);
  await assert.rejects(() => buildProjectContext(REPO_ROOT, "x", -5), /budget/);
});

test("Hardening: outlines cover enums, accessors, pointer returns, in-class methods and one-line containers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-outline-"));
  try {
    mkdirSync(join(dir, "src"));
    const files = {
      "src/t.ts": [
        "export enum Color { Red, Green }",
        "export class Shop {",
        "  constructor(private n: number) {}",
        "  get size(): number { return this.n; }",
        "  set size(v: number) { this.n = v; }",
        "  handler = () => { return 1; };",
        "  static make(): Shop { return new Shop(1); }",
        "  #priv() { return 3; }",
        "}",
        "export default function () { return 1; }",
        "export namespace NS { export function inner() { return 1; } }",
        "export abstract class A { abstract m(): void; }",
      ].join("\n") + "\n",
      "src/J.java": "class Shop {\n    interface Api { void call(); }\n    enum Color { RED; Color pick() { return RED; } }\n    record Point(int x, int y) {\n        Point { if (x < 0) throw new IllegalArgumentException(); }\n    }\n    @interface Marker {}\n}\n",
      "src/p.py": "import functools\n\n@functools.cache\ndef decorated(x):\n    return x\n\nclass Outer:\n    async def amethod(self):\n        def local():\n            pass\n        return local\n",
      "src/r.rs": "pub enum Color { Red }\npub trait Api { fn sig(&self); fn dflt(&self) {} }\nimpl Shop { pub fn new() -> Self { Shop {} } }\n",
      "src/c.c": "struct point { int x; };\ntypedef struct { int y; } anon_t;\nenum color { RED };\nchar *name(void) { return \"x\"; }\nint **matrix(void) { return 0; }\nint use(struct point *p) { return p->x; }\n",
      "src/cc.cpp": "class Shop {\npublic:\n  ~Shop() {}\n  int total() const { return 1; }\n  bool operator==(const Shop& o) const { return true; }\n};\nstruct Pod { int x; };\nint* ptr() { return nullptr; }\nenum class Color { Red };\n",
    };
    for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
    writeFileSync(join(dir, "PROJECT.md"), "# P\n");
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({ codeFiles: Object.keys(files) }));
    const res = await runMcpSession(dir, Object.keys(files).map(path => ({ name: "get_file_outline", arguments: { path } })));
    const outlines = Object.fromEntries(Object.keys(files).map((rel, i) => [rel, JSON.parse(res[2 + i].result.content[0].text).symbols]));
    const has = (rel, kind, symbol, parent) =>
      assert.ok(
        outlines[rel].some(s => s.kind === kind && s.symbol === symbol && (parent === undefined ? true : s.parent === parent)),
        `${rel}: expected ${kind} ${symbol}${parent ? ` with parent ${parent}` : ""}; got ${JSON.stringify(outlines[rel].map(s => [s.kind, s.symbol, s.parent]))}`,
      );
    has("src/t.ts", "enum", "Color");
    has("src/t.ts", "constructor", "constructor", "Shop");
    has("src/t.ts", "getter", "size", "Shop");
    has("src/t.ts", "setter", "size", "Shop");
    has("src/t.ts", "method", "handler", "Shop");
    has("src/t.ts", "method", "#priv", "Shop");
    has("src/t.ts", "function", "default");
    has("src/t.ts", "namespace", "NS");
    has("src/t.ts", "function", "inner");
    has("src/t.ts", "method", "m", "A");
    has("src/J.java", "method", "call", "Api");
    has("src/J.java", "method", "pick", "Color");
    has("src/J.java", "constructor", "Point", "Point");
    has("src/J.java", "annotation", "Marker");
    has("src/p.py", "function", "local", "amethod");
    assert.equal(outlines["src/p.py"].find(s => s.symbol === "decorated").start, 3, "a decorated function starts at its decorator");
    has("src/r.rs", "enum", "Color");
    has("src/r.rs", "function", "sig", "Api");
    has("src/r.rs", "function", "new", "Shop");
    has("src/c.c", "function", "name");
    has("src/c.c", "function", "matrix");
    has("src/c.c", "enum", "color");
    has("src/c.c", "typedef", "anon_t");
    assert.equal(outlines["src/c.c"].filter(s => s.symbol === "point").length, 1, "a struct is listed once, where it is defined, not at each use");
    has("src/cc.cpp", "method", "total", "Shop");
    has("src/cc.cpp", "method", "~Shop", "Shop");
    has("src/cc.cpp", "method", "operator==", "Shop");
    has("src/cc.cpp", "struct", "Pod");
    has("src/cc.cpp", "function", "ptr");
    has("src/cc.cpp", "enum", "Color");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Hardening: docs site only loads listed pages and server instructions do not push dedup", async () => {
  const html = readFileSync(join(REPO_ROOT, "docs/index.html"), "utf8");
  assert.match(html, /PAGES\.some\(p => p\.path === page\)/, "the route must be checked against the PAGES allow-list before fetch");
  const [init] = await runMcpSession(QUICKSTART_DIR, []);
  assert.doesNotMatch(init.result.instructions, /dedup=true on repeats/);
});

test("Part B: pk-mcp refs and get_project_context caller routing across TS, Python, Go, and Rust", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-poly-callers-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "PROJECT.md"), "---\nschema: \"project-records/v1\"\nkind: \"project\"\nid: \"poly-callers\"\n---\n# Poly Callers\n");
    const files = {
      "src/service.ts": [
        "export function computeTax(amount: number) {",
        "  return amount * 0.1;",
        "}",
        "",
        "export function billOrder(total: number) {",
        "  return computeTax(total);",
        "}",
        "",
        "export class Alpha {",
        "  save(value: number) {",
        "    return computeTax(value);",
        "  }",
        "}",
      ].join("\n") + "\n",
      "src/other.ts": [
        "import { Alpha } from './service';",
        "",
        "export class Beta {",
        "  save(value: number) {",
        "    return value + 1;",
        "  }",
        "}",
        "",
        "export function useAlpha(a: Alpha) {",
        "  return a.save(1);",
        "}",
        "",
        "export function useBeta(b: Beta) {",
        "  return b.save(2);",
        "}",
      ].join("\n") + "\n",
      "src/worker.py": [
        "def normalize_item(raw):",
        "    return raw.strip()",
        "",
        "class Processor:",
        "    def process(self, raw):",
        "        return normalize_item(raw)",
      ].join("\n") + "\n",
      "src/handler.go": [
        "package main",
        "",
        "func formatReply(msg string) string {",
        "\treturn msg",
        "}",
        "",
        "func HandleRequest(msg string) string {",
        "\treturn formatReply(msg)",
        "}",
      ].join("\n") + "\n",
      "src/engine.rs": [
        "pub fn score_entry(val: i32) -> i32 {",
        "    val + 1",
        "}",
        "",
        "pub fn evaluate_batch(val: i32) -> i32 {",
        "    score_entry(val)",
        "}",
      ].join("\n") + "\n",
    };
    for (const [rel, text] of Object.entries(files)) writeFileSync(join(dir, rel), text);
    writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({
      schema: "knowledge-project/v1",
      projectId: "poly-callers",
      codeFiles: Object.keys(files),
    }));

    const tsRefs = JSON.parse(runCli(["refs", "computeTax", "--project", dir], REPO_ROOT).stdout);
    assert.equal(tsRefs.schema, "knowledge-mcp-refs/v1");
    assert.match(tsRefs.note, /name-based.*not type-resolved/i);
    assert.ok(tsRefs.references.some(r => r.file === "src/service.ts" && r.enclosingSymbol === "billOrder" && r.line === 6));
    assert.ok(tsRefs.references.some(r => r.file === "src/service.ts" && r.enclosingSymbol === "save" && r.parent === "Alpha" && r.line === 11));

    const scopedRefs = JSON.parse(runCli(["refs", "computeTax", "--project", dir, "--path", "src/service.ts", "--limit", "1"], REPO_ROOT).stdout);
    assert.equal(scopedRefs.references.length, 1);
    assert.equal(scopedRefs.truncated, true);

    // Name-based collision check: `save` matches callers of both Alpha.save and Beta.save.
    const saveRefs = JSON.parse(runCli(["refs", "save", "--project", dir], REPO_ROOT).stdout);
    assert.ok(saveRefs.references.some(r => r.file === "src/other.ts" && r.enclosingSymbol === "useAlpha" && r.line === 10));
    assert.ok(saveRefs.references.some(r => r.file === "src/other.ts" && r.enclosingSymbol === "useBeta" && r.line === 14));

    const pyRefs = JSON.parse(runCli(["refs", "normalize_item", "--project", dir], REPO_ROOT).stdout);
    assert.ok(pyRefs.references.some(r => r.file === "src/worker.py" && r.enclosingSymbol === "process" && r.parent === "Processor" && r.line === 6));

    const goRefs = JSON.parse(runCli(["refs", "formatReply", "--project", dir], REPO_ROOT).stdout);
    assert.ok(goRefs.references.some(r => r.file === "src/handler.go" && r.enclosingSymbol === "HandleRequest" && r.line === 8));

    const rsRefs = JSON.parse(runCli(["refs", "score_entry", "--project", dir], REPO_ROOT).stdout);
    assert.ok(rsRefs.references.some(r => r.file === "src/engine.rs" && r.enclosingSymbol === "evaluate_batch" && r.line === 6));

    for (const badArgs of [
      ["refs", "--project", dir],
      ["refs", "computeTax", "--project", dir, "--limit", "0"],
      ["refs", "computeTax", "--project", dir, "--path", "../secret.ts"],
      ["refs", "computeTax", "--project", dir, "--path", "src/uncatalogued.ts"],
    ]) {
      const bad = runCli(badArgs, REPO_ROOT);
      assert.notEqual(bad.code, 0, `expected non-zero exit for ${badArgs.join(" ")}`);
      assert.doesNotMatch(bad.stderr + bad.stdout, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }

    const res = await runMcpSession(dir, [
      { name: "get_project_context", arguments: { query: "Who calls computeTax?" } },
      { name: "get_project_context", arguments: { query: "Who uses normalize_item?" } },
      { name: "get_project_context", arguments: { query: "Where is formatReply called?" } },
      { name: "get_project_context", arguments: { query: "Callers of score_entry" } },
      { name: "get_project_context", arguments: { query: "What does computeTax return?" } },
      { name: "get_project_context", arguments: { query: "Who calls noSuchFunctionAnywhere?" } },
    ]);

    const tools = res[1].result.tools.map(t => t.name);
    assert.deepEqual(tools, ["get_project_context", "get_file_outline", "read_code_range"], "Part B must not add a new MCP tool");

    const tsCtx = JSON.parse(res[2].result.content[0].text);
    assert.ok(tsCtx.code.some(c => c.path === "src/service.ts" && c.symbol === "billOrder" && c.line === 6));
    const pyCtx = JSON.parse(res[3].result.content[0].text);
    assert.ok(pyCtx.code.some(c => c.path === "src/worker.py" && c.symbol === "process" && c.line === 6));
    const goCtx = JSON.parse(res[4].result.content[0].text);
    assert.ok(goCtx.code.some(c => c.path === "src/handler.go" && c.symbol === "HandleRequest" && c.line === 8));
    const rsCtx = JSON.parse(res[5].result.content[0].text);
    assert.ok(rsCtx.code.some(c => c.path === "src/engine.rs" && c.symbol === "evaluate_batch" && c.line === 6));

    const defCtx = JSON.parse(res[6].result.content[0].text);
    assert.ok(defCtx.code.some(c => c.path === "src/service.ts" && c.symbol === "computeTax"), "non-caller query must still return definition");

    const fallbackCtx = JSON.parse(res[7].result.content[0].text);
    assert.equal(fallbackCtx.schema, "knowledge-mcp-context/v1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Part B: checked counts code_refs references identically in Node and Python drift reports", () => {
  const runPyDrift = root => {
    const script = join(REPO_ROOT, "tools/check_record_drift.py");
    try {
      return JSON.parse(execFileSync("python3", [script, "--root", root], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    } catch (err) {
      return JSON.parse(String(err.stdout || "{}"));
    }
  };
  for (const [label, root, expected] of [
    ["quickstart", QUICKSTART_DIR, 1],
    ["repo root", REPO_ROOT, 5],
  ]) {
    const nodeOut = JSON.parse(runCli(["drift", "--root", root], REPO_ROOT).stdout);
    const pyOut = runPyDrift(root);
    assert.equal(nodeOut.checked, pyOut.checked, `${label}: Node checked=${nodeOut.checked} must match Python checked=${pyOut.checked}`);
    assert.equal(nodeOut.checked, expected, `${label}: expected ${expected} checked code_refs`);
  }
});

test("Part B followup: table-driven caller-intent wording checks (positive and negative)", () => {
  const cases = [
    // Positive caller-intent phrasings (including singular "caller of" and "where X is invoked")
    { query: "Who calls computeTax?", expected: ["computeTax"] },
    { query: "Who calls Alpha.save() or Beta.save()?", expected: ["Alpha.save", "save", "Beta.save"] },
    { query: "Who uses is_body_allowed_for_status_code?", expected: ["is_body_allowed_for_status_code"] },
    { query: "Who invokes `#calculateRetryDelay`?", expected: ["#calculateRetryDelay"] },
    { query: "Who references validateHeader?", expected: ["validateHeader"] },
    { query: "What calls hashQueryKeyByOptions?", expected: ["hashQueryKeyByOptions"] },
    { query: "What invokes send_from_directory in flask?", expected: ["send_from_directory"] },
    { query: "Which functions use decodeBase64Url?", expected: ["decodeBase64Url"] },
    { query: "Which methods call formatReply in this service?", expected: ["formatReply"] },
    { query: "Which functions reference cleanPath in gin?", expected: ["cleanPath"] },
    { query: "Callers of score_entry", expected: ["score_entry"] },
    { query: "Trace every caller of splitRoutingPath", expected: ["splitRoutingPath"] },
    { query: "Find the direct caller of normalize_item", expected: ["normalize_item"] },
    { query: "List callers of solve_dependencies", expected: ["solve_dependencies"] },
    { query: "Find all usages of get_load_dotenv", expected: ["get_load_dotenv"] },
    { query: "Show references to QueryCache.build", expected: ["QueryCache.build", "build"] },
    { query: "Where is formatReply called?", expected: ["formatReply"] },
    { query: "Where is get_flat_models_from_fields used?", expected: ["get_flat_models_from_fields"] },
    { query: "Where is cloneDeep called in ky?", expected: ["cloneDeep"] },
    { query: "Show where detect_binary is invoked", expected: ["detect_binary"] },
    { query: "Find where cleanPath is called in gin", expected: ["cleanPath"] },
    { query: "Where are validateAndMerge and mergeHooks used?", expected: ["validateAndMerge", "mergeHooks"] },
    { query: "Show where cloneDeep or mergeHooks are referenced", expected: ["cloneDeep", "mergeHooks"] },

    // Negative phrasings that must NOT be routed as caller queries
    { query: "", expected: null },
    { query: "   ", expected: null },
    { query: "Where is calculateBudget?", expected: null },
    { query: "Where is cloneDeep defined?", expected: null },
    { query: "Where is cleanPath implemented?", expected: null },
    { query: "What does computeTax return?", expected: null },
    { query: "How does decodeBase64Url work?", expected: null },
    { query: "Which file defines splitRoutingPath?", expected: null },
    { query: "Which module exports QueryClient?", expected: null },
    { query: "Explain the memory usage of parseBuffer", expected: null },
    { query: "How does a mutable reference to State behave?", expected: null },
    { query: "When is detect_binary invoked during streaming?", expected: null },
    { query: "Is send_from_directory safe with user paths?", expected: null },
    { query: "What calls for strict drift checking in this repo?", expected: null },
    { query: "How do callers pass options to normalizeRetryOptions?", expected: null },
    { query: "Find the definition and implementation of hashQueryKeyByOptions", expected: null },
    { query: "What arguments does get_load_dotenv take?", expected: null },
  ];
  assert.ok(cases.length >= 30, `expected >= 30 test phrasings, got ${cases.length}`);
  for (const { query, expected } of cases) {
    assert.deepEqual(parseCallerIntent(query), expected, `query=${JSON.stringify(query)}`);
  }
});

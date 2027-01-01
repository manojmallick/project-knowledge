import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildProjectContext, resolveCatalogFile } from "../dist/records.js";
import { getFileAst } from "../dist/ast.js";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "pk-review-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
const catalog = (codeFiles, extra = {}) => JSON.stringify({ projectId: "review", codeFiles, ...extra });
const sha = body => createHash("sha256").update(body).digest("hex");

test("outline line numbers match a line-feed count when a file has U+2028, U+2029 or U+0085", async () => {
  const src = "// note still comment\u0085here\nconst a = 1;\nexport function target() {\n  return a;\n}\n";
  const dir = project({ "PROJECT.md": "# P\n", "knowledge-project.json": catalog(["src/a.ts"]), "src/a.ts": src });
  const abs = resolveCatalogFile(dir, "src/a.ts");
  const ast = await getFileAst(abs, "src/a.ts");
  const t = ast.symbols.find(s => s.symbol === "target");
  const lines = readFileSync(abs, "utf8").split(/\r?\n/);
  assert.ok(t, "target is outlined");
  assert.equal(lines[t.start - 1], "export function target() {");
  assert.equal(lines[t.end - 1], "}");
  assert.equal(ast.totalLines, lines.length);
});

test("outline line numbers match a line-feed count for a tree-sitter language and for a lone carriage return", async () => {
  const py = "# note here\ndef target():\n    return 1\n";
  const ts = "// a\rconst a = 1;\nexport function target() {\n  return a;\n}\n";
  const dir = project({
    "PROJECT.md": "# P\n",
    "knowledge-project.json": catalog(["pkg/m.py", "src/b.ts"]),
    "pkg/m.py": py,
    "src/b.ts": ts,
  });
  for (const [rel, want] of [["pkg/m.py", "def target():"], ["src/b.ts", "export function target() {"]]) {
    const abs = resolveCatalogFile(dir, rel);
    const ast = await getFileAst(abs, rel);
    const t = ast.symbols.find(s => s.symbol === "target");
    const lines = readFileSync(abs, "utf8").split(/\r?\n/);
    assert.ok(t, `${rel}: target is outlined`);
    assert.equal(lines[t.start - 1], want, rel);
  }
});

// A source file over 256 KiB, with an evidence record whose sourceDigests names it.
function evidenceProject(sourceBody, digest) {
  return project({
    "PROJECT.md": "# P\n",
    "knowledge-project.json": catalog([], { evidenceFiles: ["ev/e1.json"] }),
    "src/big.ts": sourceBody,
    "ev/e1.json": JSON.stringify({ id: "E-1", outcome: "passed", sourceDigests: { "src/big.ts": digest } }),
  });
}
const bigText = "export const v = 1;\n" + "// pad\n".repeat(60000); // about 360 KiB

test("a source file over 256 KiB whose digest matches is not reported as stale", async () => {
  assert.ok(Buffer.byteLength(bigText) > 256 * 1024);
  const r = await buildProjectContext(evidenceProject(bigText, sha(bigText)), "status", 4000);
  assert.equal(r.evidenceAlerts, undefined, JSON.stringify(r.evidenceAlerts));
});

test("a source file over 256 KiB whose digest differs is still reported as stale", async () => {
  const r = await buildProjectContext(evidenceProject(bigText, sha("something else")), "status", 4000);
  assert.deepEqual(r.evidenceAlerts, [{ id: "E-1", path: "ev/e1.json", status: "stale" }]);
});

test("a source file over 16 MiB cannot be checked, so it is reported as unverifiable rather than stale", async () => {
  const huge = Buffer.alloc(16 * 1024 * 1024 + 1, 0x20);
  const r = await buildProjectContext(evidenceProject(huge, sha(huge)), "status", 4000);
  assert.deepEqual(r.evidenceAlerts, [{ id: "E-1", path: "ev/e1.json", status: "unverifiable" }]);
});

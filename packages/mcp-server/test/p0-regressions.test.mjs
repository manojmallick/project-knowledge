import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { buildProjectContext, isBlockedPathSegment, resolveCatalogFile } from "../dist/records.js";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "pk-p0-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
const catalog = codeFiles => JSON.stringify({ projectId: "p0", codeFiles });

test("server entry loads the engine lazily, so initialize never waits on TypeScript or grammars", () => {
  // A client that sees the server `pending` at session start hides its tools for the whole session.
  for (const entry of ["dist/index.js", "dist/cli.js"]) {
    const src = readFileSync(resolve(entry), "utf8");
    const staticImports = src.split("\n").filter(l => /^import\s[^(]/.test(l) && !/^import type\s/.test(l));
    for (const line of staticImports) {
      assert.doesNotMatch(line, /\.\/(ast|records|pins|treesitter)\.js|["']typescript["']/, `${entry}: ${line}`);
    }
  }
});

test("budget bounds the echoed query and the entry record's stale reasons", async () => {
  const hugeQuery = await buildProjectContext(project({ "PROJECT.md": "# P\n", "knowledge-project.json": catalog([]) }), "x ".repeat(20000), 100);
  assert.ok(JSON.stringify(hugeQuery).length < 1200, `huge query echoed: ${JSON.stringify(hugeQuery).length} chars`);

  const refs = Array.from({ length: 300 }, (_, i) => ({ path: `missing/file${i}.ts`, verified_hash: "deadbeefdeadbeef" }));
  const dir = project({ "PROJECT.md": `---\ncode_refs: ${JSON.stringify(refs)}\n---\n# P\n`, "knowledge-project.json": catalog([]) });
  const r = await buildProjectContext(dir, "status", 100);
  assert.ok(JSON.stringify(r).length < 2000, `300 stale reasons: ${JSON.stringify(r).length} chars`);
  const entry = r.sources[0];
  assert.ok(entry.staleReasons.length <= 5);
  assert.equal(entry.staleReasons.length + entry.staleReasonsOmitted, 300);
});

test("a file removed from the catalog is not served, even when another file is evicted in the same pass", async () => {
  const dir = project({
    "PROJECT.md": "# P\n",
    "knowledge-project.json": catalog(["src/removed.ts", "src/b.ts", "src/c.ts"]),
    "src/removed.ts": "export function zebraQuokkaRemoved() { return 'REMOVED FILE BODY'; }\n",
    "src/b.ts": "export function bee() { return 1; }\n",
    "src/c.ts": "export function cee() { return 2; }\n",
  });
  const before = await buildProjectContext(dir, "zebraQuokkaRemoved function", 4000);
  assert.ok(before.code.some(c => c.path === "src/removed.ts"));
  writeFileSync(join(dir, "knowledge-project.json"), catalog(["src/b.ts", "src/c.ts"]) + "   ");
  writeFileSync(join(dir, "src/b.ts"), "export function bee() { return 1; }\0\n"); // now unparseable: evicted
  const after = await buildProjectContext(dir, "zebraQuokkaRemoved function", 4000);
  assert.deepEqual(after.code.map(c => c.path).filter(p => p === "src/removed.ts"), []);
  assert.doesNotMatch(JSON.stringify(after), /REMOVED FILE BODY/);
});

test("blocked path segments are refused whatever their case", () => {
  for (const seg of [".git", ".GIT", ".Git", "node_modules", "NODE_MODULES", ".env", ".ENV", ".Env.local"]) {
    assert.equal(isBlockedPathSegment(seg), true, seg);
  }
  for (const seg of ["src", "git", "environment.ts", ".github", "env"]) {
    assert.equal(isBlockedPathSegment(seg), false, seg);
  }
  const dir = project({
    "PROJECT.md": "# P\n",
    "knowledge-project.json": catalog([".GIT/config", ".ENV", "src/a.ts"]),
    ".git/config": "[core] secret\n",
    ".env": "KEY=1\n",
    "src/a.ts": "export const a = 1;\n",
  });
  assert.throws(() => resolveCatalogFile(dir, ".GIT/config"), /Unsafe relative path/);
  assert.throws(() => resolveCatalogFile(dir, ".ENV"), /Unsafe relative path/);
  assert.ok(resolveCatalogFile(dir, "src/a.ts").endsWith("src/a.ts"));
});

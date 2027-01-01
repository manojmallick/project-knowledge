// Indexing gaps: functions inside an upper-case constant, and calls made outside every symbol.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = resolve(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

const LOADS = Array.from({ length: 14 }, (_, i) => `  load${i + 1}() {\n    return persist();\n  },\n`).join("");
const HANDLERS =
  "export const HANDLERS = {\n  save() {\n    return persist();\n  },\n};\n\n" +
  `export const ROUTES = {\n${LOADS}};\n\n` +
  "export const config = {\n  reset() {\n    return persist();\n  },\n};\n";

const FILES = {
  "src/persist.ts": "export function persist() {\n  return 1;\n}\n",
  "src/handlers.ts": HANDLERS,
  "src/main.ts": 'import { persist } from "./persist";\n// persist() in a comment is not a call\npersist();\npersist();\nexport function later() {\n  return persist();\n}\n',
  "src/run.py": 'def main():\n    return 1\n\n# main() in a comment is not a call\nif __name__ == "__main__":\n    main()\n',
  "src/deploy.sh": '#!/bin/bash\nbuild() {\n  echo build\n}\nmain() {\n  build\n}\nmain "$@"\n',
};

function project(files = FILES) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-indexing-"));
  const all = { "PROJECT.md": "# P\n", ...files, "knowledge-project.json": JSON.stringify({ codeFiles: Object.keys(files) }) };
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const cli = (dir, ...args) => JSON.parse(execFileSync("node", [CLI, ...args, "--project", dir], { encoding: "utf8" }));
const cleanup = dir => rmSync(dir, { recursive: true, force: true });
const refsOf = (dir, symbol) => cli(dir, "refs", symbol, "--limit", "50").references.map(r => [r.file, r.enclosingSymbol, r.kind, r.line]);

test("functions inside an upper-case constant are indexed, however long the constant is", () => {
  const dir = project();
  try {
    const { symbols } = cli(dir, "outline", "src/handlers.ts");
    const byName = new Map(symbols.map(s => [s.symbol, s]));
    assert.equal(byName.get("HANDLERS")?.kind, "const", "a short upper-case constant is still a symbol");
    assert.equal(byName.get("save")?.kind, "method", "a method inside a short constant is indexed");
    for (let i = 1; i <= 14; i++) assert.equal(byName.get(`load${i}`)?.kind, "method", `load${i} inside a 45-line constant is indexed`);
    assert.equal(byName.has("ROUTES"), false, "a constant over 25 lines is not itself a symbol");
    assert.equal(byName.get("reset")?.kind, "method");
  } finally {
    cleanup(dir);
  }
});

test("caller lookup finds calls inside an upper-case constant", () => {
  const dir = project();
  try {
    const callers = refsOf(dir, "persist").filter(([file]) => file === "src/handlers.ts").map(([, sym]) => sym);
    assert.deepEqual(callers, ["save", ...Array.from({ length: 14 }, (_, i) => `load${i + 1}`), "reset"]);
  } finally {
    cleanup(dir);
  }
});

test("caller lookup finds calls made outside every symbol, once per file", () => {
  const dir = project();
  try {
    assert.deepEqual(
      refsOf(dir, "persist").filter(([file]) => file === "src/main.ts"),
      [["src/main.ts", "(module)", "module", 3], ["src/main.ts", "later", "function", 6]],
    );
    const main = cli(dir, "refs", "main").references;
    assert.deepEqual(
      main.map(r => [r.file, r.enclosingSymbol, r.kind, r.line, r.text]).sort(),
      [["src/deploy.sh", "(module)", "module", 8, 'main "$@"'], ["src/run.py", "(module)", "module", 6, "main()"]],
    );
    assert.deepEqual(refsOf(dir, "build"), [["src/deploy.sh", "main", "function", 6]], "calls inside symbols are unchanged");
  } finally {
    cleanup(dir);
  }
});

test("a caller question in get_project_context returns module-level callers", () => {
  const dir = project();
  try {
    const ctx = cli(dir, "context", "--query", "who calls main");
    assert.deepEqual(
      ctx.code.map(c => [c.path, c.symbol, c.line]).sort(),
      [["src/deploy.sh", "(module)", 8], ["src/run.py", "(module)", 6]],
    );
  } finally {
    cleanup(dir);
  }
});

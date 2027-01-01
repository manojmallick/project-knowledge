// `pk-mcp drift --explain` / `--propose`, and the pinned code get_project_context attaches.
// Expected hashes are computed here from the source lines, never taken from the code under test.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
const CLI = join(DIST, "cli.js");
const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 12);

const SAVE = "export function save(\n  { id, name }: Item,\n) {\n  write(id, name);\n}\n";
const SETTINGS = "export const retries = 3;\nexport const timeout = 500;\n";
const BIG = Array.from({ length: 90 }, (_, i) => `export function helper${i}() {\n  return ${i};\n}\n`).join("");
const savePin = { path: "src/save.ts", symbol: "save", verified_hash: digest(SAVE.trimEnd()) };

function project(refs, extraFiles = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-pins-"));
  const record = `---\ncode_refs: ${JSON.stringify(refs)}\n---\n\n# D-0001 Saving\n\nHow saving works.\n`;
  const files = {
    "PROJECT.md": "# P\n",
    "src/save.ts": SAVE,
    "src/settings.ts": SETTINGS,
    "src/big.ts": BIG,
    "src/run.sh": "run() {\n  echo ok\n}\n",
    "src/twice.py": "def twice():\n    return 1\n\ndef twice():\n    return 2\n",
    "docs/project/decisions/D-0001-x.md": record,
    ...extraFiles,
  };
  files["knowledge-project.json"] ??= JSON.stringify({
    codeFiles: Object.keys(files).filter(f => f.startsWith("src/")),
    records: [{ path: "docs/project/decisions/D-0001-x.md", topics: ["saving"] }],
  });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

const drift = (dir, ...args) => {
  const res = spawnSync("node", [CLI, "drift", "--root", dir, ...args], { encoding: "utf8" });
  return { code: res.status, json: res.stdout ? JSON.parse(res.stdout) : null, stderr: res.stderr };
};

function context(dir, query, budget = 4000) {
  const out = execFileSync("node", [CLI, "context", "--project", dir, "--query", query, "--budget", String(budget)], { encoding: "utf8" });
  return JSON.parse(out);
}

const cleanup = dir => rmSync(dir, { recursive: true, force: true });

test("drift --explain reports every reference with its status and line range", () => {
  const dir = project([
    savePin,
    { path: "src/settings.ts", verified_hash: digest(SETTINGS) },
    { path: "src/save.ts", symbol: "load", verified_hash: "0123456789ab" },
    { path: "src/twice.py", symbol: "twice", verified_hash: "0123456789ab" },
    { path: "src/run.sh", symbol: "run", verified_hash: "0123456789ab" },
    { path: "src/gone.ts", verified_hash: "0123456789ab" },
    { path: "src/big.ts", symbol: "helper2", verified_hash: "0123456789ab" },
    { path: "src/big.ts", verified_hash: "abc" },
  ]);
  try {
    const { code, json } = drift(dir, "--explain", "--strict");
    assert.equal(code, 1);
    assert.deepEqual(
      json.explanations.map(e => [e.path, e.symbol ?? null, e.status, e.startLine ?? null, e.endLine ?? null]),
      [
        ["src/save.ts", "save", "verified", 1, 5],
        ["src/settings.ts", null, "verified", null, null],
        ["src/save.ts", "load", "missing_symbol", null, null],
        ["src/twice.py", "twice", "ambiguous_symbol", null, null],
        ["src/run.sh", "run", "unverifiable_symbol", null, null],
        ["src/gone.ts", null, "missing_file", null, null],
        ["src/big.ts", "helper2", "stale_hash", 7, 9],
        ["src/big.ts", null, "short_hash", null, null],
      ],
    );
    assert.equal(json.explanations[0].actual_hash, savePin.verified_hash);
    assert.equal(drift(dir).json.explanations, undefined, "explanations appear only on request");
  } finally {
    cleanup(dir);
  }
});

test("drift --propose writes a reviewable proposal, changes no record, and its hashes verify", () => {
  const dir = project([
    { ...savePin, verified_hash: "000000000000" },
    { path: "src/settings.ts", verified_hash: "000000000000" },
  ]);
  const record = join(dir, "docs/project/decisions/D-0001-x.md");
  try {
    const before = readFileSync(record);
    const { code, json } = drift(dir, "--propose", "drift-proposals/proposal.json");
    assert.equal(code, 0);
    assert.deepEqual([json.applied, json.modifiedRecords, json.proposalFile], [false, [], "drift-proposals/proposal.json"]);
    assert.deepEqual(readFileSync(record), before);
    const proposal = JSON.parse(readFileSync(join(dir, "drift-proposals/proposal.json"), "utf8"));
    assert.deepEqual([proposal.schema, proposal.applied, proposal.requiresHumanReview], ["record-drift-proposal/v1", false, true]);
    const [entry] = proposal.staleRecords;
    assert.deepEqual(
      entry.changes.map(c => [c.path, c.symbol ?? null, c.proposedHash, c.canAutoPropose]),
      [["src/save.ts", "save", savePin.verified_hash, true], ["src/settings.ts", null, digest(SETTINGS), true]],
    );
    // A reviewer applying the proposed line gets a passing project.
    writeFileSync(record, readFileSync(record, "utf8").replace(/^code_refs: .*$/m, entry.proposedCodeRefsLine));
    assert.equal(drift(dir, "--strict").code, 0);
  } finally {
    cleanup(dir);
  }
});

test("drift --propose proposes nothing automatically for a symbol it cannot resolve", () => {
  const dir = project([{ path: "src/save.ts", symbol: "load", verified_hash: "0123456789ab" }]);
  try {
    drift(dir, "--propose", "drift-proposals/proposal.json");
    const [change] = JSON.parse(readFileSync(join(dir, "drift-proposals/proposal.json"), "utf8")).staleRecords[0].changes;
    assert.deepEqual([change.status, change.proposedHash, change.canAutoPropose], ["missing_symbol", null, false]);
  } finally {
    cleanup(dir);
  }
});

test("drift --propose refuses to overwrite records, the catalog, .git or a symlink", () => {
  const dir = project([{ ...savePin, verified_hash: "000000000000" }], { ".git/config": "[core]\n" });
  try {
    symlinkSync(join(dir, "PROJECT.md"), join(dir, "link.json"));
    const protectedFiles = ["PROJECT.md", "knowledge-project.json", "docs/project/decisions/D-0001-x.md", ".git/config"];
    const snapshot = () => protectedFiles.map(f => readFileSync(join(dir, f), "utf8"));
    const before = snapshot();
    for (const target of [
      "PROJECT.md", "project.md", "knowledge-project.json", "Knowledge-Project.json",
      "docs/project/decisions/D-0001-x.md", "Docs/Project/new.json", ".git/config", ".GIT/config", "link.json", ".",
    ]) {
      const res = drift(dir, "--propose", target);
      assert.equal(res.code, 1, `${target} must be refused`);
      assert.deepEqual(snapshot(), before, `${target} changed a protected file`);
    }
  } finally {
    cleanup(dir);
  }
});

/** Every file and symlink under the project, so "nothing was touched" can be asserted exactly. */
function tree(dir, base = dir, out = {}) {
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) out[abs.slice(base.length)] = `-> ${readlinkSync(abs)}`;
    else if (st.isDirectory()) tree(abs, base, out);
    else out[abs.slice(base.length)] = readFileSync(abs, "utf8");
  }
  return out;
}

const staleProject = extra => project([{ ...savePin, verified_hash: "000000000000" }], extra);

function assertRefused(dir, target, why) {
  const before = tree(dir);
  const res = drift(dir, "--propose", target);
  assert.equal(res.code, 1, `${why}: '${target}' must be refused, got ${JSON.stringify(res.json)?.slice(0, 160)}`);
  assert.deepEqual(tree(dir), before, `${why}: '${target}' changed the project`);
}

test("drift --propose writes only inside drift-proposals/", () => {
  const dir = staleProject();
  try {
    for (const target of ["proposal.json", "docs/proposal.json", "src/new.json", "drift-proposals", "Drift-Proposals/p.json"]) {
      assertRefused(dir, target, "outside the proposal directory");
    }
    assert.equal(drift(dir, "--propose", "drift-proposals/2026/p.json").code, 0, "a nested new file is allowed");
    assert.equal(drift(dir, "--propose", join(dir, "drift-proposals/absolute.json")).code, 0, "an absolute path inside is allowed");
  } finally {
    cleanup(dir);
  }
});

test("drift --propose never overwrites an existing source file or record", () => {
  const dir = staleProject({
    "drift-proposals/script.ts": "export const keep = 1;\n",
    "drift-proposals/record.md": "---\nstatus: accepted\n---\n# keep\n",
    "drift-proposals/data.json": '{"schema":"something-else/v1"}\n',
    "drift-proposals/broken.json": '{"schema":"record-drift-proposal/v1"',
  });
  try {
    for (const target of ["src/save.ts", "docs/project/decisions/D-0001-x.md", "PROJECT.md", "knowledge-project.json"]) {
      assertRefused(dir, target, "existing file outside the directory");
    }
    for (const name of ["script.ts", "record.md", "data.json", "broken.json"]) {
      assertRefused(dir, `drift-proposals/${name}`, "existing file without the proposal marker");
    }
  } finally {
    cleanup(dir);
  }
});

test("drift --propose refuses path traversal", () => {
  const dir = staleProject();
  const outside = `${dir}-escape.json`;
  try {
    for (const target of [
      "drift-proposals/../PROJECT.md", "drift-proposals/../src/save.ts", "drift-proposals/../new.json",
      `drift-proposals/../../${outside.split("/").pop()}`, `../${outside.split("/").pop()}`, outside,
    ]) {
      assertRefused(dir, target, "path traversal");
      assert.equal(existsSync(outside), false, `'${target}' created a file outside the project`);
    }
  } finally {
    cleanup(dir);
    rmSync(outside, { force: true });
  }
});

test("drift --propose refuses symlinks at every level", () => {
  const dir = staleProject({ "drift-proposals/keep.txt": "x\n" });
  const linkedDir = staleProject();
  try {
    symlinkSync(join(dir, "PROJECT.md"), join(dir, "drift-proposals/to-record.json"));
    symlinkSync(join(dir, "src"), join(dir, "drift-proposals/to-src"));
    symlinkSync(join(dir, "drift-proposals/absent.json"), join(dir, "drift-proposals/dangling.json"));
    for (const target of ["drift-proposals/to-record.json", "drift-proposals/to-src/new.json", "drift-proposals/dangling.json"]) {
      assertRefused(dir, target, "symlink");
    }
    symlinkSync(join(linkedDir, "docs/project"), join(linkedDir, "drift-proposals"));
    assertRefused(linkedDir, "drift-proposals/new.json", "the proposal directory is itself a symlink");
  } finally {
    cleanup(dir);
    cleanup(linkedDir);
  }
});

test("drift --propose treats a case-variant filename as the file it really is", () => {
  const dir = staleProject({ "drift-proposals/Notes.json": '{"keep":true}\n' });
  try {
    const caseInsensitive = existsSync(join(dir, "project.md"));
    for (const target of ["project.md", "SRC/SAVE.TS", "Docs/Project/decisions/d-0001-x.md"]) assertRefused(dir, target, "case variant");
    const res = drift(dir, "--propose", "drift-proposals/notes.json");
    // Same file on macOS and Windows (refused); a different, new file on a case-sensitive filesystem.
    assert.equal(res.code, caseInsensitive ? 1 : 0);
    assert.equal(readFileSync(join(dir, "drift-proposals/Notes.json"), "utf8"), '{"keep":true}\n');
  } finally {
    cleanup(dir);
  }
});

test("drift --propose replaces an earlier proposal", () => {
  const dir = staleProject();
  const out = join(dir, "drift-proposals/p.json");
  try {
    assert.equal(drift(dir, "--propose", "drift-proposals/p.json").code, 0);
    writeFileSync(join(dir, "src/save.ts"), SAVE.replace("write(id, name);", "write(name);"));
    assert.equal(drift(dir, "--propose", "drift-proposals/p.json").code, 0);
    const [change] = JSON.parse(readFileSync(out, "utf8")).staleRecords[0].changes;
    assert.equal(change.proposedHash, digest(SAVE.replace("write(id, name);", "write(name);").trimEnd()));
    assert.deepEqual(readdirSync(join(dir, "drift-proposals")), ["p.json"], "no temporary file is left behind");
  } finally {
    cleanup(dir);
  }
});

const pinnedBlocks = ctx => ctx.code.filter(c => c.pinnedBy);
const decision = ctx => ctx.sources.find(s => s.path.endsWith("D-0001-x.md"));

test("get_project_context attaches the pinned symbol body, and says when it no longer verifies", () => {
  const dir = project([savePin]);
  try {
    const clean = context(dir, "How does saving work?");
    assert.deepEqual(
      pinnedBlocks(clean).map(c => [c.path, c.symbol, c.start, c.end, c.hashVerified, c.pinnedBy, c.text]),
      [["src/save.ts", "save", 1, 5, true, "docs/project/decisions/D-0001-x.md", SAVE.trimEnd()]],
    );
    assert.deepEqual(decision(clean).verifiedCodeRefs, [savePin]);

    writeFileSync(join(dir, "src/save.ts"), SAVE.replace("write(id, name);", "write(id);"));
    const stale = context(dir, "How does saving work?");
    const [block] = pinnedBlocks(stale);
    assert.equal(block.hashVerified, false);
    assert.match(block.text, /write\(id\);/, "the live code is shown, not the pinned one");
    assert.deepEqual(decision(stale).verifiedCodeRefs ?? [], []);
  } finally {
    cleanup(dir);
  }
});

test("get_project_context attaches nothing for a pin that cannot be resolved", () => {
  const dir = project([{ path: "src/run.sh", symbol: "run", verified_hash: "0123456789ab" }]);
  try {
    const ctx = context(dir, "How does saving work?");
    assert.deepEqual(pinnedBlocks(ctx), []);
    assert.deepEqual(decision(ctx).verifiedCodeRefs ?? [], []);
  } finally {
    cleanup(dir);
  }
});

test("get_project_context attaches a small pinned file whole and outlines one over 200 lines", () => {
  const dir = project([
    { path: "src/settings.ts", verified_hash: digest(SETTINGS) },
    { path: "src/big.ts", verified_hash: digest(BIG) },
  ]);
  try {
    const ctx = context(dir, "How does saving work?");
    assert.deepEqual(
      pinnedBlocks(ctx).map(c => [c.path, c.symbol, c.hashVerified]),
      [["src/settings.ts", "(file)", true]],
    );
    const outline = ctx.outlines.find(o => o.path === "src/big.ts");
    assert.equal(outline.hashVerified, true);
    assert.equal(outline.completeSymbol, false);
    assert.equal(outline.innerSymbols[0].symbol, "helper0");
    assert.ok(ctx.omitted.some(o => o.startsWith("src/big.ts:pinned_code_exceeds_budget")));
  } finally {
    cleanup(dir);
  }
});

test("pinned code stays inside the response budget", () => {
  const long = `export function long() {\n${"  step();\n".repeat(150)}}\n`;
  const dir = project([{ path: "src/long.ts", symbol: "long", verified_hash: digest(long.trimEnd()) }], { "src/long.ts": long });
  try {
    for (const [budget, attached] of [[400, 0], [1200, 1]]) {
      const ctx = context(dir, "How does saving work?", budget);
      const size = JSON.stringify(ctx).length;
      assert.ok(size <= budget * 4, `budget ${budget}: response is ${size} chars, limit ${budget * 4}`);
      const blocks = pinnedBlocks(ctx);
      assert.equal(blocks.length, attached, `budget ${budget}: ${blocks.length} pinned bodies`);
      for (const block of blocks) assert.equal(block.text, long.trimEnd(), "a pinned body is never cut");
    }
  } finally {
    cleanup(dir);
  }
});

const pinnedOmissions = ctx => (ctx.omitted ?? []).filter(o => /:pinned_[a-z_]+$/.test(o));

test("a pinned symbol that does not fit is named once in omitted, with a reason", () => {
  const long = `export function long() {\n${"  step();\n".repeat(150)}}\n`;
  const dir = project([{ path: "src/long.ts", symbol: "long", verified_hash: digest(long.trimEnd()) }], { "src/long.ts": long });
  try {
    const ctx = context(dir, "How does saving work?", 400);
    assert.deepEqual(pinnedBlocks(ctx), []);
    assert.deepEqual(pinnedOmissions(ctx), ["src/long.ts#long:pinned_symbol_exceeds_budget"]);
  } finally {
    cleanup(dir);
  }
});

test("a pinned file that does not fit is named in omitted even when other code from it is attached", () => {
  const dir = project([{ path: "src/big.ts", verified_hash: digest(BIG) }]);
  try {
    const ctx = context(dir, "How does saving use helper7?");
    assert.ok(decision(ctx), "the pinning record is returned");
    assert.ok(ctx.code.some(c => c.path === "src/big.ts" && c.symbol === "helper7"), "the query attaches a symbol from the pinned file");
    assert.ok(!ctx.code.some(c => c.path === "src/big.ts" && c.symbol === "(file)"), "the whole file is not attached");
    assert.deepEqual(pinnedOmissions(ctx), ["src/big.ts:pinned_code_exceeds_budget"]);
  } finally {
    cleanup(dir);
  }
});

test("pinned omissions are kept when the omitted list is cut to its limit", () => {
  const fn = i => `export function step${i}() {\n${"  tick();\n".repeat(270)}}`;
  const many = `${[0, 1, 2, 3, 4].map(fn).join("\n\n")}\n`;
  const refs = [0, 1, 2, 3, 4].map(i => ({ path: "src/many.ts", symbol: `step${i}`, verified_hash: digest(fn(i)) }));
  const bigRecord = id => `# ${id} Saving\n\nHow saving works.\n\n${"Saving detail. ".repeat(1500)}\n`;
  const dir = project(refs, {
    "src/many.ts": many,
    "docs/project/decisions/D-0002-y.md": bigRecord("D-0002"),
    "docs/project/decisions/D-0003-z.md": bigRecord("D-0003"),
    "knowledge-project.json": JSON.stringify({
      codeFiles: ["src/save.ts", "src/settings.ts", "src/big.ts", "src/many.ts"],
      records: ["D-0001-x", "D-0002-y", "D-0003-z"].map(n => ({ path: `docs/project/decisions/${n}.md`, topics: ["saving"] })),
    }),
  });
  try {
    const ctx = context(dir, "How does saving work?");
    assert.ok(ctx.omitted.some(o => o.endsWith(":record_exceeds_budget")), "records were left out too");
    assert.deepEqual(
      pinnedOmissions(ctx).sort(),
      [0, 1, 2, 3, 4].map(i => `src/many.ts#step${i}:pinned_symbol_exceeds_budget`),
    );
    assert.ok(ctx.omitted.some(o => /^more_omitted:\d+$/.test(o)), "what was cut from the list is counted");
    assert.ok(ctx.omitted.filter(o => !o.startsWith("skipped_files:")).length <= 7);
  } finally {
    cleanup(dir);
  }
});

const keyBefore = (obj, a, b) => Object.keys(obj).indexOf(a) < Object.keys(obj).indexOf(b);

test("code under a stale pin is marked stale on the attachment and in the record's staleReasons", () => {
  const dir = project([savePin, { path: "src/settings.ts", verified_hash: digest(SETTINGS) }]);
  try {
    const clean = context(dir, "How does saving work?");
    for (const block of pinnedBlocks(clean)) {
      assert.equal(block.hashVerified, true);
      assert.equal("stale" in block || "pinStatus" in block, false, `${block.path} is verified and not marked stale`);
    }
    assert.equal(decision(clean).stale, false);

    writeFileSync(join(dir, "src/save.ts"), SAVE.replace("write(id, name);", "write(id);"));
    writeFileSync(join(dir, "src/settings.ts"), SETTINGS.replace("3", "5"));
    const ctx = context(dir, "How does saving work?");
    const blocks = pinnedBlocks(ctx);
    assert.deepEqual(blocks.map(c => [c.path, c.symbol]), [["src/save.ts", "save"], ["src/settings.ts", "(file)"]]);
    for (const block of blocks) {
      assert.equal(block.stale, true);
      assert.equal(block.pinStatus, "stale_hash");
      assert.equal(block.hashVerified, false);
      assert.ok(keyBefore(block, "stale", "text"), "the stale marker comes before the code");
    }
    const record = decision(ctx);
    assert.equal(record.stale, true);
    for (const block of blocks) {
      const label = block.symbol === "(file)" ? block.path : `${block.path}#${block.symbol}`;
      assert.ok(
        record.staleReasons.some(r => r.startsWith(`attached ${block.ref} ${label} is stale (stale_hash)`)),
        `staleReasons names ${block.ref}: ${JSON.stringify(record.staleReasons)}`,
      );
    }
  } finally {
    cleanup(dir);
  }
});

test("a short recorded hash and a stale outlined file are marked the same way", () => {
  const dir = project([
    { path: "src/settings.ts", verified_hash: "abc" },
    { path: "src/big.ts", verified_hash: "000000000000" },
  ]);
  try {
    const ctx = context(dir, "How does saving work?");
    const [settings] = pinnedBlocks(ctx);
    assert.deepEqual([settings.path, settings.stale, settings.pinStatus, settings.hashVerified], ["src/settings.ts", true, "short_hash", false]);
    const outline = ctx.outlines.find(o => o.path === "src/big.ts");
    assert.deepEqual([outline.stale, outline.pinStatus, outline.hashVerified], [true, "stale_hash", false]);
    const reasons = decision(ctx).staleReasons;
    assert.ok(reasons.some(r => r.startsWith(`attached ${settings.ref} src/settings.ts is stale (short_hash)`)), JSON.stringify(reasons));
    assert.ok(reasons.some(r => r.startsWith("outline of src/big.ts is stale (stale_hash)")), JSON.stringify(reasons));
  } finally {
    cleanup(dir);
  }
});

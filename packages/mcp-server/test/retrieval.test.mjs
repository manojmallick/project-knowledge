import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { buildProjectContext, isTestPath } from "../dist/records.js";

function project(files) {
  const dir = mkdtempSync(join(tmpdir(), "pk-retrieval-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  writeFileSync(join(dir, "PROJECT.md"), "# P\n");
  writeFileSync(join(dir, "knowledge-project.json"), JSON.stringify({ projectId: "r", codeFiles: Object.keys(files) }));
  return dir;
}

test("test files are recognised by each ecosystem's naming convention", () => {
  for (const p of ["context_test.go", "pkg/a_test.go", "tests/x.py", "a/test_client.py", "client_test.py", "FooTest.java", "FooTests.kt", "src/a.spec.ts", "__tests__/a.js"]) {
    assert.equal(isTestPath(p), true, p);
  }
  for (const p of ["context.go", "testing.py", "latest.java", "Contest.java", "protest.py", "src/attest.ts"]) {
    assert.equal(isTestPath(p), false, p);
  }
});

test("a method whose own name carries the query's concept surfaces without being named exactly", async () => {
  const filler = Array.from({ length: 120 }, (_, i) => `    def helper_${i}(self):\n        return ${i}\n`).join("");
  const dir = project({
    "pkg/sessions.py": [
      "class Session:",
      "    def resolve_redirects(self, resp, max_redirects=30):",
      "        history = []",
      "        while resp.is_redirect:",
      "            if len(history) >= max_redirects:",
      "                raise TooManyRedirects('Exceeded redirects')",
      "            history.append(resp)",
      "        return history",
      filler,
    ].join("\n"),
  });
  const r = await buildProjectContext(dir, "How does a session follow redirects and enforce the redirect limit", 4000);
  assert.ok(r.code.some(c => c.symbol === "resolve_redirects"), JSON.stringify(r.code.map(c => c.symbol)));
});

test("Go _test.go symbols do not crowd out the production code they exercise", async () => {
  const dir = project({
    "context.go": [
      "package gin",
      "type Context struct{ index int8; handlers []func() }",
      "// Abort prevents pending handlers in the chain from being called.",
      "func (c *Context) Abort() { c.index = abortIndex }",
      "// Next executes the pending handlers in the chain inside the calling middleware.",
      "func (c *Context) Next() { c.index++; for c.index < int8(len(c.handlers)) { c.handlers[c.index](); c.index++ } }",
      "// IsAborted reports whether the handlers chain was aborted.",
      "func (c *Context) IsAborted() bool { return c.index >= abortIndex }",
      "const abortIndex int8 = 63",
    ].join("\n"),
    "middleware_test.go": [
      "package gin",
      "func TestMiddlewareAbortHandlersChainAndNext(t *testing.T) { c := &Context{}; c.Abort(); c.Next() }",
      "func TestMiddlewareAbortHandlersChain(t *testing.T) { c := &Context{}; c.Abort() }",
      "func TestMiddlewareHandlersChainNext(t *testing.T) { c := &Context{}; c.Next() }",
    ].join("\n"),
  });
  const r = await buildProjectContext(dir, "What does aborting do to the remaining handlers in the middleware chain", 4000);
  assert.ok(r.code.length > 0);
  assert.equal(r.code[0].path, "context.go", JSON.stringify(r.code.map(c => `${c.path}#${c.symbol}`)));
});

test("candidates beyond the body cap go out as compact related pointers, never duplicating a body", async () => {
  const fn = i => [
    `export function routeHandler${i}(request: Request): Response {`,
    ...Array.from({ length: 30 }, (_, j) => `  const routeValue${j} = request.url.length + ${i * 100 + j}; // route handler body`),
    "  return new Response(String(routeValue0));",
    "}",
  ].join("\n");
  const files = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`src/route${i}.ts`, fn(i)]));
  const r = await buildProjectContext(project(files), "route handler request response", 4000);
  assert.ok(JSON.stringify(r).length <= 16000);
  assert.ok(Array.isArray(r.related) && r.related.length > 0, "expected related pointers");
  const bodies = new Set(r.code.map(c => `${c.path}#${c.symbol}`));
  for (const x of r.related) {
    assert.ok(x.path && x.symbol && x.start >= 1 && x.end >= x.start && typeof x.signature === "string");
    assert.ok(!bodies.has(`${x.path}#${x.symbol}`), `duplicate of a body: ${x.symbol}`);
  }
});

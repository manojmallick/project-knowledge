import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getFileAst } from "../dist/ast.js";

// Each fixture contains a `case` or a heredoc, which the bundled Bash grammar cannot parse, so the line-based
// fallback extracts the symbols. The expected ranges are the ones the grammar gives for the same functions.
async function outlineOf(lines) {
  const dir = mkdtempSync(join(tmpdir(), "shell-fallback-"));
  try {
    const abs = join(dir, "script.sh");
    writeFileSync(abs, lines.join("\n") + "\n");
    const ast = await getFileAst(abs, "script.sh");
    return ast.symbols.map(s => `${s.symbol}:${s.start}-${s.end}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SHEBANG = "#!/usr/bin/env bash";

test("shell fallback: an arithmetic shift does not hide the functions after it", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "shift_it() {",
    "  x=$((1 << shift_n))",
    '  echo "$x"',
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["shift_it:2-5", "after_fn:6-8", "case_fn:9-13"]);
});

test("shell fallback: an arithmetic shift with no spaces does not hide later functions", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "tight() {",
    "  y=$((1<<k))",
    "}",
    "tail_fn() {",
    "  echo t",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["tight:2-4", "tail_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: a shift by a named variable inside a statement-level (( )) is arithmetic", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "grow() {",
    "  (( size = 1 << shift ))",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["grow:2-4", "after_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: a here-string does not start a heredoc that swallows the file", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "read_it() {",
    "  read -r a <<< line",
    '  echo "$a"',
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["read_it:2-5", "after_fn:6-8", "case_fn:9-13"]);
});

test("shell fallback: a brace on the line after `name()` is part of the function", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "foo()",
    "{",
    "  echo foo",
    "}",
    "bar() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["foo:2-5", "bar:6-10"]);
});

test("shell fallback: `function name` with its brace on the next line", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "function baz",
    "{",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["baz:2-7"]);
});

test("shell fallback: a next-line brace with the body on that line ends on the same line", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "tiny()",
    "{ echo tiny; }",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["tiny:2-3", "case_fn:4-8"]);
});

test("shell fallback: a plain heredoc still ends at its delimiter", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "update_snapshot() {",
    "  cat <<EOF",
    "Updating snapshot archive",
    "EOF",
    "  tool store file update",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["update_snapshot:2-7", "after_fn:8-10", "case_fn:11-15"]);
});

test("shell fallback: a compound shift assignment is arithmetic, not a heredoc", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "grow() {",
    "  (( size <<= 1 ))",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["grow:2-4", "case_fn:5-9"]);
});

test("shell fallback: a tab-stripped heredoc (`<<-`) still ends at its delimiter", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "tabbed() {",
    "  cat <<-EOF",
    "\tbody line",
    "\tEOF",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["tabbed:2-6", "after_fn:7-9", "case_fn:10-14"]);
});

test("shell fallback: a real heredoc on the same line as an arithmetic shift is still detected", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "both() {",
    "  x=$((1 << n)); cat <<EOF",
    "body",
    "EOF",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["both:2-6", "after_fn:7-9", "case_fn:10-14"]);
});

test("shell fallback: arithmetic with nested parentheses is blanked as a whole", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "nest() {",
    "  y=$(( (a << n) + 1 ))",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["nest:2-4", "case_fn:5-9"]);
});

test("shell fallback: a double-quoted string that spans lines hides its braces", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    'is() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "expected: $2',
    'got:      $3"; fi; }',
    "later_fn() {",
    "  echo later",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["is:2-3", "later_fn:4-6", "case_fn:7-11"]);
});

test("shell fallback: a heredoc inside an eval string in single quotes is not a heredoc", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "show_it ()",
    "{",
    "  eval 'cat <<_ECHO_EOF",
    "$1",
    "_ECHO_EOF'",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["show_it:2-7", "after_fn:8-10", "case_fn:11-15"]);
});

test("shell fallback: an ANSI-C string with an escaped quote and braces inside is not code", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "ansi() {",
    "  printf '%s\\n' $'it\\'s { here'",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["ansi:2-4", "after_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: a function-like line inside a top-level quoted string is not a function", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    'msg="first line',
    "helper() {",
    'last line"',
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["after_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: quotes inside a command substitution inside double quotes keep their nesting", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "probe() {",
    '  echo "step $((n + 1)): $(tee "${dir}/x.json" | head -4)"',
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["probe:2-4", "after_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: a nested command substitution in double quotes keeps its quotes", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "probe() {",
    '  echo "x $(echo "}") y"',
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["probe:2-4", "after_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: a closing parenthesis inside a command substitution does not end it", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "probe() {",
    "  out=$( (ls -1) | wc -l ; echo } )",
    "}",
    "after_fn() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["probe:2-4", "after_fn:5-7", "case_fn:8-12"]);
});

test("shell fallback: a comment after a semicolon or ampersand with no space is a comment", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "one() {",
    "  start&# don't wait",
    "}",
    "two() {",
    '  run;# say "hi',
    "}",
    "pick() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["one:2-4", "two:5-7", "pick:8-12"]);
});

test("shell fallback: an apostrophe in a comment inside a multi-line command substitution is a comment", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "run() {",
    "  out=$(",
    "    # don't break here",
    "    echo hi",
    "  )",
    '  echo "$out"',
    "}",
    "pick() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["run:2-8", "pick:9-13"]);
});

test("shell fallback: an open parenthesis in a comment inside a multi-line command substitution is a comment", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "mm() {",
    "  x=$(",
    "    # an open ( paren",
    "    echo hi",
    "  )",
    '  echo "$x"',
    "}",
    "nn() {",
    "  echo nn",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["mm:2-8", "nn:9-11", "case_fn:12-16"]);
});

test("shell fallback: a shift two parentheses deep in $(( )) is arithmetic, not a heredoc", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "calc() {",
    "  x=$(( (a + (b << n)) ))",
    '  echo "$x"',
    "}",
    "after() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["calc:2-5", "after:6-8", "case_fn:9-13"]);
});

test("shell fallback: a shift on a continuation line of a multi-line $(( )) is arithmetic", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "calc() {",
    "  x=$((",
    "    1 << n",
    "  ))",
    '  echo "$x"',
    "}",
    "after() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["calc:2-7", "after:8-10", "case_fn:11-15"]);
});

test("shell fallback: a heredoc operator inside a parameter expansion in double quotes is text", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "pp() {",
    '  echo "${x:-a<<b}"',
    "}",
    "qq() {",
    "  echo qq",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["pp:2-4", "qq:5-7", "case_fn:8-12"]);
});

test("shell fallback: $$ followed by a single quote is not an ANSI-C quote", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "w1() {",
    "  echo $$'\\'",
    "}",
    "w2() {",
    "  echo w2",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["w1:2-4", "w2:5-7", "case_fn:8-12"]);
});

test("shell fallback: a heredoc after a quoted (( on the same line is still a heredoc", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "aa() {",
    '  echo "((" ; cat <<EOF ; echo "))"',
    "  }",
    "EOF",
    "}",
    "bb() {",
    "  echo bb",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["aa:2-6", "bb:7-9", "case_fn:10-14"]);
});

test("shell fallback: an escaped heredoc operator is not a heredoc", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "z1() {",
    "  cat \\<<EOF",
    "}",
    "z2() {",
    "  echo z2",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["z1:2-4", "z2:5-7", "case_fn:8-12"]);
});

test("shell fallback: heredoc delimiters with a backslash, a hyphen or quotes are read whole", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "emit() {",
    "  cat <<\\EOF",
    "{ body",
    "EOF",
    "}",
    "quoted() {",
    "  cat <<'END-X'",
    "{ body",
    "END-X",
    "}",
    "unquoted() {",
    "  cat <<END-X",
    "{ body",
    "END-X",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["emit:2-6", "quoted:7-11", "unquoted:12-16", "case_fn:17-21"]);
});

test("shell fallback: a heredoc body with a function-like line and a brace is data", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "emit() {",
    "  cat <<'EOF'",
    "helper() {",
    "}",
    "EOF",
    "}",
    "after() {",
    "  echo after",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["emit:2-7", "after:8-10", "case_fn:11-15"]);
});

test("shell fallback: a comment after a command with an apostrophe does not open a quote", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    "  echo a # don't",
    "}",
    "g() {",
    "  echo b",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-4", "g:5-7", "case_fn:8-12"]);
});

test("shell fallback: $# is a parameter, not a comment", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "check() { echo $#; }",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["check:2-2", "g:3-5", "case_fn:6-10"]);
});

test("shell fallback: a backslash escapes a double quote at top level", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    '  echo \\"',
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-4", "g:5-7", "case_fn:8-12"]);
});

test("shell fallback: an escaped quote inside double quotes does not end the string", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    '  echo "{\\"a\\": 1}"',
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-4", "g:5-7", "case_fn:8-12"]);
});

test("shell fallback: a single-quoted string that spans lines hides its braces", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    "  awk '",
    "  { print $1 }",
    "' file",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-6", "g:7-9", "case_fn:10-14"]);
});

test("shell fallback: a heredoc operator inside double quotes is text", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    '  echo "a << b"',
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-4", "g:5-7", "case_fn:8-12"]);
});

test("shell fallback: a heredoc that opens on a one-line function header is read", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "usage() { cat <<EOF",
    "}",
    "EOF",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["usage:2-5", "g:6-8", "case_fn:9-13"]);
});

test("shell fallback: a quoted << before a real heredoc on the same line does not hide it", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    '  echo "<<" ; cat <<EOF',
    "body }",
    "EOF",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-6", "g:7-9", "case_fn:10-14"]);
});

test("shell fallback: a rejected << before a real heredoc on the same line does not hide it", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    '  echo "<<x" ; cat <<EOF',
    "body() {",
    "EOF",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-6", "g:7-9", "case_fn:10-14"]);
});

test("shell fallback: a << inside a comment line is not a heredoc", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    "  # a << b",
    "  echo f",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-5", "g:6-8", "case_fn:9-13"]);
});

test("shell fallback: a single quote ending in a backslash closes the quote", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    "  echo 'a\\'",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-4", "g:5-7", "case_fn:8-12"]);
});

test("shell fallback: a heredoc delimiter followed by a redirect ends at the delimiter", async () => {
  assert.deepEqual(await outlineOf([
    SHEBANG,
    "f() {",
    "  cat <<EOF>out.txt",
    "body",
    "EOF",
    "}",
    "g() {",
    "  echo g",
    "}",
    "case_fn() {",
    '  case "$1" in',
    "    a) echo a ;;",
    "  esac",
    "}",
  ]), ["f:2-6", "g:7-9", "case_fn:10-14"]);
});

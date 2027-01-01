# CLI & Scripts Reference

All scripts run locally with Node 22+ and Python 3.10+ (standard library only) and make no external API calls.

---

## `pk-mcp` (Unified CLI)
Provided by [packages/mcp-server/src/cli.ts](../../packages/mcp-server/src/cli.ts):

```sh
node packages/mcp-server/dist/cli.js serve [--project .]
node packages/mcp-server/dist/cli.js context --query "<text>" [--project .] [--budget 4000]
node packages/mcp-server/dist/cli.js outline <path> [--project .] [--limit 150]
node packages/mcp-server/dist/cli.js range <path> <start> <end> [--project .]
node packages/mcp-server/dist/cli.js refs <symbol> [--project .] [--limit 25] [--path <rel>]
node packages/mcp-server/dist/cli.js drift [--root .] [--strict] [--explain] [--propose drift-proposals/<name>.json]
```

Unknown options are an error (exit 1), so a misspelled `--strict` cannot pass silently. `--budget` and `--limit` must be positive numbers and `<start>`/`<end>` whole line numbers. `refs` returns `{ file, enclosingSymbol, line }` entries by inverting extracted call names across the catalog, one per enclosing symbol; calls made outside every symbol (top-level script code, `if __name__ == "__main__":`) are one entry per file with `enclosingSymbol: "(module)"` and `kind: "module"` (`--path` optionally scopes to a catalogued file or prefix and uses relative paths only in errors); matching is name-based rather than type-resolved, so same-named methods from unrelated classes can match. `drift` reports checked `code_refs` references (matching `tools/check_record_drift.py`) and lists uncommitted edits to referenced files under `warnings`; warnings do not change the verdict.

## Benchmarks (`packages/mcp-server/bench/`)
- `node packages/mcp-server/bench/run.mjs --strict`: Runs offline MCP fixtures, polyglot AST checks, temp-dir drift sandboxes, and 1,000-file scale latency checks, exiting nonzero on any failure.
- `node packages/mcp-server/bench/external.mjs`: Benchmarks against pinned GitHub repositories (real-world recall and vs-answer-file token counts).
- `node packages/mcp-server/bench/client-bench.mjs --repo <dir> [--execute]`: Safe `--dry-run` setup and `pk-mcp` health check at `$0` model cost by default; opt-in `--execute` runs blinded paired Claude Code arms with `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`.

---

## `project_records.py`
Validates and initializes `project-records/v1` Markdown records (`PROJECT.md`, `SCOPE.md`, `ARCHITECTURE.md`, `ROADMAP.md`, `DECISIONS.md`, `work/`).

```sh
python3 tools/maintain-project-records/scripts/project_records.py validate --root .
python3 tools/maintain-project-records/scripts/project_records.py init --root . --project-id my-app --name "My App" --date 2026-11-25 --agents
```

---

## `sync_catalog.py`
Scans `sourceRoots` in `knowledge-project.json` (ignoring dot-directories and `node_modules`/`venv`/`dist`/`build` relative to the project root) and updates `codeFiles` in sorted order. `--root` defaults to the current directory.

```sh
python3 tools/sync_catalog.py [--root .] [--max-files N] [--check] [--allow-empty]
```

- Exits 2 without writing when `sourceRoots` is missing, not a list, empty, or names a directory that does not exist, is hidden or ignored, or lies outside the project.
- Never empties a non-empty `codeFiles` list unless `--allow-empty` is given.
- `--check` writes nothing and exits 1 when the catalog is out of date (used in CI).

---

## `check_record_drift.py`
Checks frontmatter `code_refs` SHA-256 prefixes (minimum 8 hex chars) in `PROJECT.md`, every `.md` file under `docs/project/`, the role paths named in `PROJECT.md`, and every `records[].path` in `knowledge-project.json`, rejecting path traversal and symlinks. Declared `evidence` files must exist. It fails closed: a `code_refs` line that is not valid frontmatter (indented, wrong case, before the opening `---`) is an error, not a skipped record, and a missing `--root` exits 2.

Managed records (those validated by `project_records.py`) must use the inline JSON form, one value per line: `code_refs: [{"path": "src/a.py", "verified_hash": "0c2863d70c1f"}]`. The YAML block-list form is accepted only in unmanaged Markdown files. `--refresh` rewrites the list as inline JSON, keeps extra fields on each item and the file's line endings, and refuses without writing when anything is malformed or missing.

Both this script and `pk-mcp drift` must give the verdicts recorded in `tools/drift-conformance.json`; add a case there before changing either parser.

**Symbol pins** (`{"path", "symbol", "verified_hash"}`, with `Parent.symbol` to disambiguate) are verified only by `pk-mcp drift`. The hash is SHA-256 over the symbol's whole lines (UTF-8 without BOM, line breaks normalised to LF, no trailing newline). Decorators, annotations and Rust attributes are inside the range; doc comments are not. This script has no parser:

- **Default:** every symbol pin is invalid.
- **`--defer-symbol-pins`:** symbol pins are listed under `deferred`, left out of `checked`, and announced on stderr as not verified. A missing file, unsafe path, empty symbol or short hash still fails. Whole-file pins are checked exactly as without the flag. It cannot be combined with `--refresh`.
- `--refresh` leaves symbol entries unchanged, lists them under `skippedSymbolPins` and exits 1.

`--propose <file>` (both checkers) writes only to a file inside `drift-proposals/` under the project root, for example `--propose drift-proposals/2026-11-30.json`. A relative path is read from the project root. It refuses anything outside that directory (including `..` and another letter case of the directory name), any symlink on the way, and any existing file unless it is an earlier proposal, recognised by `"schema": "record-drift-proposal/v1"`.

```sh
python3 tools/check_record_drift.py --root . --strict
python3 tools/check_record_drift.py --root . --refresh docs/project/decisions/D-0002-async-discount-pipeline.md
```

### CI setup

**Without symbol pins.** One step is enough, and it fails if someone adds a symbol pin:

```yaml
- run: python3 tools/check_record_drift.py --root . --strict
```

**With symbol pins.** Both steps are required, in the same required job. `--defer-symbol-pins` on its own verifies no symbol pin:

```yaml
- uses: actions/setup-node@v4
  with: { node-version: "22" }
- run: python3 tools/check_record_drift.py --root . --strict --defer-symbol-pins
- run: |
    npm --prefix path/to/project-knowledge/packages/mcp-server ci
    npm --prefix path/to/project-knowledge/packages/mcp-server run build
    node path/to/project-knowledge/packages/mcp-server/dist/cli.js drift --root . --strict
```

`pk-mcp drift --strict` alone also covers both kinds of pin. This repository has no symbol pins and runs both checkers without the flag.

---

## `egm_review.py`
Packages a stateless Goldfish audit prompt using `pk-mcp context`, `SCOPE.md`, and cited files. Never auto-accepts `status: "proposed"`.

```sh
python3 tools/egm_review.py <spec.md> [--root .] [--query "<text>"] [--round 1] [--prior-findings round1.md] \
  [--output packet.txt] [--exec-cmd "<cmd>"] [--findings-out findings.md] [--resolve findings.md]
```

The spec may also be given as `--spec <spec.md>`. The recorded verdict is taken from the last `Goldfish Audit Findings` section of the findings; verdict lines inside code fences, block quotes or indented examples are ignored, and conflicting verdicts are recorded as `UNKNOWN`.

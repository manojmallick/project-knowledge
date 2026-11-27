# Drafting, Review & Drift

To keep design proposals honest and catch documentation rot when code changes, pair **`code_refs` hash pinning** with stateless spec review.

---

## 1. Pinning Decisions to Code (`code_refs`)

Add `code_refs` to frontmatter in `PROJECT.md`, `docs/project/ARCHITECTURE.md`, or `docs/project/decisions/D-*.md` (inline JSON or YAML block list):

```yaml
code_refs: [{"path": "src/batch.py", "verified_hash": "905952f4f3c9"}]
```

Whenever `src/batch.py` changes without updating the decision record:
- `get_project_context` marks the record with `"stale": true` and `"staleReasons"`.
- `python3 tools/check_record_drift.py --root . --strict` reports stale/missing/invalid paths and exits nonzero.
- Missing or short (`< 8` hex chars) `verified_hash` values are also flagged as stale, and paths escaping the repo (`../`, symlinks, records `> 256 KiB`, code `> 1 MiB` or `> 16 KiB` per line) are rejected as invalid.

After human review and updating the decision prose, refresh its pinned hash:

```sh
python3 tools/check_record_drift.py --root . --refresh docs/project/decisions/D-0002-async-discount-pipeline.md
```

---

## 2. Stateless Goldfish Review (`egm_review.py`)

For independent spec critique in the spirit of Elephant-Goldfish prompting (Google DeepMind EGM), `tools/egm_review.py` packages a stateless prompt containing `SCOPE.md`, routed context via `pk-mcp context`, and three auditing lenses:

```sh
python3 tools/egm_review.py docs/project/decisions/D-0002-async-discount-pipeline.md --round 1
```

If using `--resolve <findings.md>`, `egm_review.py` appends the audit text to the spec and **never auto-accepts** `status: "proposed"` — human approval is required before marking a decision `accepted`.

---

## 3. CI Verification

Run unit tests, strict offline benchmarks, record schema validation, and drift checks (as in `.github/workflows/ci.yml`):

```sh
(cd packages/mcp-server && npm test && node bench/run.mjs --strict && node dist/cli.js drift --root ../.. --strict)
python3 -m unittest tools/test_python_tools.py -v
python3 -m unittest discover -s tools/maintain-project-records/scripts -p "test_*.py" -v
(cd examples/quickstart && python3 -m unittest discover -s tests -v)
python3 tools/maintain-project-records/scripts/project_records.py validate --root .
python3 tools/check_record_drift.py --root . --strict
```

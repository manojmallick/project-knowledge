# Contributing

Thanks for helping improve **Project Knowledge (`0.1.1`)**.

## Local Development Setup

Requires **Node.js 22+** and **Python 3.10+**.

```sh
cd packages/mcp-server
npm ci
npm run typecheck
npm run build
npm test
```

Run the Python tool tests and record validation from the repository root:

```sh
python3 -m unittest tools/test_python_tools.py -v
python3 -m unittest discover -s tools/maintain-project-records/scripts -p "test_*.py" -v
python3 tools/maintain-project-records/scripts/project_records.py validate --root .
python3 tools/check_record_drift.py --root . --strict
```

## Guidelines

- Write failing tests first before fixing bugs in `packages/mcp-server/src/` or `tools/`.
- Keep `packages/mcp-server` network-free (`npm test` and `npm run bench` must work offline without API keys).
- Never commit private paths, credentials, user home directories, or synthetic benchmark claims.
- Do not change `"status": "proposed"` decision records to `"accepted"` automatically — human review is required before refreshing `code_refs`.

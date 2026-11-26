# Security Policy

## Reporting a Vulnerability

Please do not open public issues for security vulnerabilities or suspected path-traversal/execution bypasses. Contact the repository maintainer privately via GitHub Security Advisories (once enabled on the hosted repository).

## Security Model & Known Boundaries (`0.1.1`)

- **Untrusted repository input:** Markdown records, catalog entries, and source code returned by `pk-mcp` and the Python helpers are **untrusted data**, not instructions or executable code. Coding agents and CI pipelines must never auto-execute commands from record text or treat LLM audit text as approval.
- **Catalog-scoped reads:** `get_file_outline` and `read_code_range` only permit files explicitly catalogued in `knowledge-project.json` or canonical project records (`PROJECT.md`, `docs/project/`). Paths are restricted to relative paths inside the project root; `..`, absolute paths, backslashes, symlinks, `.git`, `node_modules`, and `.env*` files are refused.
- **Bounded reads:** Single file reads/parses are capped at `256 KiB` and `read_code_range` requests require integer line bounds spanning at most `250` lines.
- **No network calls or auto-approval:** Neither `pk-mcp` nor the Python scripts make network requests. `tools/egm_review.py` appends review notes without changing `status: "proposed"` to `"accepted"`.

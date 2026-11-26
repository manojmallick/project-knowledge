# Overview

**Project Knowledge (`0.1.1`, early release)** gives AI coding assistants structured project memory (`project-records/v1`), bounded AST code slices via MCP (`pk-mcp`), and SHA-256 `code_refs` drift warnings — without loading entire repositories into chat history.

> **Security note:** Markdown records, catalog entries, and source code returned by `pk-mcp` are **untrusted input data**, not trusted instructions. Always review proposed edits, record status changes, and shell commands separately.

---

## What It Solves

1. **Cold-Start Context Loss:** Fresh agent sessions start without scope boundaries, architecture notes, or rejected decisions (`DECISIONS.md`).
2. **Oversized File Reads:** Reading large components or scanning dozens of files dumps unneeded lines into context. `get_file_outline` and `read_code_range` return compact symbol outlines and `<= 250`-line slices.
3. **Stale Decisions & False Completion Claims:** `code_refs` SHA-256 pinning (`check_record_drift.py`) flags when code changes after a decision was verified, and `project_records.py` separates implementation from validation and acceptance.

---

## Core Architecture

| Layer | Role | Mechanism |
| --- | --- | --- |
| **Canonical Records** | Structured scope, architecture, decisions, and worklogs | `PROJECT.md` + `docs/project/` validated by `tools/maintain-project-records/scripts/project_records.py` |
| **MCP Server & CLI** | Routed records, nested AST outlines, and catalog-scoped range reads | `packages/mcp-server` (`typescript` Compiler API + `web-tree-sitter` WASMs) |
| **Drift Guard** | Flags stale decisions and changed files on session start and in CI | `code_refs` SHA-256 prefixes checked in both `get_project_context` and `tools/check_record_drift.py` |
| **Goldfish Spec Audit** | Fresh-eyes spec review prompt packaging without auto-accepting verdicts | Optional `tools/egm_review.py` |

---

## When to Use It (and When Not To)

- **Large files and medium-to-large repos:** Call `get_project_context` once to load records, drift alerts, and bounded matching symbols. When a symbol or file is large (`outlines` returned instead of full body), follow up with `get_file_outline` and `read_code_range` (up to `250` lines per read).
- **Skip extra outline/range calls** when `get_project_context` already returned `completeSymbol: true` for your target function — calling `get_file_outline` + `read_code_range` afterward re-fetches code you already have.
- **Tiny `<10`-file repos:** Reading the few small source files directly can use fewer tokens than repeated `get_project_context` calls. Even on small repos, a single session-start `get_project_context` call (or CI check) still gives you `PROJECT.md` handoff memory and `code_refs` staleness checks; pass `dedup: true` on follow-up calls inside the same session if you want unchanged records and symbols omitted.

---

Next: [Install](install.md) →

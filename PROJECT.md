---
schema: "project-records/v1"
kind: "project"
id: "project-knowledge"
updated: "2027-01-01"
baseline: "release-0.1.0"
scope: "docs/project/SCOPE.md"
architecture: "docs/project/ARCHITECTURE.md"
roadmap: "docs/project/ROADMAP.md"
decisions: "docs/project/DECISIONS.md"
worklog: "docs/project/work/2027-01.md"
---
# Project Knowledge (`v0.1.1`)

Local TypeScript + Tree-sitter MCP server (`pk-mcp`), portable `project-records/v1` schema tools, and `code_refs` drift checking.

## Current State — 2026-12-03

- `packages/mcp-server` exposes `get_project_context` (with name-based caller-intent routing), `get_file_outline`, and `read_code_range` over stdio MCP (`1,429`-char schema + instructions, untouched 3-tool surface) and CLI (`pk-mcp serve|context|outline|range|refs|drift`).
- Offline replay and sandbox checks pass (`58/58` Node tests including `211` shared drift conformance cases, TS/Python/Go/Rust caller fixtures, Node/Python `checked` reference-count parity, and a `40`-phrasing caller-intent table test; `27/27` Python tool tests, `15/15` validator tests, `16/16` `bench/run.mjs --strict`, `24/24` pinned external repo probes, quickstart tests, paired `claude-sonnet-5-5` benchmarks, plus [head-to-head comparisons](docs/benchmarks/head-to-head-2026-11.md) across `Set 1` (`24`), `Set 2` (`20`), and held-out `Set 3` (`10`: `pk-mcp` `8/0/2`, corrected `Serena` `9/1/0`)).
- Symbol pins are verified by `pk-mcp drift` only (Python fails them, or defers them on request), and the indexer hang present since `0.1.0` is fixed: implemented and tested on Node `22` / Python `3.12` (macOS, and CI's commands on Linux in Docker), in draft pull request `#7`; GitHub CI failed at `npm audit` on `4e18481`, the lockfile was then updated (`W-20261201-002`), and CI passed on Linux and macOS at `3724d7a`, where a clean-clone gate also passed (`W-20261201-003`); not code-reviewed or accepted.
- Pinned code that does not fit is named in `omitted`; code under a stale pin is marked `stale`. Two `ast.ts` indexing gaps found in review (`W-20261203-001`) are fixed (`W-20261203-002`).
- `T7`/`T8` were run on `0b062e8` (6 per arm) and **failed** the pass rule: `T8` scored `1.33` with the server against `2.00` without; `T7` with the server stayed `6/6` full.
- Held-out baseline (6 new record tasks, 3 runs per arm, code of `0b062e8`): `1.67` with the server and `1.67` without. `T8` is now a development case, not a test.
- Rerun of the follow-up fix `614de4c` (on its own branch, 6 per arm): `HARMED` under `W-20261130-005`. Outside tasks `1.54` with the server, `1.88` without; pinned `1.75`/`1.75`; `T7` with the server `4/6` full. The owner accepted the verdict: `614de4c` is not merged; its branch is kept as a negative result (`W-20261130-008`).
- The six held-out tasks are retired as a test. Cause analysis of 24 lost points (`W-20261130-010`): 17 received but not used, 5 never received, 2 rubric or grader (both `T7`), 0 stopped early. No further fix until the owner has reviewed it.
- Repository remains `PRIVATE` with GitHub Pages disabled while iterating after hardening (`Roadmap` `Acceptance: accepted` for `0.1.x` scope; npm publishing remains out of scope).

Commit ids cited in these records predate a history rewrite; `W-20261130-011` maps them.

## Navigation

[Scope](docs/project/SCOPE.md) · [Architecture](docs/project/ARCHITECTURE.md) · [Roadmap](docs/project/ROADMAP.md) · [Decisions](docs/project/DECISIONS.md) · [Worklog](docs/project/work/2026-11.md) · [Worklog part 2](docs/project/work/2026-11-part-2.md) · [Worklog 2026-12](docs/project/work/2026-12.md)

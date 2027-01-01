# Raw results for the November 2026 head-to-head

Result files behind [head-to-head-2026-11.md](../head-to-head-2026-11.md), copied unchanged from the benchmark's output directory (`/tmp/bench-competitors`) on 2026-11-30.

| Folder | Report section | Contents |
| --- | --- | --- |
| `results_set1_before/` | 3.1, 3.3 | Set 1 before the three fixture corrections. `serena.json` is the run without Go; `serena_complete_24.json` includes Go. `cc_*.json` are the per-repository `claude-context-core` parts. |
| `results_set1_after/` | 3.2 to 3.4 | Set 1 after the corrections, including the whole-catalog size calculation (`repomix.json`) |
| `results_set2/` | 4 | Set 2. `serena.json` is the run **after** the scorer fix; `pk_mcp.json` is before caller lookup |
| `results_set2_partb/` | 4.2 note | pk-mcp on Set 2 after caller lookup (`71f415c`) |
| `results_set3/` | 5 | Held-out Set 3. `serena.json` is after the scorer fix |
| `before_namepath_fix/` | 4, 5 | Serena **before** the `name_path` scorer fix. `serena.json` duplicates `serena_set3.json` |

- pk-mcp's Set 1 files record the verdict as `matchStatus`; all others use `status`. Tokens are `outTok`.
- The question files are in `packages/mcp-server/bench/` (`external-repos.json`, `external-set2.json`, `external-set3.json`). `external-repos.json` is the corrected version.
- Not copied: virtual environments, vector caches, one-off driver scripts, and an earlier `results/` folder whose 14 files are identical to files in `results_set1_before/`.
- These are outputs only. Re-running them needs the pinned checkouts and each tool's setup, described in section 1 of the report.

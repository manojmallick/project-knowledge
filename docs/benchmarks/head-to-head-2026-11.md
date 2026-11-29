# Section 9.1 & Held-Out Head-to-Head Benchmark Report (November 2026)

Controlled comparison of `pk-mcp` (`v0.1.1` on the `hardening` branch) against **Serena MCP** (`2.1.1.dev0`), **`claude-context-core` (in-memory store + Ollama `nomic-embed-text`)** (`@zilliz/claude-context-core@0.1.16` with a custom in-memory hybrid store), **Aider RepoMap** (`0.86.2` at `map_tokens` `1024`, `2048`, and `4000`), **Search + 60-line Read**, and **Whole-Catalog Size Calculation** across **7 pinned open-source repositories** (`855` catalogued source files; `1,532,377` raw catalog tokens).

> [!IMPORTANT]
> **Methodological Disclosure — Scoring & Token Comparisons Are Indicative Only:**
> Each tool was driven and scored differently (`pk-mcp` single-call bounded `get_project_context` responses; `Serena` multi-call LSP `find_symbol` / `find_referencing_symbols` + regex fallback; `claude-context-core` top-10 RRF code chunks truncated at `5000` chars; `Aider RepoMap` signature outlines only; `Search + Read` 60-line grep slices; and **Whole-Catalog Size Calculation** via `ceil(bytes / 4)` without invoking the `repomix` tool). Because payload formats, call counts, and token estimation rules differ per harness, **token comparisons against `Serena` and `claude-context-core` are indicative only**.

**Raw result files:** [head-to-head-2026-11-raw/](head-to-head-2026-11-raw/README.md). Checked against them on 2026-11-30: summary rows, and the per-case tables in 3.3, 3.4, 4.4 and 5.2. Two Aider `2,048` cells were corrected to match (`FASTAPI-ROUTER` in 3.4 from `F` to `P`, `PARA-FLASK-DEBUG` in 4.4 from `F` to `X`); no summary row changed. Latency figures and the failure-by-case lists in section 6 were not re-checked.

**Suites covered:**
- **Set 1 (24 symbol/component lookup queries):** [`packages/mcp-server/bench/external-repos.json`](../../packages/mcp-server/bench/external-repos.json) — reported **BEFORE** and **AFTER** correcting three verified fixture errors against the pinned commits.
- **Set 2 (20 harder queries: 10 caller queries + 10 zero-word-overlap paraphrases):** [`packages/mcp-server/bench/external-set2.json`](../../packages/mcp-server/bench/external-set2.json) — split into `callers (10)` and `paraphrases (10)`. Note: `pk-mcp` numbers in §3–§4 reflect the pre-Part-B `hardening` baseline (`9a42bf5`/`03874a4`); **Serena** caller rows are shown both **BEFORE** and **AFTER** fixing an evaluation bug in [`bench/competitors/serena-mcp.mjs`](../../packages/mcp-server/bench/competitors/serena-mcp.mjs) that previously understated Serena.
- **Set 3 Held-Out Callers (10 new target symbols, varied wording):** [`packages/mcp-server/bench/external-set3.json`](../../packages/mcp-server/bench/external-set3.json) — frozen at `2026-11-29T16:16:00+01:00` (`mtime 16:15:54`) before running `pk-mcp` (`71f415c`) or `Serena`. Includes `pk-mcp` held-out (`8/0/2`), `Serena` BEFORE (`4/4/2`), and `Serena` AFTER script fix (`9/1/0`).

> **Set 2 Answer-Freeze Statement:** All 20 Set 2 queries, `targetSymbol` entries, verified caller symbol/path expectations, `answerFiles`, and paraphrased zero-overlap checks were verified directly against the pinned checkouts in `/tmp/mcp-ext-bench/*` and written/frozen to `packages/mcp-server/bench/external-set2.json` at `2026-11-29T13:50:32+01:00`, **before** any Set 2 tool benchmark ran (`search_read` ran first at `13:51:46`, `pk-mcp` at `13:52:25`, `aider` at `13:52:30`, whole-catalog size calculation at `13:53:28`, `serena` at `13:57:25`, and `claude-context-core` completed at `14:24:43`). All 10 paraphrased queries were verified programmatically to share zero exact words and zero 4-character stems with their target symbol name, file path, doc comments, and implementation lines.

> **Set 3 Construction & Scoring Method Statement:** Expected callers for Set 3 were prepared before running any tool on Set 3 by (1) regex search (`\b<symbol>\s*\(`) across catalogued files, (2) reading surrounding source lines directly against the pinned checkouts, and (3) mapping each matched call line to its enclosing AST symbol using **this project's own AST parser (`getFileAst`)**. Scoring credits an enclosing caller function at **any level** of `Serena`'s returned `name_path` (all path segments in `serena-mcp.mjs`, matching `pk-mcp`'s AST enclosing-symbol output). Wait on `pk-mcp` re-runs: after observing the 2 held-out wording misses and fixing `parseCallerIntent`, Set 3 was no longer held-out, so **`8 full / 0 partial / 2 fail` remains the frozen held-out Set 3 score** and `pk-mcp` was not re-run or re-quoted on Set 3.

---

## 1. Setup Steps & How Each Tool Was Driven

| Tool / Baseline | Version & Runtime | Setup Steps Required | How Driven (Calls, Settings & Token Accounting) |
| --- | --- | --- | --- |
| **`pk-mcp`** | `project-knowledge-mcp@0.1.1` (`node` + `web-tree-sitter` WASM, built via `npm run build`) | Zero external services or language servers. Per-repo overlay `PROJECT.md` + `knowledge-project.json` generated deterministically from `sourceRoots` / `extensions` / `excludePatterns` (no manual `code_refs` seeded). | Spawned once per repo over stdio MCP (`packages/mcp-server/dist/index.js --project <repo>`). 1 call per query: `get_project_context({ query })` with default response budget (`4000` tok). Evaluated on symbols/paths present in returned `code` + `outlines` via `evaluateCaseExpectations` (`bench/external.mjs`). |
| **`Serena`** | `serena-agent==2.1.1.dev0` (`uv` venv), `go 1.27.4` (`brew install go`), `gopls v0.24.0`, `rust-analyzer 1.93.1` | Installed `serena-agent` in isolated venv. Before installing Go + `gopls`, all 4 `gin` queries failed initialization (`language server manager is not initialized`). Ran `serena project create --language typescript\|python\|go\|rust` per repo, added Homebrew/Go/`cargo` bins to `PATH`, and spawned `serena start-mcp-server --context ide --agent-interface tools`. | Multi-call stdio MCP (`bench/competitors/serena-mcp.mjs`). Set 1 & Set 2 paraphrases: up to 4 `find_symbol(name_path_pattern, include_body=true, max_answer_chars=12000)` calls (retrying `include_body=false, depth=1` if truncated), falling back to `search_for_pattern(substring_pattern, context_lines_before=2, context_lines_after=20)` when no symbol matched. Set 2 & Set 3 callers (`kind="caller"`): `find_symbol(targetSymbol, include_body=false)` followed by `find_referencing_symbols(name_path, relative_path, max_answer_chars=24000)` on up to 2 defining matches (plus `search_for_pattern` fallback if empty). Corrected scorer credits every segment of returned `name_path` (e.g. `createInstance/extend` credits both `createInstance` and `extend`; `QueryCache/build/queryHash[0]` credits `build`); **tokens (`Math.ceil(bytes / 4)`) across multi-step tool outputs are indicative only**. |
| **`claude-context-core` (in-memory + Ollama `nomic-embed-text`)** | `@zilliz/claude-context-core@0.1.16`, Ollama `0.23.4` (`nomic-embed-text`) | Uses the core library (`@zilliz/claude-context-core`), a custom in-memory cosine + sparse RRF vector store (`MemoryHybridVectorDB`), and a local Ollama embedding model (`nomic-embed-text`, `batchSize=32`) with `AstCodeSplitter(2500, 300)` instead of stock Milvus/Zilliz Cloud (`@zilliz/claude-context-mcp`). `AstCodeSplitter` fell back to `splitTextRange` on `>32 KiB` files (`tree-sitter@0.21.1` buffer limit). Full 7-repo cold Ollama indexing (`3,159` chunks across `855` files) took **`1,521.5s` (`25.4 min`)**; per-repo vectors cached on disk. | 1 `ctx.semanticSearch(repoDir, query, topK=10, threshold=0.3)` call per query (RRF `k=100`), truncated at `5000` chars per chunk (`bench/competitors/claude-context.mjs`). Symbols overlapping returned `[startLine, endLine]` ranges extracted via `getFileAst`. **Chunk-based token counts (`ceil(bytes / 4)`) are indicative only.** |
| **`Aider RepoMap`** | `aider-chat==0.86.2`, `grep-ast`, `tree-sitter-language-pack` (`uv` venv) | Installed Python package + tree-sitter parsers in isolated venv (`bench/competitors/aider-repomap.py`). Uses `git ls-files` per repo filtered to catalog extensions/`sourceRoots`/`excludePatterns`. | `RepoMap(root, Model("gpt-4o"), map_tokens=B).get_repo_map(set(), catalogFiles, mentioned_fnames, mentioned_idents)` evaluated at `1024`, `2048`, and `4000` tokens. Returns signature/definition outlines **without function bodies**; evaluated by regex `\b<symbol>\b` and path substring. |
| **`Search + 60-line Read`** | Built-in Node regex + AST helper | Zero external setup (`bench/competitors/search-read.mjs`). | Offline grep scoring definitions (`10` pts), exact word hits (`3` pts), and filename/path hints (`3`/`8` pts), taking top `3` files and slicing a `60`-line window (`[bestLine - 10, bestLine + 49]`) serialized as JSON (`ceil(bytes/4)` tokens). |
| **`Whole-Catalog Size Calculation`** | Raw size arithmetic (`bench/competitors/repomix-catalog.py`) | Zero external setup; **does not run the `repomix` CLI**. | Computes raw token size (`ceil(bytes/4)`) across all catalogued files per repository (`100%` recall upper bound by definition whenever context fits). |

---

## 2. Three Verified Fixture Errors Fixed Between Set 1 BEFORE and AFTER

Verified directly against the pinned commits under `/tmp/mcp-ext-bench/*`:

1. **`FLASK-CTX` (`pallets/flask @ 49943b5a9441`):** Flask `3.2` merged `RequestContext` into `AppContext` (`src/flask/ctx.py:286-288`: `"Merged with AppContext"`). `class RequestContext` does not exist at `49943b5a`. Fixed query to `"How do AppContext and has_request_context work?"` with `expectAnySymbol: ["AppContext", "has_request_context"]` (`answerFiles: ["src/flask/ctx.py"]`).
2. **`KY-RETRY` (`sindresorhus/ky @ 3541888878c4`):** `calculateRetryDelay` does not exist at `35418888`. The exported timing helper is `calculateRetryTimingDelay` in `source/core/retry-timing.ts:151`, called by private `Ky.#calculateRetryDelay` (`source/core/Ky.ts:688`). Fixed query to `"How does retry or calculateRetryTimingDelay work?"`, updated `calculateRetryDelay` -> `calculateRetryTimingDelay` in `expectAnySymbol: ["retry", "calculateRetryTimingDelay", "HTTPError"]`, and added `source/core/retry-timing.ts` to `answerFiles` (keeping `HTTPError` unchanged).
3. **`HONO-ROUTER` (`honojs/hono @ 9c2f29484984`):** The query `"How does RegExpRouter or SmartRouter match routes?"` never asks for `TrieRouter`. Removed `TrieRouter` from `expectAnySymbol` (`["RegExpRouter", "SmartRouter"]`) and `src/router/trie-router/router.ts` from `answerFiles`.

---

## 3. Set 1 Results: BEFORE vs AFTER (24 Cases, 7 Pinned Repos)

*(Reminder: different tools return different shapes — full bodies vs outlines vs raw chunks — so token counts for `Serena` and `claude-context-core` are indicative only.)*

### 3.1 Set 1 Summary — BEFORE Fixture Corrections

| Tool | Full | Partial | Failed | Mean Tokens *(indicative)* | Median Tokens *(indicative)* | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **`pk-mcp` (hardening pre-Part-B)** | **18** | 6 | **0** | **1,559** | **1,282** | Zero failures; 3 of 6 partials were the fixture bugs fixed below (`KY-RETRY`, `HONO-ROUTER`, `FLASK-CTX`); `16/4/0` on 20 non-Go cases |
| **`Serena` (`Go 1.27.4` + `gopls`)** | 17 | 6 | 1 | 2,087 | 1,950 | `KY-RETRY` failed (`calculateRetryDelay` non-existent, `retry` missed); `16/3/1` on 20 non-Go cases |
| **`Serena` (without Go/`gopls`)** *(pre-setup)* | 16 | 3 | 5 | 2,222 *(non-err 20)* | 2,050 *(non-err 20)* | 4 `gin` failures were Go setup errors (`language server manager is not initialized`), plus `KY-RETRY` fail |
| **`Aider RepoMap (4000)`** | 13 | 9 | 2 | 3,608 | 3,553 | Signature outlines only (no function bodies) |
| **`Aider RepoMap (2048)`** | 11 | 9 | 4 | 1,846 | 1,834 | Signature outlines only |
| **`claude-context-core` (in-memory + Ollama `nomic-embed-text`)** | 9 | 11 | 4 | 5,798 | 5,996 | Hybrid dense+sparse top-10 chunks; `4/4` failures in `ripgrep` (2) and `tanstack-query` (2) |
| **`Search + 60-line Read`** | 8 | 12 | 4 | 1,501 | 1,585 | Top-3 grep windows |
| **`Aider RepoMap (1024)`** | 8 | 8 | 8 | 917 | 935 | Tight outline budget drops multi-file symbols |
| **`Whole-Catalog Size Calculation`** | 24 | 0 | 0 | 222,582 | 203,471 | Arithmetic catalog sum (`ceil(bytes/4)`; max `470,673` tok on `tanstack-query`) |

### 3.2 Set 1 Summary — AFTER Fixture Corrections

| Tool | Full | Partial | Failed | Mean Tokens *(indicative)* | Median Tokens *(indicative)* | Mean / Median Latency |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **`pk-mcp` (hardening pre-Part-B)** | **20** | **4** | **0** | **1,565** | **1,282** | `206.7ms` / `16.1ms` *(cold; warm median `9.6ms`)* |
| **`Serena` (`Go 1.27.4` + `gopls`)** | 19 | 5 | **0** | 2,089 | 1,950 | `1,973.3ms` / `816.8ms` *(re-run after script fix; up to `11,693ms` on `tanstack-query`)* |
| **`Aider RepoMap (4000)`** | 13 | 9 | 2 | 3,530 | 3,502 | `260.3ms` / `86.6ms` *(outlines only)* |
| **`Aider RepoMap (2048)`** | 11 | 9 | 4 | 1,905 | 1,877 | — |
| **`claude-context-core` (in-memory + Ollama `nomic-embed-text`)** | 10 | 10 | 4 | 5,799 | 5,996 | `47.8ms` / `40.1ms` *(search only; after `1,521.5s` Ollama index)* |
| **`Search + 60-line Read`** | 8 | 13 | 3 | 1,487 | 1,568 | `214.5ms` / `215.0ms` |
| **`Aider RepoMap (1024)`** | 8 | 8 | 8 | 906 | 932 | — |
| **`Whole-Catalog Size Calculation`** | 24 | 0 | 0 | 222,582 | 203,471 | — |

Checking whether the `serena-mcp.mjs` `name_path` fix affected Set 1 AFTER: re-running `Serena` on all 24 Set 1 AFTER cases produced **zero score or matched-symbol differences** (`19 full / 5 partial / 0 fail`, `2,089` mean / `1,950` median tokens; `20/20` non-Go tie at `18/2/0` with `pk-mcp`).

### 3.3 Impact of the Three Corrections (BEFORE -> AFTER)

| Case ID | `pk-mcp` | `Serena` | `claude-context-core` (in-memory) | `Aider 4K` | `Search + Read` |
| --- | --- | --- | --- | --- | --- |
| **`KY-RETRY`** | `partial(991)` -> `partial(1120)` *(missed `HTTPError`)* | `fail(460)` -> `partial(276)` | `partial(6054)` -> `partial(6055)` | `partial(3353)` -> `partial(3353)` | `fail(1625)` -> `partial(1409)` |
| **`HONO-ROUTER`** | `partial(2036)` -> **`full(2036)`** | `partial(5675)` -> **`full(5675)`** | `partial(5816)` -> `partial(5816)` | `partial(2962)` -> `partial(2964)` | `partial(1338)` -> `partial(1338)` |
| **`FLASK-CTX`** | `partial(2764)` -> **`full(2766)`** | `partial(2608)` -> **`full(2839)`** | `partial(5850)` -> **`full(5870)`** | `partial(3931)` -> `partial(3826)` | `partial(1788)` -> `partial(1660)` |

### 3.4 Full Set 1 AFTER Per-Case Matrix (`F` = Full, `P` = Partial, `X` = Fail; indicative tokens in parens)

| Case ID | `pk-mcp` | `Serena` | `claude-context-core` | `Aider 4K` | `Aider 2K` | `Aider 1K` | `Search+Read` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `KY-CORE` | `F(2415)` | `F(2957)` | `P(4176)` | `F(3910)` | `F(1968)` | `P(1055)` | `X(1978)` |
| `KY-RETRY` | `P(1120)` | `P(276)` | `P(6055)` | `P(3353)` | `P(1750)` | `P(975)` | `P(1409)` |
| `HONO-ROUTER` | `F(2036)` | `F(5675)` | `P(5816)` | `P(2964)` | `P(1808)` | `X(937)` | `P(1338)` |
| `HONO-CONTEXT` | `F(1335)` | `F(4684)` | `P(4401)` | `F(3020)` | `F(1813)` | `F(859)` | `P(996)` |
| `HONO-JSX` | `F(1048)` | `F(2181)` | `F(4427)` | `F(3983)` | `F(1814)` | `F(937)` | `F(876)` |
| `HONO-JWT` | `F(2182)` | `F(2341)` | `F(4744)` | `F(3242)` | `F(1921)` | `F(1000)` | `F(793)` |
| `FLASK-APP` | `F(608)` | `F(1062)` | `F(6214)` | `F(3631)` | `F(2118)` | `F(780)` | `F(1795)` |
| `FLASK-BLUEPRINT` | `F(2961)` | `F(1731)` | `F(5864)` | `F(3785)` | `F(2103)` | `P(959)` | `F(1835)` |
| `FLASK-JSON` | `F(498)` | `F(386)` | `F(5977)` | `X(3631)` | `X(2118)` | `X(780)` | `F(1424)` |
| `FLASK-CTX` | `F(2766)` | `F(2839)` | `F(5870)` | `P(3826)` | `P(2109)` | `P(953)` | `P(1660)` |
| `FASTAPI-APP` | `F(459)` | `F(1233)` | `F(6498)` | `F(3438)` | `F(1745)` | `F(926)` | `F(1761)` |
| `FASTAPI-ROUTER` | `F(3305)` | `F(3062)` | `P(6589)` | `P(3566)` | `P(1728)` | `P(991)` | `X(1351)` |
| `FASTAPI-DEPENDS` | `F(2475)` | `F(1919)` | `P(6169)` | `F(3438)` | `P(1745)` | `X(926)` | `P(1587)` |
| `GIN-ENGINE` | `P(2524)` | `P(1980)` | `P(5913)` | `P(3741)` | `P(1767)` | `P(904)` | `P(1499)` |
| `GIN-CONTEXT` | `P(905)` | `P(2104)` | `P(6338)` | `P(2989)` | `P(1833)` | `P(825)` | `P(1522)` |
| `GIN-ROUTER` | `F(1457)` | `F(1470)` | `F(6016)` | `P(3086)` | `P(1650)` | `P(803)` | `P(1769)` |
| `GIN-RECOVERY` | `F(771)` | `P(96)` | `F(5603)` | `P(2957)` | `P(2216)` | `X(793)` | `F(613)` |
| `RG-SEARCHER` | `F(1228)` | `F(635)` | `X(6316)` | `F(3347)` | `F(1827)` | `X(806)` | `P(1896)` |
| `RG-PRINTER` | `P(714)` | `P(1376)` | `X(6394)` | `P(3815)` | `X(2009)` | `X(809)` | `X(1766)` |
| `RG-REGEX` | `F(553)` | `F(822)` | `P(5774)` | `F(4071)` | `F(1949)` | `F(1013)` | `P(1262)` |
| `RG-WALK` | `F(976)` | `F(1224)` | `P(6051)` | `X(3358)` | `X(1769)` | `X(806)` | `P(1583)` |
| `TQ-CLIENT` | `F(1096)` | `F(2377)` | `F(6373)` | `F(4234)` | `F(1997)` | `F(981)` | `F(1554)` |
| `TQ-OBSERVER` | `F(2030)` | `F(3034)` | `X(6285)` | `F(3375)` | `X(1962)` | `X(968)` | `P(1619)` |
| `TQ-CACHE` | `F(2090)` | `F(4666)` | `X(5316)` | `F(3968)` | `F(1999)` | `F(958)` | `P(1795)` |

---

## 4. Set 2 Results: Callers (10) & Zero-Overlap Paraphrases (10)

> **Why Serena BEFORE vs AFTER Script-Fix Rows Appear Below:**
> Our earlier runner ([`bench/competitors/serena-mcp.mjs`](../../packages/mcp-server/bench/competitors/serena-mcp.mjs)) credited only `name_path.split("/").pop()` instead of all enclosing `name_path` segments and checked AST overlap against 3-line snippets via `snippet.includes(sym.symbol)`. That bug **understated Serena** whenever an LSP returned a nested variable or inner callback leaf (such as `QueryCache/build/queryHash[0]`, `get_definitions/flat_validation_models`, or `createInstance/extend`). Below we show **both** the earlier understated Serena rows (`BEFORE` script fix) and the corrected rows (`AFTER` script fix crediting every `name_path` segment).

### 4.1 Set 2 Combined (20 Cases)

| Tool | Full | Partial | Failed | Mean Tokens *(indicative)* | Median Tokens *(indicative)* |
| --- | ---: | ---: | ---: | ---: | ---: |
| **`Serena` (`Go 1.27.4` + `gopls`, AFTER script fix)** | **8** | **2** | 10 | **513** | **403** |
| **`Serena` (`Go 1.27.4` + `gopls`, BEFORE script fix)** *(understated)* | 8 | 2 | 10 | 513 | 403 |
| **`claude-context-core` (in-memory + Ollama `nomic-embed-text`)** | 6 | 2 | 12 | 5,973 | 6,026 |
| **`Aider RepoMap (4000)`** | 4 | 5 | 11 | 3,557 | 3,531 |
| **`Search + 60-line Read`** | 3 | 1 | 16 | 1,484 | 1,571 |
| **`Aider RepoMap (2048)`** | 2 | 3 | 15 | 1,844 | 1,796 |
| **`Aider RepoMap (1024)`** | 1 | 2 | 17 | 876 | 866 |
| **`pk-mcp` (hardening pre-Part-B)** | **1** | **0** | **19** | 926 | 652 |
| **`Whole-Catalog Size Calculation`** | 20 | 0 | 0 | 222,126 | 203,471 |

### 4.2 Set 2A — Callers / Usages (10 Cases)

| Tool | Full | Partial | Failed | Mean / Median Tokens *(indicative)* | Why / Script-Fix Effect |
| --- | ---: | ---: | ---: | ---: | --- |
| **`Serena` (`AFTER` script fix)** | **8** | **2** | **0** | `489` / `438` | `find_symbol -> find_referencing_symbols` with full `name_path` segment crediting (`10/10` non-fail; `CALL-FLASK-DEBUG` improved from `2/4` -> `3/4` expected symbols matched, missing only `run`; `CALL-TQ-MATCHQUERY` missed `persisterFn`). |
| **`Serena` (`BEFORE` script fix)** *(understated)* | 8 | 2 | 0 | `489` / `438` | Understated due to `name_path.split("/").pop()` dropping `run_command` in `CALL-FLASK-DEBUG` (missed `['run', 'run_command']` instead of `['run']`). |
| **`claude-context-core` (in-memory + Ollama `nomic-embed-text`)** | 6 | 2 | 2 | `5,960` / `6,080` | Hybrid `sparse_vector` + dense chunks containing the callee name surface caller functions (`6` full), at ~`12x` Serena's token volume *(indicative)*. |
| **`Search + 60-line Read`** | 3 | 1 | 6 | `1,261` / `1,298` | Finds callers when total matching files `<= 3`; misses callers when definitions/imports crowd out top 3 files. |
| **`Aider RepoMap (4000)`** | 1 | 5 | 4 | `3,575` / `3,531` | Tree-sitter ref/def graph PageRank boosts caller files when callee appears in `mentioned_idents`. |
| **`Aider RepoMap (2048)`** | 1 | 3 | 6 | `1,886` / `1,814` | Smaller outline budget retains fewer caller files. |
| **`Aider RepoMap (1024)`** | 0 | 2 | 8 | `909` / `932` | Usually fits only the callee's file plus a few hub files. |
| **`pk-mcp` (hardening pre-Part-B baseline)** | **1** | **0** | **9** | `431` / `348` | Pre-Part-B index stored declarations (`exactSymFileFreq`), not call-site reference edges; returned the callee definition itself (`CALL-FASTAPI-OPID` passed only because caller and callee shared prefix tokens inside `fastapi/openapi/utils.py`). |
| **`Whole-Catalog Size Calculation`** | 10 | 0 | 0 | `204,303` / `203,471` | Whole-catalog arithmetic sum. |

*(Post-Section-9.1 Part B follow-up note: adding `queryCallerFiles` / `findReferences` and caller-intent routing in `get_project_context` subsequently lifted `pk-mcp` on Set 2A callers from `1/0/9` at `431` tok to `10 full / 0 partial / 0 fail` at `270` mean / `255` median tokens in commit `71f415c`.)*

### 4.3 Set 2B — Paraphrases Sharing Zero Words/Stems With Code (10 Cases)

| Tool | Full | Partial | Failed | Mean Tokens *(indicative)* | Median Tokens *(indicative)* | Why |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| **`Aider RepoMap (4000)`** | **3** | 0 | 7 | 3,539 | 3,534 | Hit `PARA-KY-DELAY`, `PARA-FLASK-DEBUG`, `PARA-FASTAPI-AUTH` **only incidentally** because those functions live in small/high-PageRank files fit into a `4,000`-token map without matching query words. |
| **`Aider RepoMap (2048)`** | 1 | 0 | 9 | 1,801 | 1,774 | Only `PARA-KY-DELAY` survived in a `2,048`-token map. |
| **`Aider RepoMap (1024)`** | 1 | 0 | 9 | 844 | 821 | Only `PARA-KY-DELAY` survived (`ky` total source is small). |
| **`pk-mcp` (hardening pre-Part-B)** | **0** | **0** | **10** | 1,422 | 1,297 | Lexical/AST matcher has no vocabulary bridge; matched false-positive identifiers (`leading`, `mime`, `header`, `digits`) instead of target helpers. |
| **`Serena`** | **0** | **0** | **10** | 537 | 312 | `find_symbol` + `search_for_pattern` rely on identifier/substring overlap; scored `0/10`. |
| **`claude-context-core` (in-memory + Ollama `nomic-embed-text`)** | **0** | **0** | **10** | 5,986 | 5,944 | Notably, local **`nomic-embed-text` dense embeddings + hybrid RRF also scored `0/10`** when queries shared zero words/4-char stems with bare code chunks (`AstCodeSplitter` raw source chunks lack synthesized prose descriptions). |
| **`Search + 60-line Read`** | **0** | **0** | **10** | 1,706 | 1,705 | Regex/grep cannot bridge zero-word vocabulary gaps. |
| **`Whole-Catalog Size Calculation`** | 10 | 0 | 0 | 239,949 | 211,535 | Whole-catalog arithmetic sum. |

### 4.4 Full Set 2 Per-Case Matrix

| Case ID | Kind | `pk-mcp` *(pre-Part-B)* | `Serena` *(AFTER fix)* | `claude-context-core` | `Aider 4K` | `Aider 2K` | `Aider 1K` | `Search+Read` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `CALL-KY-NONARRAY` | caller | `X(232)` | `F(1129)` | `P(6128)` | `X(3434)` | `X(1661)` | `X(894)` | `X(1626)` |
| `PARA-KY-DELAY` | paraphrase | `X(197)` | `X(1143)` | `X(6228)` | `F(3855)` | `F(1709)` | `F(816)` | `X(1833)` |
| `CALL-HONO-OPTPARAM` | caller | `X(411)` | `F(508)` | `F(4822)` | `P(3983)` | `P(1814)` | `P(937)` | `F(1322)` |
| `CALL-HONO-B64URL` | caller | `X(507)` | `F(288)` | `F(4830)` | `X(3983)` | `X(1814)` | `X(937)` | `F(896)` |
| `PARA-HONO-B64URL` | paraphrase | `X(2591)` | `X(876)` | `X(5743)` | `X(3983)` | `X(1814)` | `X(937)` | `X(1635)` |
| `PARA-HONO-ETAG` | paraphrase | `X(1612)` | `X(39)` | `X(5917)` | `X(3327)` | `X(1608)` | `X(796)` | `X(1387)` |
| `CALL-FLASK-SPLITBP` | caller | `X(200)` | `F(369)` | `F(6033)` | `P(3327)` | `P(1728)` | `X(958)` | `X(1595)` |
| `CALL-FLASK-DEBUG` | caller | `X(223)` | `P(624)` *(3/4; BEFORE 2/4)* | `P(5801)` | `P(3943)` | `X(2112)` | `X(979)` | `X(1547)` |
| `PARA-FLASK-DEBUG` | paraphrase | `X(2754)` | `X(823)` | `X(6475)` | `F(3631)` | `X(2118)` | `X(780)` | `X(1890)` |
| `CALL-FASTAPI-OPID` | caller | `F(680)` | `F(179)` | `X(6579)` | `X(3438)` | `X(1745)` | `X(926)` | `X(1077)` |
| `CALL-FASTAPI-STATUS` | caller | `X(285)` | `F(687)` | `F(6159)` | `P(3624)` | `X(2124)` | `X(1018)` | `P(1445)` |
| `PARA-FASTAPI-AUTH` | paraphrase | `X(624)` | `X(1667)` | `X(5864)` | `F(3438)` | `X(1745)` | `X(926)` | `X(1707)` |
| `PARA-FASTAPI-DEC` | paraphrase | `X(2209)` | `X(48)` | `X(5365)` | `X(3438)` | `X(1745)` | `X(926)` | `X(1952)` |
| `CALL-GIN-FILTERFLAGS` | caller | `X(174)` | `F(231)` | `F(6019)` | `F(2937)` | `F(2197)` | `X(793)` | `F(860)` |
| `PARA-GIN-MIME` | paraphrase | `X(426)` | `X(437)` | `X(5401)` | `X(2921)` | `X(1778)` | `X(793)` | `X(1751)` |
| `CALL-RG-HIDDENENTRY` | caller | `X(716)` | `F(200)` | `F(6555)` | `X(3399)` | `X(1769)` | `X(806)` | `X(970)` |
| `PARA-RG-CAPTURE` | paraphrase | `X(939)` | `X(187)` | `X(6309)` | `X(3358)` | `X(1769)` | `X(806)` | `X(1667)` |
| `PARA-RG-DOTFILE` | paraphrase | `X(982)` | `X(83)` | `X(6587)` | `X(3762)` | `X(1829)` | `X(826)` | `X(1703)` |
| `CALL-TQ-MATCHQUERY` | caller | `X(881)` | `P(672)` | `X(6673)` | `P(3681)` | `P(1896)` | `P(838)` | `X(1273)` |
| `PARA-TQ-HASHKEY` | paraphrase | `X(1886)` | `X(70)` | `X(5972)` | `X(3681)` | `X(1896)` | `X(838)` | `X(1539)` |

---

## 5. Set 3 — Held-Out Caller Check (`10` New Symbols, Varied Wording)

To validate Part B generalization beyond Set 2, [`packages/mcp-server/bench/external-set3.json`](../../packages/mcp-server/bench/external-set3.json) was created with `10` new caller targets (disjoint from Set 2's target and expected symbols) across the same `7` pinned checkouts, using varied caller phrasing (`"Where is X called..."`, `"Trace every caller of X"`, `"Which functions use X?"`, `"Find all usages of X"`, `"What invokes X?"`, `"List callers of X"`, `"Where is X used?"`, `"Which functions reference X?"`, `"Show where X is invoked"`, `"What calls X?"`).

- **Answer provenance:** Set 3 expected answers were constructed prior to any Set 3 tool run via regex search, source inspection against the pinned commits, and **this project's own AST parser (`getFileAst`)** mapping each call line to its enclosing symbol. Scoring accepts an enclosing caller function at **any level** (every `name_path` segment credited in `serena-mcp.mjs`).
- **Held-out status note:** `pk-mcp` was run once at commit `71f415c` (`8 full / 0 partial / 2 fail`), before fixing the two wording gaps (`caller of` singular and `where <sym> is invoked`). Because Set 3 ceased to be held-out once those misses were inspected, **`8/0/2` stays the reported held-out Set 3 result** and `pk-mcp` was not re-run on Set 3.

### 5.1 Set 3 Summary (`10` Cases)

| Tool / Run | Full | Partial | Failed | Mean / Median Tokens *(indicative for Serena)* | Mean / Median Latency |
| --- | ---: | ---: | ---: | ---: | --- |
| **`Serena` (`AFTER` script fix)** | **9** | **1** | **0** | `596` / `606` | `4,682.4ms` / `2,998.6ms` |
| **`pk-mcp` (`71f415c`, held-out)** | **8** | **0** | **2** | `313` / `260` | `258.2ms` / `195.7ms` |
| **`Serena` (`BEFORE` script fix)** *(understated due to `serena-mcp.mjs` bug)* | 4 | 4 | 2 | `596` / `606` | `5,093.4ms` / `3,099.8ms` |

### 5.2 Full Set 3 Per-Case Comparison

| Case ID | Target (`repo`) | Query Wording | `pk-mcp` *(held-out @ `71f415c`)* | `Serena` *(`BEFORE` script fix)* | `Serena` *(`AFTER` script fix)* |
| --- | --- | --- | --- | --- | --- |
| `CALL3-KY-CLONEDEEP` | `cloneDeep` (`ky`) | `Where is cloneDeep called in ky?` | `F(249)` | `X(629)` *(bug dropped `cloneInitHookOptions`/`createInstance`)* | **`F(629)`** |
| `CALL3-HONO-SPLITROUTING` | `splitRoutingPath` (`hono`) | `Trace every caller of splitRoutingPath` | **`X(841)`** *(singular `caller of` missed by regex; returned definition)* | `X(449)` *(bug dropped outer symbols)* | **`F(449)`** |
| `CALL3-HONO-DECODEB64URL` | `decodeBase64Url` (`hono`) | `Which functions use decodeBase64Url?` | `F(204)` | `F(230)` | `F(230)` |
| `CALL3-FLASK-DOTENV` | `get_load_dotenv` (`flask`) | `Find all usages of get_load_dotenv` | `F(209)` | `P(307)` *(missed `__init__`)* | `P(307)` *(missed `__init__`)* |
| `CALL3-FLASK-SENDFROMDIR` | `send_from_directory` (`flask`) | `What invokes send_from_directory in flask?` | `F(207)` | `F(592)` | `F(592)` |
| `CALL3-FASTAPI-SOLVEDEPS` | `solve_dependencies` (`fastapi`) | `List callers of solve_dependencies` | `F(270)` | `P(696)` *(missed `app`, `_solve_dependencies`)* | **`F(696)`** |
| `CALL3-FASTAPI-FLATMODELS` | `get_flat_models_from_fields` (`fastapi`) | `Where is get_flat_models_from_fields used?` | `F(275)` | `P(621)` *(missed `get_definitions`, `get_openapi`)* | **`F(621)`** |
| `CALL3-GIN-CLEANPATH` | `cleanPath` (`gin`) | `Which functions reference cleanPath in gin?` | `F(203)` | `F(639)` | `F(639)` |
| `CALL3-RG-DETECTBINARY` | `detect_binary` (`ripgrep`) | `Show where detect_binary is invoked` | **`X(382)`** *(`where <X> is invoked` missed by regex; returned definition)* | `F(527)` | `F(527)` |
| `CALL3-TQ-HASHKEYOPT` | `hashQueryKeyByOptions` (`tanstack-query`) | `What calls hashQueryKeyByOptions?` | `F(294)` | `P(1267)` *(missed `build`)* | **`F(1267)`** |

---

## 6. Every Single Case `pk-mcp` Lost on Sets 1 & 2 (By ID, Pre-Part-B Baseline)

"Loss" is reported strictly under both criteria *(remembering token comparisons against `Serena` and `claude-context-core` are indicative only)*:
1. **Accuracy loss:** another comparator scored strictly higher (`full > partial > fail`), or `pk-mcp` scored `< full` (meaning whole-catalog size upper bound exceeded it on recall).
2. **Token-efficiency loss (at equal accuracy):** another selective comparator achieved at least the same status (`full >= full` or `partial >= partial`) in fewer output tokens.

### 6.1 Set 1 Accuracy Losses (Before & After)

- **Set 1 BEFORE non-full cases (6):**
  - `KY-RETRY`: `partial` (`991` tok; missed `calculateRetryDelay`, `HTTPError`; Aider 1K matched `partial` in `975` tok; Whole Catalog `full`).
  - `HONO-ROUTER`: `partial` (`2,036` tok; missed `TrieRouter`; Aider 2K `1,847` & Search+Read `1,338` matched `partial`; Whole Catalog `full`).
  - `FLASK-CTX`: `partial` (`2,764` tok; missed `RequestContext`; Serena `2,608`, Aider 2K `1,634`, Aider 1K `953`, Search+Read `1,788` matched `partial`; Whole Catalog `full`).
  - `GIN-ENGINE`: `partial` (`2,524` tok; missed `Default`; Serena `1,980`, Aider 2K `1,714`, Aider 1K `904`, Search+Read `1,499` matched `partial`; Whole Catalog `full`).
  - `GIN-CONTEXT`: `partial` (`905` tok; missed `ShouldBind`; Aider 1K matched `partial` in `824` tok; Whole Catalog `full`).
  - `RG-PRINTER`: `partial` (`714` tok; missed `Summary`; no selective tool matched `full`; Whole Catalog `full`).
- **Set 1 AFTER non-full cases (4):**
  - **Zero selective comparators beat `pk-mcp` on accuracy on any Set 1 AFTER case (`0/24`).** Only **Whole-Catalog Size Calculation** covers all files for these 4 partials:
    - `KY-RETRY`: `partial` (`1,120` tok; matched `retry` + `calculateRetryTimingDelay`, missed `HTTPError`; Serena `276` & Aider 1K `975` also got `partial` in fewer tokens).
    - `GIN-ENGINE`: `partial` (`2,524` tok; missed `Default`; Serena `1,980`, Aider 2K `1,767`, Aider 1K `904`, Search+Read `1,499` got `partial` in fewer tokens).
    - `GIN-CONTEXT`: `partial` (`905` tok; missed `ShouldBind`; Aider 1K `825` got `partial` in fewer tokens).
    - `RG-PRINTER`: `partial` (`714` tok; missed `Summary`).

### 6.2 Set 1 AFTER Token-Efficiency Losses at Equal `full` Accuracy (12 Additional Cases)

Cases where `pk-mcp` scored `full` (`20/24`) while a selective comparator also scored `full` using fewer tokens *(indicative across different response formats: `Aider` omits bodies, `Serena` often omits extra helper signatures)*:
- `KY-CORE`: `pk-mcp` `2,415` tok vs `Aider 2K` `1,968` tok (`-447`).
- `HONO-CONTEXT`: `pk-mcp` `1,335` tok vs `Aider 1K` `859` tok (`-476`).
- `HONO-JSX`: `pk-mcp` `1,048` tok vs `Search+Read` `876` tok (`-172`), `Aider 1K` `937` tok (`-111`).
- `HONO-JWT`: `pk-mcp` `2,182` tok vs `Search+Read` `793` tok (`-1,389`), `Aider 1K` `1,000` tok, `Aider 2K` `1,921` tok.
- `FLASK-BLUEPRINT`: `pk-mcp` `2,961` tok vs `Serena` `1,731` tok (`-1,230`), `Search+Read` `1,835` tok, `Aider 2K` `2,103` tok.
- `FLASK-JSON`: `pk-mcp` `498` tok vs `Serena` `386` tok (`-112`).
- `FASTAPI-ROUTER`: `pk-mcp` `3,305` tok vs `Serena` `3,062` tok (`-243`).
- `FASTAPI-DEPENDS`: `pk-mcp` `2,475` tok vs `Serena` `1,919` tok (`-556`).
- `GIN-RECOVERY`: `pk-mcp` `771` tok vs `Search+Read` `613` tok (`-158`).
- `RG-SEARCHER`: `pk-mcp` `1,228` tok vs `Serena` `635` tok (`-593`).
- `TQ-CLIENT`: `pk-mcp` `1,096` tok vs `Aider 1K` `981` tok (`-115`).
- `TQ-CACHE`: `pk-mcp` `2,090` tok vs `Aider 1K` `958` tok (`-1,132`), `Aider 2K` `1,999` tok.

### 6.3 Set 2 Cases `pk-mcp` (Pre-Part-B) Lost (All 20 of 20 Cases Accounted By ID)

Before Part B, `pk-mcp` lost **19/20** Set 2 cases on accuracy (`fail`) and lost **1/20** (`CALL-FASTAPI-OPID`) on token count at equal `full` accuracy:

- **9 Callers Lost on Accuracy (all pre-Part-B `pk-mcp = fail`, returned callee definition only):**
  1. `CALL-KY-NONARRAY`: `fail` (`232` tok) — lost to `Serena` (`full`, `1,129` tok), `claude-context-core` (`partial`, `6,128` tok), Whole Catalog.
  2. `CALL-HONO-OPTPARAM`: `fail` (`411` tok) — lost to `Serena` (`full`, `508` tok), `Search+Read` (`full`, `1,322` tok), `claude-context-core` (`full`, `4,822` tok), `Aider`, Whole Catalog.
  3. `CALL-HONO-B64URL`: `fail` (`507` tok) — lost to `Serena` (`full`, `288` tok), `Search+Read` (`full`, `896` tok), `claude-context-core` (`full`, `4,830` tok), Whole Catalog.
  4. `CALL-FLASK-SPLITBP`: `fail` (`200` tok) — lost to `Serena` (`full`, `369` tok), `claude-context-core` (`full`, `6,033` tok), `Aider 2K/4K` (`partial`), Whole Catalog.
  5. `CALL-FLASK-DEBUG`: `fail` (`223` tok) — lost to `Serena` (`partial`, `624` tok), `claude-context-core` (`partial`, `5,801` tok), `Aider 4K` (`partial`, `3,943` tok), Whole Catalog.
  6. `CALL-FASTAPI-STATUS`: `fail` (`285` tok) — lost to `Serena` (`full`, `687` tok), `claude-context-core` (`full`, `6,159` tok), `Aider 4K`, `Search+Read`, Whole Catalog.
  7. `CALL-GIN-FILTERFLAGS`: `fail` (`174` tok) — lost to `Serena` (`full`, `231` tok), `Search+Read` (`full`, `860` tok), `Aider 2K/4K` (`full`), `claude-context-core` (`full`), Whole Catalog.
  8. `CALL-RG-HIDDENENTRY`: `fail` (`716` tok) — lost to `Serena` (`full`, `200` tok), `claude-context-core` (`full`, `6,555` tok), Whole Catalog.
  9. `CALL-TQ-MATCHQUERY`: `fail` (`881` tok) — lost to `Serena` (`partial`, `672` tok), `Aider 1K/2K/4K` (`partial`), Whole Catalog.
- **1 Caller Solved `full` Where `Serena` Won on Indicative Tokens:**
  10. `CALL-FASTAPI-OPID`: `pk-mcp` `full` (`680` tok) vs `Serena` `full` (`179` tok).
- **10 Zero-Overlap Paraphrases Lost on Accuracy (all `pk-mcp = fail`):**
  11. `PARA-KY-DELAY`: `fail` (`197` tok) — lost to `Aider 1K/2K/4K` (`full`: `816`, `1,709`, `3,855` tok) and Whole Catalog.
  12. `PARA-HONO-B64URL`: `fail` (`2,591` tok) — lost to Whole Catalog.
  13. `PARA-HONO-ETAG`: `fail` (`1,612` tok) — lost to Whole Catalog.
  14. `PARA-FLASK-DEBUG`: `fail` (`2,754` tok) — lost to `Aider 4K` (`full`, `3,631` tok) and Whole Catalog.
  15. `PARA-FASTAPI-AUTH`: `fail` (`624` tok) — lost to `Aider 4K` (`full`, `3,438` tok) and Whole Catalog.
  16. `PARA-FASTAPI-DEC`: `fail` (`2,209` tok) — lost to Whole Catalog.
  17. `PARA-GIN-MIME`: `fail` (`426` tok) — lost to Whole Catalog.
  18. `PARA-RG-CAPTURE`: `fail` (`939` tok) — lost to Whole Catalog.
  19. `PARA-RG-DOTFILE`: `fail` (`982` tok) — lost to Whole Catalog.
  20. `PARA-TQ-HASHKEY`: `fail` (`1,886` tok) — lost to Whole Catalog.

---

## 7. Key Takeaways

1. **Where `pk-mcp` already leads (`Set 1` symbol/component lookup):** `20 full / 4 partial / 0 fail` at `1,565` mean / `1,282` median tokens and `16.1ms` cold / `9.6ms` warm median latency — ahead of `Serena` (`19/5/0`), `claude-context-core` (in-memory + Ollama `nomic-embed-text`: `10/10/4`, `25.4m` cold indexing), and `Aider 4K` (`13/9/2` outlines-only) with zero daemon/LSP setup.
2. **Caller lookup (`Set 2A` -> Part B -> held-out `Set 3`):** Inverting extracted call names closed the `Set 2A` gap from `1/10` to `10/10` (vs Serena's `8/2/0`), and scored **`8 full / 0 partial / 2 fail`** on held-out Set 3 (before the two wording fixes), whereas **Serena** with corrected `name_path` crediting scored **`9 full / 1 partial / 0 fail`** on Set 3 (`CALL3-FLASK-DOTENV` partial, missing `__init__`).
3. **Zero-overlap paraphrases (`Set 2B`):** `0/10` for `pk-mcp`, `Serena`, `Search+Read`, and **`claude-context-core` (`nomic-embed-text` + hybrid RRF)** (`3/10` incidental hits in `Aider 4K` only); paraphrase matching remains parked.

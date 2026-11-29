import json, os, statistics
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parent.parent
OUT_BASE = Path(os.environ.get("BENCH_COMP_OUT", "/tmp/bench-competitors"))

def load_rows(path, kind_map=None):
    rows = json.loads(Path(path).read_text())
    norm = []
    for r in rows:
        st = r.get("matchStatus", r.get("status"))
        missed = r.get("missedExpected", [])
        if not missed:
            missed = [f"symbol:{s}" for s in r.get("missedSyms", [])] + [f"path:{p}" for p in r.get("missedPaths", [])]
        cid = r["id"]
        norm.append({
            "repo": r["repo"],
            "id": cid,
            "kind": r.get("kind") or (kind_map.get(cid) if kind_map else "set1"),
            "status": st,
            "outTok": r["outTok"],
            "missed": missed,
        })
    return norm

def stats_line(rows):
    f = sum(1 for r in rows if r["status"] == "full")
    p = sum(1 for r in rows if r["status"] == "partial")
    x = sum(1 for r in rows if r["status"] == "fail")
    toks = [r["outTok"] for r in rows]
    return f, p, x, round(statistics.mean(toks)), round(statistics.median(toks)), len(rows)

def main():
    set2_spec = json.loads((BENCH_DIR / "external-set2.json").read_text())
    set2_kinds = {c["id"]: c["kind"] for repo in set2_spec["repos"] for c in repo["cases"]}

    suites = [
        ("SET 1 BEFORE", [
            ("pk-mcp (hardening)", OUT_BASE / "results_set1_before/pk_mcp.json"),
            ("Serena (Go+gopls)", OUT_BASE / "results_set1_before/serena_complete_24.json"),
            ("claude-context", OUT_BASE / "results_set1_before/claude_context.json"),
            ("Aider RepoMap (4000)", OUT_BASE / "results_set1_before/aider_map.json"),
            ("Aider RepoMap (2048)", OUT_BASE / "results_set1_before/aider_map_2048.json"),
            ("Aider RepoMap (1024)", OUT_BASE / "results_set1_before/aider_map_1024.json"),
            ("Search + 60-line Read", OUT_BASE / "results_set1_before/search_read.json"),
            ("Repomix / Whole Catalog", OUT_BASE / "results_set1_after/repomix.json"),
        ], None),
        ("SET 1 AFTER", [
            ("pk-mcp (hardening)", OUT_BASE / "results_set1_after/pk_mcp.json"),
            ("Serena (Go+gopls)", OUT_BASE / "results_set1_after/serena_complete_24.json"),
            ("claude-context", OUT_BASE / "results_set1_after/claude_context.json"),
            ("Aider RepoMap (4000)", OUT_BASE / "results_set1_after/aider_map_4000.json"),
            ("Aider RepoMap (2048)", OUT_BASE / "results_set1_after/aider_map_2048.json"),
            ("Aider RepoMap (1024)", OUT_BASE / "results_set1_after/aider_map_1024.json"),
            ("Search + 60-line Read", OUT_BASE / "results_set1_after/search_read.json"),
            ("Repomix / Whole Catalog", OUT_BASE / "results_set1_after/repomix.json"),
        ], None),
        ("SET 2", [
            ("pk-mcp (hardening)", OUT_BASE / "results_set2/pk_mcp.json"),
            ("Serena (Go+gopls)", OUT_BASE / "results_set2/serena.json"),
            ("claude-context", OUT_BASE / "results_set2/claude_context.json"),
            ("Aider RepoMap (4000)", OUT_BASE / "results_set2/aider_map_4000.json"),
            ("Aider RepoMap (2048)", OUT_BASE / "results_set2/aider_map_2048.json"),
            ("Aider RepoMap (1024)", OUT_BASE / "results_set2/aider_map_1024.json"),
            ("Search + 60-line Read", OUT_BASE / "results_set2/search_read.json"),
            ("Repomix / Whole Catalog", OUT_BASE / "results_set2/repomix.json"),
        ], set2_kinds),
    ]

    for title, items, kmap in suites:
        print(f"=== {title} ===")
        for label, path in items:
            if not path.exists():
                print(f"  {label:24s} | MISSING ({path})")
                continue
            rows = load_rows(path, kmap)
            f, pt, x, mn, md, n = stats_line(rows)
            print(f"  {label:24s} | {f:2d} / {pt:2d} / {x:2d} (n={n}) | mean={mn:6d} | med={md:6d}")
            if kmap:
                for kind in ("caller", "paraphrase"):
                    sub = [r for r in rows if r["kind"] == kind]
                    sf, sp, sx, smn, smd, sn = stats_line(sub)
                    print(f"    - {kind:10s}         | {sf:2d} / {sp:2d} / {sx:2d} (n={sn}) | mean={smn:6d} | med={smd:6d}")

if __name__ == "__main__":
    main()

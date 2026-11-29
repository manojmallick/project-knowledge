import json
import os
from pathlib import Path

BENCH_DIR = Path(__file__).resolve().parent.parent
WORK_DIR = Path(os.environ.get("BENCH_WORK_DIR", "/tmp/mcp-ext-bench"))
OUT_BASE = Path(os.environ.get("BENCH_COMP_OUT", "/tmp/bench-competitors"))

def collect_repo_tokens(cfg):
    repo_dir = str(WORK_DIR / cfg["id"])
    exts = set(cfg["extensions"])
    total_bytes = 0
    for r in cfg["sourceRoots"]:
        start = os.path.join(repo_dir, r) if r != "." else repo_dir
        if not os.path.exists(start): continue
        for dp, dns, fns in os.walk(start):
            dns[:] = [d for d in dns if not d.startswith(".") and d not in ("node_modules", "target", "vendor")]
            for fn in sorted(fns):
                if any(fn.endswith(e) for e in exts):
                    full = os.path.join(dp, fn)
                    rel = os.path.relpath(full, repo_dir).replace("\\", "/")
                    if any(p in rel for p in cfg["excludePatterns"]): continue
                    if os.path.islink(full): continue
                    total_bytes += os.path.getsize(full)
    return (total_bytes + 3) // 4

def eval_repomix(spec_path, out_path):
    repos = json.loads(Path(spec_path).read_text())["repos"]
    rows = []
    for cfg in repos:
        tok = collect_repo_tokens(cfg)
        for c in cfg["cases"]:
            rows.append({"repo": cfg["id"], "id": c["id"], "kind": c.get("kind", "set1"), "status": "full", "outTok": tok})
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(rows, indent=2))
    print(out_path, len(rows), "avgTok=", round(sum(r["outTok"] for r in rows) / len(rows)))

if __name__ == "__main__":
    eval_repomix(BENCH_DIR / "external-repos.json", OUT_BASE / "results_set1_after/repomix.json")
    eval_repomix(BENCH_DIR / "external-set2.json", OUT_BASE / "results_set2/repomix.json")

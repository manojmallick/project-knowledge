import json
import os
import re
import subprocess
import time
from pathlib import Path
from aider.io import InputOutput
from aider.models import Model
from aider.repomap import RepoMap

BENCH_DIR = Path(__file__).resolve().parent.parent
WORK_DIR = Path(os.environ.get("BENCH_WORK_DIR", "/tmp/mcp-ext-bench"))
OUT_BASE = Path(os.environ.get("BENCH_COMP_OUT", "/tmp/bench-competitors"))

STOPWORDS = {
    "how", "does", "do", "where", "what", "when", "which", "why", "who", "is", "are",
    "the", "and", "or", "in", "for", "of", "to", "a", "an", "work", "works",
    "implemented", "defined", "middleware", "class", "classes", "function", "functions",
    "method", "methods", "application", "module", "file", "calls", "call", "uses", "use",
}

def extract_mentions(query, files):
    path_hints = [p.rstrip("?.,:;") for p in re.findall(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]*", query)]
    words = re.findall(r"[A-Za-z_][A-Za-z0-9_]*", query)
    idents = {w for w in words if len(w) >= 2 and w.lower() not in STOPWORDS}
    fnames = set()
    for h in path_hints:
        h_low = h.lower()
        for f in files:
            if h_low in f.lower():
                fnames.add(f)
    return idents, fnames

def parse_aider_map_sections(map_text):
    sections = {}
    cur = None
    for line in map_text.splitlines():
        m = re.match(r"^([^\s│⋮][^:]*):$", line)
        if m and not line.startswith(" "):
            cur = m.group(1)
            sections.setdefault(cur, [])
        elif cur is not None:
            sections[cur].append(line)
    return {k: "\n".join(v) for k, v in sections.items()}

def run_suite(spec_path, out_prefix, budgets=(1024, 2048, 4000)):
    io = InputOutput(pretty=False, chat_history_file=None)
    model = Model("gpt-4o")
    repos = json.loads(Path(spec_path).read_text())["repos"]
    by_budget = {b: [] for b in budgets}
    for cfg in repos:
        repo_dir = str(WORK_DIR / cfg["id"])
        tracked = subprocess.check_output(["git", "-C", repo_dir, "ls-files"], text=True).splitlines()
        exts = set(cfg["extensions"])
        roots = tuple(r.rstrip("/") + "/" if r != "." else "" for r in cfg["sourceRoots"])
        files = sorted(
            f for f in tracked
            if os.path.splitext(f)[1].lower() in exts
            and (not roots or "" in roots or any(f.startswith(r) for r in roots))
            and not any(p in f for p in cfg["excludePatterns"])
        )
        abs_files = [os.path.join(repo_dir, f) for f in files]
        maps = {b: RepoMap(root=repo_dir, main_model=model, io=io, map_tokens=b, verbose=False) for b in budgets}
        for b, rm in maps.items():
            for c in cfg["cases"]:
                idents, fnames = extract_mentions(c["args"]["query"], files)
                abs_mentioned = {os.path.join(repo_dir, f) for f in fnames}
                t0 = time.perf_counter()
                map_text = rm.get_repo_map(set(), abs_files, mentioned_fnames=abs_mentioned, mentioned_idents=idents) or ""
                ms = round((time.perf_counter() - t0) * 1000.0, 1)
                out_tok = (len(map_text.encode("utf-8")) + 3) // 4
                sections = parse_aider_map_sections(map_text)
                got_paths = list(sections.keys())
                all_lines_text = "\n".join(sections.values())

                expected_syms = c.get("expectAnySymbol", [])
                expected_subs = c.get("expectAnyPathSubstring", [])
                matched_syms = [s for s in expected_syms if re.search(rf"\b{re.escape(s)}\b", all_lines_text)]
                matched_paths = [sub for sub in expected_subs if any(sub in p for p in got_paths)]
                total_req = len(expected_syms) + len(expected_subs)
                matched_count = len(matched_syms) + len(matched_paths)
                status = "fail" if matched_count == 0 else ("full" if matched_count == total_req else "partial")
                by_budget[b].append({
                    "repo": cfg["id"],
                    "id": c["id"],
                    "kind": c.get("kind", "set1"),
                    "status": status,
                    "outTok": out_tok,
                    "ms": ms,
                    "matchedCount": matched_count,
                    "totalReq": total_req,
                    "matchedSyms": matched_syms,
                    "missedSyms": [s for s in expected_syms if s not in matched_syms],
                    "matchedPaths": matched_paths,
                    "missedPaths": [s for s in expected_subs if s not in matched_paths],
                })
    for b, res in by_budget.items():
        out_file = Path(f"{out_prefix}_{b}.json")
        out_file.parent.mkdir(parents=True, exist_ok=True)
        out_file.write_text(json.dumps(res, indent=2))
        f = sum(1 for x in res if x["status"] == "full")
        p = sum(1 for x in res if x["status"] == "partial")
        x = sum(1 for x in res if x["status"] == "fail")
        avg = round(sum(r["outTok"] for r in res) / len(res))
        print(f"{out_prefix}_{b}: {f} full / {p} partial / {x} fail | avg_tok={avg}")

if __name__ == "__main__":
    run_suite(BENCH_DIR / "external-repos.json", OUT_BASE / "results_set1_after/aider_map")
    run_suite(BENCH_DIR / "external-set2.json", OUT_BASE / "results_set2/aider_map")

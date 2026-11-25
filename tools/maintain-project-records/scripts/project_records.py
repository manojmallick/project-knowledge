#!/usr/bin/env python3
"""Portable project records: initialize docs, validate them, measure reading volume.

Python 3.10+, standard library only. No network, shell commands or application imports.
"""
import argparse
import datetime as dt
import json
import math
import re
import shutil
import sys
import time
from pathlib import Path
from urllib.parse import unquote, urlsplit

VERSION = "1.0.0"
SCHEMA = "project-records/v1"
ROLES = ("scope", "architecture", "roadmap", "decisions", "worklog")
KINDS = {"project", "scope", "architecture", "roadmap", "decision-index", "decision", "worklog"}
STATES = {"proposed", "accepted", "observed", "superseded", "rejected"}
AXES = {
    "Implementation": {"unknown", "not_started", "partial", "implemented", "blocked", "deferred"},
    "Replay": {"unknown", "not_run", "partial", "passed", "failed"},
    "Sandbox": {"unknown", "not_run", "sampled", "passed", "failed", "blocked"},
    "Deployment": {"unknown", "not_deployed", "prepared", "staging", "production"},
    "Acceptance": {"unknown", "pending", "accepted", "rejected"},
}
LIMITS = {"project": 900, "scope": 1800, "architecture": 1800,
          "roadmap": 2000, "decision-index": 1400, "decision": 1500, "worklog": 4500}
LINK = re.compile(r"!?\[[^\]\n]*\]\(([^)\n]+)\)")
UNKNOWN = {"unknown", "unreported", "none", "not_applicable", "unconfirmed", ""}
AGENTS = """<!-- project-records:start -->
## Project records
Read [PROJECT.md](PROJECT.md) first; open only the linked topic and evidence needed for the task.
After material work, update the affected records and append a concise work entry with actual tool/model attribution.
Keep implementation, validation, deployment and acceptance separate. Records do not grant execution permissions.
Run `python3 tools/maintain-project-records/scripts/project_records.py validate --root .` after record changes.
<!-- project-records:end -->
"""


def tokens(text):
    """Explicit heuristic, not a tokenizer or billable-usage measurement."""
    return math.ceil(len(text) / 4)


def date(value, unknown=False):
    if unknown and value == "unknown":
        return True
    try:
        return isinstance(value, str) and dt.date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def safe_path(root, value):
    if not isinstance(value, str) or not value or "\\" in value:
        raise ValueError("expected a relative POSIX path")
    if urlsplit(value).scheme or Path(value).is_absolute():
        raise ValueError("expected a relative local path")
    path = (root / unquote(value.split("#", 1)[0])).resolve()
    if not path.is_relative_to(root):
        raise ValueError("path escapes project root")
    relative = path.relative_to(root)
    if any(x in {".runtime", ".access", "node_modules", ".git"} or x.startswith(".env")
           for x in relative.parts):
        raise ValueError("private/runtime/dependency paths are not record sources")
    return path


def read(path):
    if not path.is_file() or path.stat().st_size > 1024 * 1024:
        raise ValueError("missing file or exceeds 1 MiB")
    return path.read_text(encoding="utf-8")


def metadata(text):
    if not text.startswith("---\n") or "\n---\n" not in text[4:]:
        raise ValueError("missing metadata block")
    header = text.split("\n---\n", 1)[0][4:]
    result = {}
    for line in header.splitlines():
        match = re.fullmatch(r"([a-z_]+): (.+)", line)
        if not match or match[1] in result:
            raise ValueError("metadata requires unique keys and one JSON value per line")
        result[match[1]] = json.loads(match[2])
    return result


def slug(text):
    text = re.sub(r"\[([^]]+)\]\([^)]+\)", r"\1", text)
    text = text.lower().replace("`", "").replace("*", "")
    return re.sub(r"[^\w\- ]", "", text, flags=re.UNICODE).replace(" ", "-")


def validate(root):
    root = root.resolve()
    errors, warnings, files, ids, decisions = [], [], {}, {}, {}
    requirements = []

    def error(path, message):
        errors.append(f"{path.relative_to(root)}: {message}")

    def links(path, text):
        for target in LINK.findall(text):
            target = target.strip().strip("<>")
            if urlsplit(target).scheme in {"http", "https", "mailto"}:
                continue  # Existence only for local links; never contact external sites.
            try:
                if target.startswith("#"):
                    resolved = path
                else:
                    resolved = safe_path(root, (path.parent / target.split("#", 1)[0]).relative_to(root).as_posix())
                if not resolved.is_file():
                    raise ValueError("missing target")
                if "#" in target and resolved.suffix.lower() == ".md":
                    headings = []
                    occurrences = {}
                    fenced = False
                    for line in read(resolved).splitlines():
                        if line.startswith("```") or line.startswith("~~~"):
                            fenced = not fenced
                        match = re.match(r"^#{1,6} +(.+?) *#*$", line) if not fenced else None
                        if match:
                            base = slug(match[1]); n = occurrences.get(base, 0)
                            headings.append(base + (f"-{n}" if n else "")); occurrences[base] = n + 1
                    if unquote(target.split("#", 1)[1]) not in headings:
                        raise ValueError("missing Markdown heading anchor")
            except (ValueError, OSError) as exc:
                error(path, f"invalid local link {target!r}: {exc}")

    try:
        entry_path = root / "PROJECT.md"
        entry_text = read(entry_path)
        entry = metadata(entry_text)
        paths = {entry_path}
        for role in ROLES:
            target = safe_path(root, entry.get(role))
            if not target.is_file():
                raise ValueError(f"missing {role} document")
            paths.add(target)
        index = safe_path(root, entry["decisions"])
        decision_dir = index.parent / "decisions"
        work_dir = safe_path(root, entry["worklog"]).parent
        paths.update(decision_dir.glob("*.md"))
        paths.update(work_dir.glob("*.md"))
        if len(paths) > 2000:
            raise ValueError("too many records; archive outside the active record directories")
    except (ValueError, KeyError, OSError, json.JSONDecodeError) as exc:
        return {"schema": SCHEMA, "validator_version": VERSION, "valid": False,
                "errors": [f"PROJECT.md: {exc}"], "warnings": [], "network_requests": 0}

    for path in sorted(paths):
        try:
            path = safe_path(root, path.relative_to(root).as_posix())
            text = read(path)
            # Existing scope sources keep their own format; do not rewrite approved documents.
            if path == safe_path(root, entry["scope"]) and not text.startswith("---\n"):
                files[path] = {"kind": "external-scope", "estimated_tokens": tokens(text)}
                continue
            m = metadata(text)
            if any(not isinstance(m.get(k), str) for k in ("schema", "kind", "id", "updated")):
                raise ValueError("schema, kind, id and updated must be strings")
            if m.get("schema") != SCHEMA or m.get("kind") not in KINDS:
                raise ValueError("unsupported schema or record kind")
            if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]{1,63}", str(m.get("id", ""))):
                raise ValueError("invalid record id")
            if m["id"] in ids:
                raise ValueError(f"duplicate record id {m['id']}")
            ids[m["id"]] = path
            if not date(m.get("updated")):
                raise ValueError("updated must be an ISO date")
            if re.search(r"\{\{[A-Z_]+\}\}", text):
                raise ValueError("unfilled template field")
            kind = m["kind"]
            files[path] = {"kind": kind, "estimated_tokens": tokens(text)}
            if tokens(text) > LIMITS[kind]:
                error(path, f"estimated token budget {tokens(text)} exceeds {LIMITS[kind]}")
            expected = {"architecture": "architecture", "roadmap": "roadmap", "decisions": "decision-index", "worklog": "worklog"}
            for role, role_kind in expected.items():
                if path == safe_path(root, entry[role]) and kind != role_kind:
                    error(path, f"{role} role must have kind {role_kind}")
            if path == entry_path and (kind != "project" or not m.get("baseline")):
                error(path, "project kind and named baseline required")
            if kind == "decision":
                if any(not isinstance(m.get(k), str) for k in ("status", "decision_maker", "basis", "decided", "recorded")):
                    raise ValueError("decision status, maker, basis and dates must be strings")
                if not isinstance(m.get("supersedes"), list) or not all(isinstance(x, str) for x in m["supersedes"]):
                    raise ValueError("supersedes must be an array of decision IDs")
                if not re.fullmatch(r"D-\d{4}", m["id"]):
                    error(path, "decision id must be D-NNNN")
                if m.get("status") not in STATES:
                    error(path, "unsupported decision status")
                if not date(m.get("decided"), True) or not date(m.get("recorded")):
                    error(path, "decision dates missing/invalid")
                if not m.get("decision_maker") or not m.get("basis"):
                    error(path, "decision maker and basis required")
                evidence = m.get("evidence")
                if not isinstance(evidence, list):
                    raise ValueError("evidence must be an array of relative paths")
                for source in evidence:
                    if not safe_path(root, source).is_file():
                        error(path, "missing evidence source")
                if m.get("status") == "accepted" and (str(m.get("decision_maker")).lower() in UNKNOWN or not evidence):
                    error(path, "accepted decision needs a known decision maker and evidence")
                if m.get("status") == "observed" and m.get("basis") != "observed_implementation":
                    error(path, "observed status requires observed_implementation basis")
                decisions[m["id"]] = (path, m)
            if kind == "worklog":
                entries = list(re.finditer(r"^## (W-\d{8}-\d{3})[^\n]*$", text, re.M))
                for n, match in enumerate(entries):
                    work_id = match[1]
                    if work_id in ids:
                        error(path, f"duplicate work id {work_id}")
                    ids[work_id] = path
                    body = text[match.end():entries[n+1].start() if n+1 < len(entries) else len(text)]
                    fields = {}
                    for key, value in re.findall(r"^- ([a-z_]+): (.+)$", body, re.M):
                        if key in fields:
                            error(path, f"{work_id} duplicate field {key}")
                        fields[key] = value.strip()
                    for key in ("date", "actor", "tool", "model", "role", "status", "evidence"):
                        if not fields.get(key):
                            error(path, f"{work_id} missing {key}")
                    if not date(fields.get("date")):
                        error(path, f"{work_id} invalid date")
                    if fields.get("actor") not in {"ai", "human", "unknown"}:
                        error(path, f"{work_id} unsupported actor")
                    if fields.get("status") not in {"in_progress", "completed", "blocked", "recorded"}:
                        error(path, f"{work_id} unsupported status")
                    if fields.get("actor") == "human" and fields.get("model") != "not_applicable":
                        error(path, f"{work_id} human model must be not_applicable")
                    if fields.get("status") in {"completed", "recorded"} and not LINK.search(fields.get("evidence", "")):
                        error(path, f"{work_id} completion needs a linked evidence record")
                    if tokens(body) > 450:
                        error(path, f"{work_id} exceeds 450 estimated tokens")
            if kind == "roadmap":
                rows = [line.strip().strip("|").split("|") for line in text.splitlines() if line.startswith("|")]
                header = None
                requirement_ids = set()
                for row in rows:
                    row = [cell.strip() for cell in row]
                    if row[0] == "Requirement":
                        header = row; continue
                    if not row[0].startswith("R-"):
                        continue
                    if not header or len(row) != len(header):
                        error(path, "malformed requirement table"); continue
                    item = dict(zip(header, row))
                    if not re.fullmatch(r"R-\d{2}", row[0]) or row[0] in requirement_ids:
                        error(path, "invalid/duplicate requirement id")
                    requirement_ids.add(row[0])
                    for axis, allowed in AXES.items():
                        if item.get(axis) not in allowed:
                            error(path, f"{row[0]} unsupported {axis} state")
                    if any(item.get(axis) in {"implemented", "passed", "sampled", "accepted", "staging", "production"} for axis in AXES):
                        if not LINK.search(item.get("Evidence", "")):
                            error(path, f"{row[0]} claimed progress needs linked evidence")
                    requirements.append(item)
                if not requirement_ids:
                    error(path, "roadmap needs an explicit requirement table")
            links(path, text)
        except (ValueError, KeyError, OSError, json.JSONDecodeError) as exc:
            error(path, str(exc))

    if entry.get("scope") == entry.get("roadmap"):
        errors.append("PROJECT.md: scope source and execution roadmap must be separately identifiable")
    try:
        index_text = read(index)
        indexed = re.findall(r"^\| (D-\d{4}) \| ([a-z_]+) \|", index_text, re.M)
        if len(indexed) != len(set(x[0] for x in indexed)):
            error(index, "duplicate index id")
        if {x[0] for x in indexed} != set(decisions):
            error(index, "decision index and decision files differ")
        for decision_id, status in indexed:
            if decision_id in decisions and decisions[decision_id][1].get("status") != status:
                error(index, f"{decision_id} status differs from canonical decision")
        for line in index_text.splitlines():
            cells = [c.strip() for c in line.strip("|").split("|")]
            if cells and cells[0] in decisions:
                targets = LINK.findall("|".join(cells[2:]))
                expected = decisions[cells[0]][0].resolve()
                if len(targets) != 1 or (index.parent / targets[0]).resolve() != expected:
                    error(index, f"{cells[0]} must link its canonical decision file")
        for decision_id, (path, m) in decisions.items():
            prior = m.get("supersedes", [])
            if not isinstance(prior, list) or any(x not in decisions or x == decision_id for x in prior):
                error(path, "invalid supersedes references")
            if m.get("status") == "superseded" and not any(decision_id in d.get("supersedes", []) for _, d in decisions.values()):
                error(path, "superseded decision has no successor")
        visited = set()
        active = set()
        def visit(node):
            if node in active:
                error(decisions[node][0], "supersession cycle")
                return
            if node in visited:
                return
            active.add(node)
            for prior in decisions[node][1].get("supersedes", []):
                if prior in decisions:
                    visit(prior)
            active.remove(node)
            visited.add(node)
        for node in decisions:
            visit(node)
    except (ValueError, OSError) as exc:
        error(index, str(exc))
    agents = root / "AGENTS.md"
    if agents.is_file() and "project-records:start" not in read(agents):
        warnings.append("AGENTS.md has no project-records pointer")
    summary = {axis.lower(): {state: sum(r.get(axis) == state for r in requirements)
                             for state in sorted(allowed) if any(r.get(axis) == state for r in requirements)}
               for axis, allowed in AXES.items()}
    return {"schema": SCHEMA, "validator_version": VERSION, "valid": not errors,
            "errors": errors, "warnings": warnings, "network_requests": 0,
            "managed_files": len(files), "decisions": len(decisions), "requirements": len(requirements),
            "progress": summary, "files": {p.relative_to(root).as_posix(): v for p, v in files.items()},
            "limitations": ["Checks record structure, local links and declared evidence presence, not factual truth or approval authenticity.",
                            "Token estimates use characters/4; external scope documents are not reformatted or budgeted."]}


def initialize(args):
    root = args.root.resolve()
    if not root.is_dir() or not re.fullmatch(r"[a-z][a-z0-9-]{1,40}", args.project_id) or not date(args.date):
        raise ValueError("existing project directory, lowercase project id and ISO date required")
    asset_dir = Path(__file__).resolve().parent.parent / "assets" / "templates"
    scope = args.scope or "docs/project/SCOPE.md"
    if args.scope and not safe_path(root, scope).is_file():
        raise ValueError("existing scope source not found")
    values = {"PROJECT_ID": args.project_id, "NAME": args.name.replace("\n", " ").replace("\r", " "),
              "DATE": args.date, "MONTH": args.date[:7], "DAY_ID": args.date.replace("-", ""),
              "SCOPE": scope}
    plan = {"project.md.tmpl": "PROJECT.md", "architecture.md.tmpl": "docs/project/ARCHITECTURE.md",
            "roadmap.md.tmpl": "docs/project/ROADMAP.md", "decisions.md.tmpl": "docs/project/DECISIONS.md",
            "worklog.md.tmpl": f"docs/project/work/{args.date[:7]}.md"}
    if not args.scope:
        plan["scope.md.tmpl"] = scope
    rendered = {}
    for source, target in plan.items():
        path = safe_path(root, target)
        if path.exists():
            raise ValueError(f"refusing to overwrite {target}; maintain existing records instead")
        text = read(asset_dir / source)
        for key, value in values.items():
            text = text.replace("{{" + key + "}}", value)
        if re.search(r"\{\{[A-Z_]+\}\}", text):
            raise ValueError("unfilled template field")
        rendered[path] = text
    agents = root / "AGENTS.md"
    agents_text = read(agents) if args.agents and agents.exists() else ""
    if args.agents and ("project-records:start" in agents_text or "project-records:end" in agents_text):
        raise ValueError("existing AGENTS pointer; inspect it instead of overwriting")
    if args.agents and agents.is_symlink():
        raise ValueError("refusing to write through an AGENTS symlink")
    bundle = Path(__file__).resolve().parent.parent
    vendor = safe_path(root, "tools/maintain-project-records")
    copy_bundle = args.agents and args.validator_command == "tools/maintain-project-records/scripts/project_records.py" and vendor != bundle
    if copy_bundle and vendor.exists():
        existing = vendor / "scripts/project_records.py"
        if not existing.is_file() or existing.read_bytes() != Path(__file__).read_bytes():
            raise ValueError("existing project-record tool differs; inspect/upgrade explicitly")
        copy_bundle = False
    if copy_bundle:
        shutil.copytree(bundle, vendor, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store"))
    for path, text in rendered.items():
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("x", encoding="utf-8") as stream:
            stream.write(text)
    if args.agents:
        # Retain a portable command even when the skill is installed outside this repository.
        pointer = AGENTS.replace("tools/maintain-project-records/scripts/project_records.py", args.validator_command)
        agents.write_text(pointer + "\n" + agents_text, encoding="utf-8")
    return {"initialized": True, "files": [p.relative_to(root).as_posix() for p in rendered],
            "application_changed": False, "note": "Bootstrap facts remain unknown until populated from evidence."}


def output_path(root, path):
    """Never let a report option overwrite package.json or a source evidence JSON."""
    relative = path.resolve().relative_to(root.resolve()).as_posix()
    target = safe_path(root.resolve(), relative)
    if target.suffix != ".json":
        raise ValueError("output reports must use a .json path")
    if target.exists():
        previous = json.loads(read(target))
        if not isinstance(previous, dict) or previous.get("report_type") not in {"project-records-validation", "project-records-measurement", "project-records-init"}:
            raise ValueError("refusing to overwrite a JSON that is not a project-records report")
    return target


def measure(args):
    root = args.root.resolve()
    def count(paths):
        started = time.perf_counter()
        data = {p: read(safe_path(root, p)) for p in dict.fromkeys(paths)}
        return {"files": list(data), "characters": sum(map(len, data.values())),
                "estimated_tokens": sum(tokens(t) for t in data.values()),
                "local_read_ms": round((time.perf_counter() - started) * 1000, 3)}
    baseline, optimized = count(args.baseline), count(args.optimized)
    saved = baseline["estimated_tokens"] - optimized["estimated_tokens"]
    result = {"schema": SCHEMA, "baseline": baseline, "optimized": optimized,
              "estimated_tokens_saved_per_read": saved,
              "estimated_input_reduction_percent": round(saved / baseline["estimated_tokens"] * 100, 1) if baseline["estimated_tokens"] else None,
              "assumed_maintenance_tokens_per_handoff": args.maintenance_tokens,
              "estimated_net_tokens_saved_per_handoff": saved - args.maintenance_tokens,
              "method": "UTF-8 text read locally; token estimate = ceil(characters/4) per file.",
              "limitations": ["A comparison of the named reading scenarios, not measured model usage, cost or whole-task speedup.",
                              "Code context, conversation history, model output, reasoning, caching and setup/maintenance differ by session.",
                              "SigMap's code-context savings are separate and must not be added to this percentage."]}
    if args.assumed_input_tps:
        result["illustrative_input_processing_seconds_saved"] = round(saved / args.assumed_input_tps, 2)
        result["assumed_input_tokens_per_second"] = args.assumed_input_tps
        result["limitations"].append("Input throughput is a caller-supplied assumption; local file-read time is not LLM time.")
    if args.setup:
        setup = count(args.setup)
        net = saved - args.maintenance_tokens
        result["setup_reading"] = setup
        result["estimated_setup_reading_break_even_handoffs"] = math.ceil(setup["estimated_tokens"] / net) if net > 0 else None
        result["limitations"].append("Break-even covers only named setup reading, not creation or validation output tokens.")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=VERSION)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("validate", "init", "measure"):
        p = commands.add_parser(name)
        p.add_argument("--root", type=Path, default=Path.cwd())
        p.add_argument("--output", type=Path)
        p.add_argument("--verbose", action="store_true", help="print full report, including per-file budgets")
        if name == "init":
            p.add_argument("--project-id", required=True); p.add_argument("--name", required=True)
            p.add_argument("--date", default=dt.datetime.now(dt.timezone.utc).date().isoformat())
            p.add_argument("--scope"); p.add_argument("--agents", action="store_true")
            p.add_argument("--validator-command", default="tools/maintain-project-records/scripts/project_records.py")
        if name == "measure":
            p.add_argument("--baseline", nargs="+", required=True); p.add_argument("--optimized", nargs="+", required=True)
            p.add_argument("--setup", nargs="+"); p.add_argument("--maintenance-tokens", type=int, default=0)
            p.add_argument("--assumed-input-tps", type=float)
    args = parser.parse_args()
    try:
        target = output_path(args.root, args.output) if args.output else None
        if args.command == "measure" and (args.maintenance_tokens < 0 or (args.assumed_input_tps is not None and args.assumed_input_tps <= 0)):
            raise ValueError("cost/rate assumptions must be nonnegative; throughput must be positive")
        result = validate(args.root) if args.command == "validate" else initialize(args) if args.command == "init" else measure(args)
        result["report_type"] = "project-records-" + {"validate": "validation", "measure": "measurement", "init": "init"}[args.command]
        if target:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        displayed = result if args.verbose or args.command != "validate" else {k:v for k,v in result.items() if k not in {"files", "limitations"}}
        print(json.dumps(displayed, indent=2))
        return 1 if result.get("valid") is False else 0
    except (ValueError, OSError, json.JSONDecodeError) as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""Elephant-Goldfish Model (EGM) Spec Reviewer & Multi-Turn Resolver.

Bridges the Elephant (context-rich design spec) with the Goldfish (stateless auditor).
Prefetches grounded AST code bodies and project boundaries via `pk-mcp context`,
then packages an isolated review payload with three auditing lenses:
  1. Logic & Contract Blindspots
  2. Implementation Drift & Existing Code Conflicts
  3. Epistemic & Scope Boundary Violations

Features:
- Multi-turn review cycles: `--round <N>` and `--prior-findings <file>`
- Automated headless execution: `--exec-cmd "<command>"`
- Append audit findings into decision records without auto-accepting: `--resolve <findings_file>`
"""
import argparse
import datetime
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parent

GOLDFISH_REVIEW_PROMPT_TEMPLATE = """You are an independent, stateless Goldfish Reviewer.
You have ZERO prior conversation memory of how this proposal was drafted.
Your job is to audit this draft proposal with cold, skeptical, independent eyes.

Do NOT validate flawed assumptions. Probe aggressively for unstated risks.

=== DRAFT PROPOSAL TO AUDIT (ROUND {review_round}) ===
{spec_content}

{prior_findings_section}=== PREFETCHED CODE BODIES & PROJECT SCOPE (GROUND TRUTH) ===
{context_summary}

=== THREE AUDITING LENSES ===
Audit the proposal against these three rigorous criteria:

1. [LOGIC & CONTRACT BLINDSPOTS]
   - What unhandled edge cases, invalid inputs, or failure modes are unaddressed?
   - Are there missing rollback/recovery paths, race conditions, or type discrepancies?

2. [IMPLEMENTATION DRIFT & CONFLICTS]
   - Does this proposal conflict with existing functions or schemas shown in the prefetched code?
   - Does it assume functions exist that are absent from the catalog?

3. [EPISTEMIC & SCOPE BOUNDARY VIOLATIONS]
   - Does the proposal violate project boundaries (e.g., assuming external deployments, unverified providers, or network access excluded by SCOPE.md)?
   - Does it treat unverified facts or missing evidence as proven?

=== REQUIRED OUTPUT FORMAT ===
Produce a structured Markdown review:
## Goldfish Audit Findings
- **Verdict:** [APPROVED | REVISE_REQUIRED | REJECTED]
- **Round:** {review_round}
- **Summary:** Concise summary of critique.
### 1. Critical Gaps & Blindspots (Blockers)
- [Bullet points of must-fix issues, or "None identified"]
### 2. Implementation & Scope Conflicts
- [Bullet points of conflicts with existing code/scope, or "None identified"]
### 3. Recommended Resolutions
- [Concrete actionable fixes for the Elephant to resolve before implementation]
"""


def extract_title_or_query(spec_text: str, project_root: Path = None) -> str:
    title = ""
    lines = spec_text.splitlines()
    for line in lines:
        if line.startswith("# "):
            title = line[2:].strip()
            break

    # Extract backticked symbols from spec text
    backticked = set(re.findall(r"`([a-zA-Z_][a-zA-Z0-9_]*)`", spec_text))
    keywords = {"ts", "js", "json", "true", "false", "null", "none", "string", "number", "boolean", "package"}
    symbols = [s for s in backticked if s.lower() not in keywords and len(s) > 2]

    # Extract evidence file stems if present in frontmatter
    evidence_matches = re.findall(r'evidence:\s*\[([^\]]+)\]', spec_text)
    evidence_stems = []
    if evidence_matches:
        for item in evidence_matches[0].split(","):
            cleaned = item.strip().strip('"\'')
            if cleaned:
                evidence_stems.append(Path(cleaned).stem)

    parts = []
    if title:
        parts.append(title)
    if evidence_stems:
        parts.extend(evidence_stems)
    if symbols:
        parts.extend(symbols[:6])

    if not parts:
        return "Audit specification against project boundaries and code"
    return " ".join(parts)


def run_prefetch(project_root: Path, query: str) -> dict:
    pk_mcp_bin = shutil.which("pk-mcp")
    repo_cli = TOOLS_DIR.parent / "packages" / "mcp-server" / "dist" / "cli.js"
    if pk_mcp_bin:
        cmd = [pk_mcp_bin, "context", "--project", str(project_root), "--query", query]
    elif repo_cli.is_file():
        cmd = ["node", str(repo_cli), "context", "--project", str(project_root), "--query", query]
    else:
        raise FileNotFoundError("Missing pk-mcp CLI on PATH and packages/mcp-server/dist/cli.js")

    res = subprocess.run(cmd, cwd=str(project_root), capture_output=True, text=True, check=True)
    try:
        context = json.loads(res.stdout)
        code_files = []
        cat_path = project_root / "knowledge-project.json"
        if cat_path.is_file():
            try:
                cat_data = json.loads(cat_path.read_text(encoding="utf-8"))
                raw = cat_data.get("codeFiles", [])
                if isinstance(raw, list):
                    code_files = [str(f) for f in raw if isinstance(f, str)]
            except (json.JSONDecodeError, OSError):
                pass
        return {"context": context, "inventory": {"codeFiles": code_files}}
    except json.JSONDecodeError as e:
        raise ValueError(f"Failed to parse pk-mcp context JSON output: {e}\nRaw output:\n{res.stdout}")


def summarize_prefetch_context(payload: dict) -> str:
    context = payload.get("context", {})
    sources = context.get("sources", [])
    code = context.get("code", [])
    omitted = context.get("omitted", [])
    inventory = payload.get("inventory", {})

    lines = []
    lines.append(f"Project ID: {context.get('projectId', 'unknown')}")
    lines.append(f"Task Classification: {context.get('task', 'behavior')}")
    lines.append(f"Catalogued Code Files: {', '.join(inventory.get('codeFiles', []))}")

    if omitted:
        lines.append(f"Omitted Symbols/Files: {', '.join(omitted)}")

    lines.append("\n--- Canonical Records Loaded ---")
    for s in sources:
        lines.append(f"[{s.get('ref', 'R')}] {s.get('path')}:")
        text_preview = "\n".join(s.get("text", "").splitlines()[:15])
        lines.append(text_preview)
        lines.append("...")

    lines.append("\n--- Ground-Truth Code Bodies Prefetched ---")
    if not code:
        lines.append("(No code bodies prefetched)")
    for c in code:
        lines.append(f"[{c.get('ref', 'C')}] {c.get('path')} (symbol: {c.get('symbol')}, lines {c.get('start')}-{c.get('end')}):")
        lines.append(c.get("text", ""))
        if c.get("directCalls"):
            lines.append(f"  Calls: {', '.join(c.get('directCalls'))}")

    return "\n".join(lines)


def build_review_packet(
    spec_path: Path,
    project_root: Path,
    query: str = None,
    review_round: int = 1,
    prior_findings_path: Path = None,
) -> str:
    spec_content = spec_path.read_text(encoding="utf-8")
    if not query:
        query = extract_title_or_query(spec_content, project_root)

    # Ensure prefetch query includes implementation keywords so context engine routes to code prefetch
    lower_q = query.lower()
    code_query = query
    if not any(k in lower_q for k in ["function", "return", "implementation body", "boundary"]):
        code_query = f"{query} function return implementation body"

    payload = run_prefetch(project_root, code_query)
    context_summary = summarize_prefetch_context(payload)

    prior_findings_section = ""
    if prior_findings_path and prior_findings_path.is_file():
        findings_text = prior_findings_path.read_text(encoding="utf-8").strip()
        prior_findings_section = (
            f"=== PRIOR AUDIT FINDINGS (ROUND {review_round - 1}) ===\n"
            f"{findings_text}\n\n"
            f"Verify specifically whether the draft proposal resolved these past blockers "
            f"without introducing regressions.\n\n"
        )

    return GOLDFISH_REVIEW_PROMPT_TEMPLATE.format(
        spec_content=spec_content,
        prior_findings_section=prior_findings_section,
        context_summary=context_summary,
        review_round=review_round,
    )


VERDICT_LINE_RE = re.compile(
    r"^(?:-\s*)?\*\*Verdict:\*\*\s*(?:\*\*)?(APPROVED|REVISE_REQUIRED|REJECTED)(?:\*\*)?\s*$",
    re.IGNORECASE,
)
FINDINGS_HEADING_RE = re.compile(r"^#{1,6}\s+Goldfish Audit Findings\s*$", re.IGNORECASE)


def extract_verdict(findings_text: str) -> str:
    """Return the reviewer's verdict, or UNKNOWN when it is absent or ambiguous.

    A reviewer may echo the packet (which can contain earlier rounds' verdicts) before answering,
    so only the last "Goldfish Audit Findings" section counts. Lines inside code fences, block
    quotes or indented code are quotations, not verdicts. Conflicting verdicts give UNKNOWN.
    """
    lines = findings_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    fence = None
    live = []  # (line, is_quoted)
    for line in lines:
        m = re.match(r"^\s*(```|~~~)", line)
        if m:
            if fence is None:
                fence = m.group(1)
            elif fence == m.group(1):
                fence = None
            live.append((line, True))
            continue
        quoted = fence is not None or line.startswith(("    ", "\t")) or line.lstrip().startswith(">")
        live.append((line, quoted))

    last_heading = None
    for idx, (line, quoted) in enumerate(live):
        if not quoted and FINDINGS_HEADING_RE.match(line.strip()):
            last_heading = idx
    section = live[last_heading + 1 :] if last_heading is not None else live

    verdicts = []
    for line, quoted in section:
        if quoted:
            continue
        m = VERDICT_LINE_RE.match(line.strip())
        if m:
            verdicts.append(m.group(1).upper())
    if not verdicts or len(set(verdicts)) > 1:
        return "UNKNOWN"
    return verdicts[0]


def resolve_findings_into_spec(
    spec_path: Path,
    findings_path: Path,
    review_round: int,
    project_root: Path = None,
):
    findings_text = findings_path.read_text(encoding="utf-8")
    verdict = extract_verdict(findings_text)
    now_str = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    base = (project_root if project_root is not None else spec_path.parent).resolve()
    try:
        source_audit = findings_path.resolve().relative_to(base).as_posix()
    except ValueError:
        source_audit = findings_path.name

    resolution_block = f"""
## EGM Audit Resolution (Round {review_round})
- **Verdict:** {verdict}
- **Timestamp:** {now_str}
- **Auditor:** Independent Goldfish Auditor (EGM Protocol)
- **Source Audit:** `{source_audit}`

### Summary of Audit
{findings_text.strip()}
"""
    spec_content = spec_path.read_text(encoding="utf-8")

    # Never auto-accept `status: proposed` on LLM verdict; record findings for human sign-off.
    # Append resolution section
    spec_content = spec_content.rstrip() + "\n\n" + resolution_block.strip() + "\n"
    spec_path.write_text(spec_content, encoding="utf-8")
    print(f"Successfully recorded Goldfish findings (Verdict: {verdict}) into {spec_path}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spec_positional", nargs="?", type=Path, metavar="SPEC", help="Path to draft spec or decision markdown file")
    parser.add_argument("--spec", type=Path, help="Same as the positional SPEC argument")
    parser.add_argument("--root", type=Path, default=Path.cwd(), help="Project root directory")
    parser.add_argument("--query", type=str, help="Custom query for context prefetch")
    parser.add_argument("--round", type=int, default=1, help="Review round number (default 1)")
    parser.add_argument("--prior-findings", type=Path, help="Path to prior round findings")
    parser.add_argument("--output", type=Path, help="Path to save the generated Goldfish review packet")
    parser.add_argument("--exec-cmd", type=str, help="Command to execute with packet on stdin (e.g. LLM CLI)")
    parser.add_argument("--findings-out", type=Path, help="Path to save execution findings output")
    parser.add_argument("--resolve", type=Path, help="Resolve findings file directly into the spec document")
    args = parser.parse_args()

    if (args.spec is None) == (args.spec_positional is None):
        parser.error("give the spec file exactly once, as SPEC or --spec")
    root = args.root.resolve()
    spec = (args.spec or args.spec_positional).resolve()

    if not spec.is_file():
        print(f"Error: Spec file {spec} not found", file=sys.stderr)
        sys.exit(1)

    if args.resolve:
        findings = args.resolve.resolve()
        if not findings.is_file():
            print(f"Error: Findings file {findings} not found", file=sys.stderr)
            sys.exit(1)
        resolve_findings_into_spec(spec, findings, args.round, root)
        return

    packet = build_review_packet(spec, root, args.query, args.round, args.prior_findings)

    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(packet, encoding="utf-8")
        print(f"Goldfish review packet written to {args.output}")
    elif not args.exec_cmd:
        print(packet)

    if args.exec_cmd:
        print(f"Executing: {args.exec_cmd} ...")
        proc = subprocess.run(
            args.exec_cmd,
            shell=True,
            input=packet,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            print(f"Command failed (code {proc.returncode}):\n{proc.stderr}", file=sys.stderr)
            sys.exit(proc.returncode)

        result_text = proc.stdout
        if args.findings_out:
            args.findings_out.parent.mkdir(parents=True, exist_ok=True)
            args.findings_out.write_text(result_text, encoding="utf-8")
            print(f"Audit findings written to {args.findings_out}")
        else:
            print(result_text)


if __name__ == "__main__":
    main()

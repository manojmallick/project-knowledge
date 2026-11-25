#!/usr/bin/env python3
"""Detect and refresh record rot via frontmatter `code_refs` SHA-256 checks.

Each decision/record may include in YAML frontmatter:
  code_refs: [{"path": "src/service.ts", "verified_hash": "a1b2c3d4e5f6"}]

Usage:
  python3 tools/check_record_drift.py --root . [--strict]
  python3 tools/check_record_drift.py --root . --refresh docs/project/decisions/D-0002.md
"""
import argparse
import hashlib
import json
import re
import sys
from pathlib import Path


MAX_FILE_BYTES = 256 * 1024


def sha256_prefix(path: Path, length: int = 12) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:length]


def safe_local_file(root: Path, rel_path: str) -> Path:
    real_root = root.resolve()
    if (
        not rel_path
        or len(rel_path) > 240
        or rel_path.startswith("/")
        or "\\" in rel_path
    ):
        raise ValueError(f"Unsafe relative path: {rel_path}")
    parts = rel_path.split("/")
    if any(not p or p in {".", "..", ".git", "node_modules"} or p.startswith(".env") for p in parts):
        raise ValueError(f"Unsafe relative path: {rel_path}")
    candidate = (real_root / rel_path).resolve()
    try:
        candidate.relative_to(real_root)
    except ValueError as exc:
        raise ValueError(f"Path escapes project root: {rel_path}") from exc
    curr = real_root
    for part in parts:
        curr = curr / part
        if curr.is_symlink():
            raise ValueError(f"Symlink not supported: {rel_path}")
    if not candidate.is_file():
        raise FileNotFoundError(f"Not a file: {rel_path}")
    if candidate.stat().st_size > MAX_FILE_BYTES:
        raise ValueError(f"File exceeds 256 KiB limit: {rel_path}")
    return candidate


def _unquote(raw: str) -> str:
    t = raw.strip()
    if len(t) >= 2 and ((t[0] == '"' and t[-1] == '"') or (t[0] == "'" and t[-1] == "'")):
        return t[1:-1]
    return t


def parse_code_refs(text: str):
    norm = text.replace("\r\n", "\n")
    m = re.match(r"^---\n([\s\S]+?)\n---(?:\n|$)", norm)
    if not m:
        return None
    fm = m.group(1)
    inline = re.search(r"^code_refs:\s*(\[[^\n]*\])\s*$", fm, flags=re.MULTILINE)
    if inline:
        try:
            data = json.loads(inline.group(1))
            if isinstance(data, list):
                return data
        except json.JSONDecodeError:
            return "MALFORMED"

    block = re.search(r"^code_refs:\s*\n((?:[ \t]+.*\n?)*)", fm, flags=re.MULTILINE)
    if block:
        items = []
        current = None
        for line in block.group(1).splitlines():
            item_m = re.match(r"^[ \t]*-\s*(.*)$", line)
            if item_m:
                if current is not None:
                    items.append(current)
                    current = None
                body = item_m.group(1).strip()
                kv = re.match(r"^([a-z_]+):\s*(.*)$", body)
                if kv:
                    current = {kv.group(1): _unquote(kv.group(2))}
                continue
            attr_m = re.match(r"^[ \t]+([a-z_]+):\s*(.*)$", line)
            if attr_m and current is not None:
                current[attr_m.group(1)] = _unquote(attr_m.group(2))
        if current is not None:
            items.append(current)
        return items
    return None


def refresh_file(root: Path, rel_md: str) -> dict:
    md_path = safe_local_file(root, rel_md)
    text = md_path.read_text(encoding="utf-8")
    had_crlf = "\r\n" in text
    norm = text.replace("\r\n", "\n")
    refs = parse_code_refs(norm)
    if not isinstance(refs, list):
        return {"refreshed": False, "reason": "No code_refs field found"}
    updated = []
    for item in refs:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            continue
        target = safe_local_file(root, item["path"])
        updated.append({"path": item["path"], "verified_hash": sha256_prefix(target)})
    new_line = f"code_refs: {json.dumps(updated)}"
    if re.search(r"^code_refs:\s*\[[^\n]*\]", norm, flags=re.MULTILINE):
        new_text = re.sub(r"^code_refs:\s*\[[^\n]*\]", new_line, norm, count=1, flags=re.MULTILINE)
    else:
        new_text = re.sub(r"^code_refs:\s*\n(?:[ \t]+.*\n?)*", new_line + "\n", norm, count=1, flags=re.MULTILINE)
    if had_crlf:
        new_text = new_text.replace("\n", "\r\n")
    md_path.write_text(new_text, encoding="utf-8")
    return {"refreshed": True, "path": rel_md, "code_refs": updated}


def check_drift(root: Path) -> dict:
    candidates = [root / "PROJECT.md", root / "docs" / "project" / "ARCHITECTURE.md"]
    dec_dir = root / "docs" / "project" / "decisions"
    if dec_dir.is_dir():
        candidates.extend(sorted(dec_dir.glob("*.md")))

    checked = 0
    stale = []
    missing = []
    invalid_paths = []

    for md in candidates:
        if not md.is_file():
            continue
        refs = parse_code_refs(md.read_text(encoding="utf-8"))
        if refs == "MALFORMED":
            rel_md = md.relative_to(root).as_posix()
            invalid_paths.append({"record": rel_md, "path": "", "reason": "malformed code_refs frontmatter"})
            continue
        if not refs:
            continue
        rel_md = md.relative_to(root).as_posix()
        for item in refs:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                invalid_paths.append({"record": rel_md, "path": str(item), "reason": "invalid code_ref entry"})
                continue
            checked += 1
            rel_code = item["path"]
            expected = str(item.get("verified_hash", ""))
            try:
                code_path = safe_local_file(root, rel_code)
            except FileNotFoundError:
                missing.append({"record": rel_md, "path": rel_code})
                continue
            except ValueError as exc:
                invalid_paths.append({"record": rel_md, "path": rel_code, "reason": str(exc)})
                continue
            actual = sha256_prefix(code_path, max(len(expected), 12))
            if not re.fullmatch(r"[0-9a-fA-F]{8,}", expected) or not actual.lower().startswith(expected.lower()):
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    "verified_hash": expected or None,
                    "actual_hash": actual[:12],
                })

    return {
        "schema": "record-drift/v1",
        "valid": len(stale) == 0 and len(missing) == 0 and len(invalid_paths) == 0,
        "checked": checked,
        "stale": stale,
        "missing": missing,
        "invalidPaths": invalid_paths,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Check or refresh code_refs hashes in project records.")
    parser.add_argument("--root", default=".", help="Project root directory")
    parser.add_argument("--strict", action="store_true", help="Exit nonzero if any stale or missing code_refs exist")
    parser.add_argument("--refresh", default=None, help="Relative path to record markdown file to refresh")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if args.refresh:
        print(json.dumps(refresh_file(root, args.refresh), indent=2))
        return

    report = check_drift(root)
    print(json.dumps(report, indent=2))
    if args.strict and not report["valid"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

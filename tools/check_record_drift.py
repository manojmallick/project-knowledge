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
import os
import re
import sys
from pathlib import Path


MAX_FILE_BYTES = 256 * 1024
MAX_CODE_FILE_BYTES = 1024 * 1024
MAX_CODE_LINE_BYTES = 16 * 1024
CODE_EXTENSIONS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".sh", ".bash",
}
HEX_HASH_RE = re.compile(r"^[0-9a-fA-F]{8,}$")
CODE_REFS_KEY_RE = re.compile(r'^(?:code_refs|"code_refs"|\'code_refs\')\s*:')
TOP_KEY_RE = re.compile(r'^(?:[A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|\'[A-Za-z0-9_.-]+\')\s*:(.*)$')
BLOCK_ITEM_RE = re.compile(r"^[ \t]*-(?:\s+(.*)|\s*)$")
BLOCK_ATTR_RE = re.compile(r'^[ \t]+(?:([A-Za-z0-9_.-]+)|"([A-Za-z0-9_.-]+)"|\'([A-Za-z0-9_.-]+)\')\s*:\s*(.*)$')
INLINE_KV_RE = re.compile(r'^(?:([A-Za-z0-9_.-]+)|"([A-Za-z0-9_.-]+)"|\'([A-Za-z0-9_.-]+)\')\s*:\s*(.*)$')


def sha256_prefix(path: Path, length: int = 12) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:length]


def _resolve_verified_local_path(root: Path, rel_path: str) -> Path:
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
    return candidate


def safe_local_file(root: Path, rel_path: str) -> Path:
    candidate = _resolve_verified_local_path(root, rel_path)
    if candidate.stat().st_size > MAX_FILE_BYTES:
        raise ValueError(f"File exceeds 256 KiB limit: {rel_path}")
    return candidate


def safe_local_code_file(root: Path, rel_path: str) -> Path:
    candidate = _resolve_verified_local_path(root, rel_path)
    if candidate.suffix.lower() not in CODE_EXTENSIONS:
        if candidate.stat().st_size > MAX_FILE_BYTES:
            raise ValueError(f"File exceeds 256 KiB limit: {rel_path}")
        return candidate
    if candidate.stat().st_size > MAX_CODE_FILE_BYTES:
        raise ValueError(f"File exceeds 1 MiB limit: {rel_path}")
    raw = candidate.read_bytes()
    if b"\x00" in raw:
        raise ValueError(f"Binary file not supported: {rel_path}")
    if len(raw) > MAX_CODE_LINE_BYTES:
        for line in raw.splitlines():
            if len(line) > MAX_CODE_LINE_BYTES:
                raise ValueError(f"Line exceeds 16 KiB limit: {rel_path}")
    return candidate


def _unquote(raw: str) -> str:
    t = raw.strip()
    if len(t) >= 2 and ((t[0] == '"' and t[-1] == '"') or (t[0] == "'" and t[-1] == "'")):
        return t[1:-1]
    return t


def _strip_yaml_comment(raw: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(raw):
        if escaped:
            escaped = False
            continue
        if in_double:
            if ch == "\\":
                escaped = True
            elif ch == '"':
                in_double = False
            continue
        if in_single:
            if ch == "'":
                in_single = False
            continue
        if ch == '"':
            in_double = True
        elif ch == "'":
            in_single = True
        elif ch == "#" and (idx == 0 or raw[idx - 1].isspace()):
            return raw[:idx]
    return raw


def _extract_frontmatter_lines(text: str):
    """Return (status, bom, prefix_lines, fm_lines, suffix_text) for YAML frontmatter."""
    norm = text.replace("\r\n", "\n")
    bom = ""
    if norm.startswith("\ufeff"):
        bom = "\ufeff"
        norm = norm[1:]
    all_lines = norm.split("\n")
    idx = 0
    while idx < len(all_lines) and not all_lines[idx].strip():
        idx += 1
    if idx >= len(all_lines):
        return ("none", bom, [], [], "")
    first = all_lines[idx]
    if re.match(r"^---[ \t]*$", first):
        close_idx = None
        for j in range(idx + 1, len(all_lines)):
            if re.match(r"^---[ \t]*$", all_lines[j]):
                close_idx = j
                break
        if close_idx is None:
            return ("malformed", bom, all_lines[:idx], [], "")
        return ("ok", bom, all_lines[:idx], all_lines[idx + 1 : close_idx], "\n".join(all_lines[close_idx:]))
    if re.match(r"^-{2,}[ \t]*$", first):
        return ("malformed", bom, all_lines[:idx], [], "")
    return ("none", bom, [], [], "")


def _parse_code_refs_with_span(text: str):
    """Return (kind, items, span) where kind in {'none', 'empty', 'list', 'malformed'}."""
    status, _bom, _prefix, fm_lines, _suffix = _extract_frontmatter_lines(text)
    if status == "none":
        return ("none", None, None)
    if status == "malformed":
        return ("malformed", None, None)

    hits = [idx for idx, line in enumerate(fm_lines) if CODE_REFS_KEY_RE.match(line)]
    if not hits:
        return ("none", None, None)
    if len(hits) > 1:
        return ("malformed", None, None)

    start_idx = hits[0]
    after_colon = fm_lines[start_idx].split(":", 1)[1]
    after_clean = _strip_yaml_comment(after_colon).strip()

    # Case 1: Inline or multiline JSON array `code_refs: [...]`
    if after_clean.startswith("["):
        open_col = after_colon.find("[")
        buf = []
        depth = 0
        in_str = False
        escaped = False
        end_idx = None
        close_col = -1
        for line_idx in range(start_idx, len(fm_lines)):
            seg = fm_lines[line_idx][fm_lines[start_idx].find(":") + 1 + open_col :] if line_idx == start_idx else fm_lines[line_idx]
            for col_idx, ch in enumerate(seg):
                buf.append(ch)
                if escaped:
                    escaped = False
                    continue
                if in_str:
                    if ch == "\\":
                        escaped = True
                    elif ch == '"':
                        in_str = False
                    continue
                if ch == '"':
                    in_str = True
                elif ch == "[":
                    depth += 1
                elif ch == "]":
                    depth -= 1
                    if depth == 0:
                        end_idx = line_idx
                        close_col = col_idx
                        trailing = _strip_yaml_comment(seg[close_col + 1 :]).strip()
                        if trailing:
                            return ("malformed", None, None)
                        break
            if end_idx is not None:
                break
            buf.append("\n")

        if end_idx is None:
            return ("malformed", None, None)
        try:
            data = json.loads("".join(buf))
        except json.JSONDecodeError:
            return ("malformed", None, None)
        if not isinstance(data, list):
            return ("malformed", None, None)
        if len(data) == 0:
            return ("empty", [], (start_idx, end_idx))
        return ("list", data, (start_idx, end_idx))

    # Case 2: Scalar or unexpected value after `code_refs:` (only explicit `[]` counts as empty)
    if after_clean:
        return ("malformed", None, None)

    # Case 3: YAML block list (indented or unindented `- ...`)
    items = []
    current = None
    last_idx = start_idx
    for line_idx in range(start_idx + 1, len(fm_lines)):
        line = fm_lines[line_idx]
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if not line[0].isspace() and not stripped.startswith("-") and TOP_KEY_RE.match(line):
            break
        last_idx = line_idx
        item_m = BLOCK_ITEM_RE.match(line)
        if item_m:
            if current is not None:
                items.append(current)
                current = None
            body = _strip_yaml_comment(item_m.group(1) or "").strip()
            if not body:
                current = {}
            elif body.startswith("{"):
                try:
                    obj = json.loads(body)
                except json.JSONDecodeError:
                    return ("malformed", None, None)
                if not isinstance(obj, dict):
                    return ("malformed", None, None)
                items.append(obj)
            else:
                kv = INLINE_KV_RE.match(body)
                if not kv:
                    return ("malformed", None, None)
                k = kv.group(1) or kv.group(2) or kv.group(3)
                current = {k: _unquote(kv.group(4))}
            continue

        attr_m = BLOCK_ATTR_RE.match(line)
        if attr_m and current is not None:
            k = attr_m.group(1) or attr_m.group(2) or attr_m.group(3)
            val_clean = _strip_yaml_comment(attr_m.group(4)).strip()
            current[k] = _unquote(val_clean)
            continue

        return ("malformed", None, None)

    if current is not None:
        items.append(current)
    if not items:
        return ("malformed", None, None)
    return ("list", items, (start_idx, last_idx))


def parse_code_refs(text: str):
    kind, items, _span = _parse_code_refs_with_span(text)
    if kind == "none":
        return None
    if kind == "malformed":
        return "MALFORMED"
    return items


def refresh_file(root: Path, rel_md: str) -> dict:
    md_path = safe_local_file(root, rel_md)
    text = md_path.read_text(encoding="utf-8")
    had_crlf = "\r\n" in text
    norm = text.replace("\r\n", "\n")
    kind, refs, span = _parse_code_refs_with_span(norm)
    if kind == "none":
        raise ValueError(f"No code_refs field found in {rel_md}")
    if kind == "malformed" or refs is None or span is None:
        raise ValueError(f"Malformed code_refs frontmatter in {rel_md}; refusing without modification")
    if kind == "empty":
        return {"refreshed": False, "path": rel_md, "reason": "code_refs is explicitly empty ([])"}

    updated = []
    for item in refs:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
            raise ValueError(f"Invalid code_ref entry in {rel_md}; refusing without modification")
        target = safe_local_code_file(root, item["path"])
        updated.append({"path": item["path"], "verified_hash": sha256_prefix(target)})

    status, bom, prefix, fm_lines, suffix = _extract_frontmatter_lines(norm)
    if status != "ok":
        raise ValueError(f"Invalid frontmatter in {rel_md}")
    start_idx, end_idx = span
    new_fm_lines = fm_lines[:start_idx] + [f"code_refs: {json.dumps(updated)}"] + fm_lines[end_idx + 1 :]
    parts = prefix + ["---"] + new_fm_lines
    new_text = bom + "\n".join(parts) + "\n" + suffix
    if had_crlf:
        new_text = new_text.replace("\n", "\r\n")
    md_path.write_text(new_text, encoding="utf-8")
    return {"refreshed": True, "path": rel_md, "code_refs": updated}


def _iter_candidate_records(root: Path) -> list[str]:
    candidates = []
    entry = root / "PROJECT.md"
    if entry.exists() or entry.is_symlink():
        candidates.append("PROJECT.md")

    proj_dir = root / "docs" / "project"
    if proj_dir.is_dir() or proj_dir.is_symlink():
        found = []
        for dirpath, dirnames, filenames in os.walk(proj_dir, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in {".git", "node_modules"})
            for name in sorted(filenames):
                if name.endswith(".md"):
                    full = Path(dirpath) / name
                    found.append(full.relative_to(root).as_posix())
        candidates.extend(sorted(found))
    return candidates


def check_drift(root: Path) -> dict:
    checked = 0
    stale = []
    missing = []
    invalid_paths = []

    for rel_md in _iter_candidate_records(root):
        try:
            md = safe_local_file(root, rel_md)
            text = md.read_text(encoding="utf-8")
        except (ValueError, OSError, UnicodeDecodeError) as exc:
            invalid_paths.append({"record": rel_md, "path": rel_md, "reason": str(exc)})
            continue

        kind, refs, _span = _parse_code_refs_with_span(text)
        if kind in {"none", "empty"}:
            continue
        if kind == "malformed" or not isinstance(refs, list):
            invalid_paths.append({"record": rel_md, "path": "", "reason": "malformed code_refs frontmatter"})
            continue

        for item in refs:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
                invalid_paths.append({"record": rel_md, "path": str(item), "reason": "invalid code_ref entry"})
                continue
            checked += 1
            rel_code = item["path"]
            expected = item.get("verified_hash")
            try:
                code_path = safe_local_code_file(root, rel_code)
            except FileNotFoundError:
                missing.append({"record": rel_md, "path": rel_code})
                continue
            except ValueError as exc:
                invalid_paths.append({"record": rel_md, "path": rel_code, "reason": str(exc)})
                continue
            if not isinstance(expected, str) or not HEX_HASH_RE.fullmatch(expected):
                actual = sha256_prefix(code_path, 12)
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    "verified_hash": expected if isinstance(expected, str) and expected else None,
                    "actual_hash": actual,
                })
                continue
            actual = sha256_prefix(code_path, max(len(expected), 12))
            if not actual.lower().startswith(expected.lower()):
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    "verified_hash": expected,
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
    parser.add_argument("--strict", action="store_true", help="Exit nonzero if any stale, missing, or invalid code_refs exist")
    parser.add_argument("--refresh", default=None, help="Relative path to record markdown file to refresh")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if args.refresh:
        try:
            print(json.dumps(refresh_file(root, args.refresh), indent=2))
        except (ValueError, FileNotFoundError) as exc:
            print(json.dumps({"refreshed": False, "error": str(exc)}, indent=2), file=sys.stderr)
            sys.exit(1)
        return

    report = check_drift(root)
    print(json.dumps(report, indent=2))
    if args.strict and not report["valid"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

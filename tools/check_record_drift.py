#!/usr/bin/env python3
"""Detect and refresh record rot via frontmatter `code_refs` SHA-256 checks.

Each decision/record may include in YAML frontmatter:
  code_refs: [{"path": "src/service.ts", "verified_hash": "a1b2c3d4e5f6"}]

Usage:
  python3 tools/check_record_drift.py --root . [--strict] [--explain] [--propose drift-proposals/<name>.json] [--defer-symbol-pins]
  python3 tools/check_record_drift.py --root . --refresh docs/project/decisions/D-0002.md

Symbol pins (entries with "symbol") need a parser, which this script does not have: it fails them.
--defer-symbol-pins lists them as deferred instead, and is only safe where `pk-mcp drift --strict` also runs.
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import re
import stat
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple


MAX_FILE_BYTES = 256 * 1024
MAX_CODE_FILE_BYTES = 1024 * 1024
MAX_CODE_LINE_BYTES = 16 * 1024
CODE_EXTENSIONS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".sh", ".bash",
}
HEX_HASH_RE = re.compile(r"^[0-9a-fA-F]{8,}$")
# Shared record grammar. packages/mcp-server/src/records.ts implements the same rules and both
# are exercised by tools/drift-conformance.json; change them together.
LINE_BREAKS_RE = re.compile("\r\n?|\u0085|\u2028|\u2029")
FENCE_LINE_RE = re.compile(r"^---(?:[ \t]+#.*|[ \t]*)$")
BLANK_LINE_RE = re.compile(r"^[ \t]*$")
CODE_REFS_KEY_RE = re.compile(r'^(?:code_refs|"code_refs"|\'code_refs\')[ \t]*:')
# Looser on purpose: wrong case, indentation or a `? ` complex-key prefix is a near miss that must fail closed.
CODE_REFS_KEY_ANY_INDENT_RE = re.compile(r'^[ \t]*(?:\?[ \t]+)?(?:code_refs|"code_refs"|\'code_refs\')[ \t]*(?::|$)', re.IGNORECASE)
CODE_FENCE_RE = re.compile(r"^[ \t]*(```|~~~)")
EVIDENCE_KEY_RE = re.compile(r"^evidence:(?:\s*(.*))?$")
RECORD_ROLES = ("scope", "architecture", "roadmap", "decisions", "worklog")
TOP_KEY_RE = re.compile(r'^(?:[A-Za-z0-9_.-]+|"[A-Za-z0-9_.-]+"|\'[A-Za-z0-9_.-]+\')\s*:(.*)$')
BLOCK_ITEM_RE = re.compile(r"^[ \t]*-(?:\s+(.*)|\s*)$")
BLOCK_ATTR_RE = re.compile(r'^[ \t]+(?:([A-Za-z0-9_.-]+)|"([A-Za-z0-9_.-]+)"|\'([A-Za-z0-9_.-]+)\')\s*:\s*(.*)$')
INLINE_KV_RE = re.compile(r'^(?:([A-Za-z0-9_.-]+)|"([A-Za-z0-9_.-]+)"|\'([A-Za-z0-9_.-]+)\')\s*:\s*(.*)$')


def sha256_prefix(path: Path, length: int = 12) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:length]


SYMBOL_PIN_MESSAGE = (
    "symbol pin cannot be verified by the Python checker (it has no parser); "
    "`pk-mcp drift` is required: node packages/mcp-server/dist/cli.js drift --root <project> --strict"
)
PROPOSAL_DIR = "drift-proposals"
PROPOSAL_SCHEMA = "record-drift-proposal/v1"
MAX_PROPOSAL_BYTES = 16 * 1024 * 1024
DEFERRED_MESSAGE = "deferred to `pk-mcp drift`; NOT verified by this checker"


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


def read_record_text(path: Path) -> str:
    """Decode a record without newline translation so both checkers see the same characters."""
    return path.read_bytes().decode("utf-8")


def _has_stray_code_refs(lines) -> bool:
    """A `code_refs:` line outside recognised frontmatter (and outside code fences) must fail closed."""
    fence = None
    for line in lines:
        m = CODE_FENCE_RE.match(line)
        if m:
            if fence is None:
                fence = m.group(1)
            elif fence == m.group(1):
                fence = None
            continue
        if fence is None and CODE_REFS_KEY_ANY_INDENT_RE.match(line):
            return True
    return False


def _extract_frontmatter_lines(text: str):
    """Return (status, bom, prefix_lines, fm_lines, suffix_text) for YAML frontmatter."""
    norm = LINE_BREAKS_RE.sub("\n", text)
    bom = ""
    if norm.startswith("\ufeff"):
        bom = "\ufeff"
        norm = norm[1:]
    all_lines = norm.split("\n")
    idx = 0
    while idx < len(all_lines) and BLANK_LINE_RE.match(all_lines[idx]):
        idx += 1
    if idx >= len(all_lines):
        return ("none", bom, [], [], "")
    first = all_lines[idx]
    if FENCE_LINE_RE.match(first):
        close_idx = None
        for j in range(idx + 1, len(all_lines)):
            if FENCE_LINE_RE.match(all_lines[j]):
                close_idx = j
                break
        if close_idx is None:
            return ("malformed", bom, all_lines[:idx], [], "")
        return ("ok", bom, all_lines[:idx], all_lines[idx + 1 : close_idx], "\n".join(all_lines[close_idx:]))
    if re.match(r"^-{2,}[ \t]*$", first):
        return ("malformed", bom, all_lines[:idx], [], "")
    if _has_stray_code_refs(all_lines):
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
        # An indented or nested `code_refs:` would otherwise be skipped without a check.
        if any(CODE_REFS_KEY_ANY_INDENT_RE.match(line) for line in fm_lines):
            return ("malformed", None, None)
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
            if k in current:
                return ("malformed", None, None)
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
    text = read_record_text(md_path)
    had_crlf = "\r\n" in text
    norm = LINE_BREAKS_RE.sub("\n", text)
    kind, refs, span = _parse_code_refs_with_span(norm)
    if kind == "none":
        raise ValueError(f"No code_refs field found in {rel_md}")
    if kind == "malformed" or refs is None or span is None:
        raise ValueError(f"Malformed code_refs frontmatter in {rel_md}; refusing without modification")
    if kind == "empty":
        return {"refreshed": False, "path": rel_md, "reason": "code_refs is explicitly empty ([])"}

    updated = []
    skipped_symbol_pins = []
    for item in refs:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
            raise ValueError(f"Invalid code_ref entry in {rel_md}; refusing without modification")
        target = safe_local_code_file(root, item["path"])
        # Keep any extra fields the author added to the reference (symbol, note, ...).
        entry = dict(item)
        if "symbol" in item:
            sym = item["symbol"]
            if not isinstance(sym, str) or not sym.strip():
                raise ValueError(f"Invalid symbol in code_ref entry for {item['path']} in {rel_md}")
            # The entry is kept byte for byte: only a parser can compute this hash.
            skipped_symbol_pins.append({"path": item["path"], "symbol": sym, "reason": SYMBOL_PIN_MESSAGE})
        else:
            entry["verified_hash"] = sha256_prefix(target)
        updated.append(entry)

    status, bom, prefix, fm_lines, suffix = _extract_frontmatter_lines(norm)
    if status != "ok":
        raise ValueError(f"Invalid frontmatter in {rel_md}")
    start_idx, end_idx = span
    new_fm_lines = fm_lines[:start_idx] + [f"code_refs: {json.dumps(updated)}"] + fm_lines[end_idx + 1 :]
    parts = prefix + ["---"] + new_fm_lines
    new_text = bom + "\n".join(parts) + "\n" + suffix
    if had_crlf:
        new_text = new_text.replace("\n", "\r\n")
    skipped = {"skippedSymbolPins": skipped_symbol_pins} if skipped_symbol_pins else {}
    if new_text == text:
        reason = "symbol pins not refreshed; whole-file hashes already current" if skipped else "hashes already current"
        return {"refreshed": False, "path": rel_md, "reason": reason, "code_refs": updated, **skipped}
    # Write through a sibling temp file so an interrupted run cannot leave a half-written record.
    tmp_path = md_path.with_name(md_path.name + ".refresh-tmp")
    tmp_path.write_bytes(new_text.encode("utf-8"))
    os.replace(tmp_path, md_path)
    return {"refreshed": True, "path": rel_md, "code_refs": updated, **skipped}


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
                if name.lower().endswith(".md"):
                    full = Path(dirpath) / name
                    found.append(full.relative_to(root).as_posix())
        candidates.extend(sorted(found))

    # Records the MCP server serves from outside docs/project/ must be checked too.
    extra = []
    try:
        entry_text = read_record_text(safe_local_file(root, "PROJECT.md"))
        status, _b, _p, fm_lines, _s = _extract_frontmatter_lines(entry_text)
        if status == "ok":
            for line in fm_lines:
                m = re.match(r"^([a-z_]+):\s*(.*)$", line)
                if m and m.group(1) in RECORD_ROLES:
                    value = _unquote(_strip_yaml_comment(m.group(2)))
                    if value.endswith(".md"):
                        extra.append(value)
    except (ValueError, OSError):
        pass  # PROJECT.md is already a candidate and reports its own problems
    catalog_path = root / "knowledge-project.json"
    if catalog_path.exists() or catalog_path.is_symlink():
        # A broken catalog raises ValueError: check_drift reports it and fails closed.
        try:
            catalog = json.loads(read_record_text(safe_local_file(root, "knowledge-project.json")))
        except json.JSONDecodeError as exc:
            raise ValueError(f"knowledge-project.json is not valid JSON: {exc}") from exc
        if not isinstance(catalog, dict):
            raise ValueError("knowledge-project.json must be a JSON object")
        records = catalog.get("records", [])
        if not isinstance(records, list) or not all(
            isinstance(r, dict) and isinstance(r.get("path"), str) for r in records
        ):
            raise ValueError("knowledge-project.json: records must be an array of { path, topics? } objects")
        for r in records:
            if r["path"].endswith(".md"):
                extra.append(r["path"])
    seen = set(candidates)
    for rel in sorted(extra):
        if rel not in seen:
            seen.add(rel)
            candidates.append(rel)
    return candidates


def _parse_evidence(text: str):
    """Return the frontmatter `evidence` entries that are plain strings (inline JSON or block list)."""
    status, _bom, _prefix, fm_lines, _suffix = _extract_frontmatter_lines(text)
    if status != "ok":
        return []
    for idx, line in enumerate(fm_lines):
        m = EVIDENCE_KEY_RE.match(line)
        if not m:
            continue
        value = _strip_yaml_comment(m.group(1) or "").strip()
        if value:
            try:
                data = json.loads(value)
            except json.JSONDecodeError:
                return []
            return [x for x in data if isinstance(x, str)] if isinstance(data, list) else []
        items = []
        for sub in fm_lines[idx + 1 :]:
            if not re.match(r"^[ \t]+", sub):
                break
            item_m = re.match(r"^[ \t]*-\s*(.*)$", sub)
            if not item_m:
                continue
            body = _strip_yaml_comment(item_m.group(1)).strip()
            if body and not re.match(r"^[a-z_]+:\s*", body):
                items.append(_unquote(body))
        return items
    return []


def check_drift(root: Path, explain: bool = False, defer_symbol_pins: bool = False) -> dict:
    checked = 0
    deferred = []
    stale = []
    missing = []
    invalid_paths = []
    explanations = []
    proposal_records = []

    if not root.is_dir():
        raise NotADirectoryError(f"Project root is not a directory: {root}")
    try:
        candidates = _iter_candidate_records(root)
    except (ValueError, OSError) as exc:
        candidates = []
        reason = str(exc)
        invalid_paths.append({"record": "knowledge-project.json", "path": "knowledge-project.json", "reason": reason})
        if explain:
            explanations.append({
                "record": "knowledge-project.json",
                "path": "knowledge-project.json",
                "status": "invalid_catalog",
                "verified_hash": None,
                "actual_hash": None,
                "detail": reason,
            })

    for rel_md in candidates:
        try:
            md = safe_local_file(root, rel_md)
            text = read_record_text(md)
        except (ValueError, OSError, UnicodeDecodeError) as exc:
            reason = str(exc)
            invalid_paths.append({"record": rel_md, "path": rel_md, "reason": reason})
            if explain:
                explanations.append({
                    "record": rel_md,
                    "path": rel_md,
                    "status": "invalid_record",
                    "verified_hash": None,
                    "actual_hash": None,
                    "detail": reason,
                })
            continue

        # Same rule as the Node checker: a declared evidence file must exist and be a safe local file.
        for ev in _parse_evidence(text):
            try:
                safe_local_file(root, ev)
            except (ValueError, OSError) as exc:
                reason = f"invalid or missing evidence file: {exc}"
                invalid_paths.append({"record": rel_md, "path": ev, "reason": reason})
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": ev,
                        "status": "invalid_evidence",
                        "verified_hash": None,
                        "actual_hash": None,
                        "detail": reason,
                    })

        kind, refs, _span = _parse_code_refs_with_span(text)
        if kind in {"none", "empty"}:
            continue
        if kind == "malformed" or not isinstance(refs, list):
            invalid_paths.append({"record": rel_md, "path": "", "reason": "malformed code_refs frontmatter"})
            if explain:
                explanations.append({
                    "record": rel_md,
                    "path": "",
                    "status": "malformed_frontmatter",
                    "verified_hash": None,
                    "actual_hash": None,
                    "detail": "malformed code_refs frontmatter; check YAML syntax and indentation",
                })
            continue

        rec_changes = []
        rec_proposed = []
        for item in refs:
            if not isinstance(item, dict) or not isinstance(item.get("path"), str) or not item["path"].strip():
                invalid_paths.append({"record": rel_md, "path": str(item), "reason": "invalid code_ref entry"})
                continue
            has_symbol = "symbol" in item
            sym_val = item.get("symbol")
            if has_symbol and (not isinstance(sym_val, str) or not sym_val.strip()):
                reason = f"invalid code_ref symbol field for {item['path']}"
                invalid_paths.append({"record": rel_md, "path": item["path"], "reason": reason})
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": item["path"],
                        "status": "invalid_symbol",
                        "verified_hash": None,
                        "actual_hash": None,
                        "detail": reason,
                    })
                continue

            checked += 1
            rel_code = item["path"]
            sym_name = sym_val.strip() if isinstance(sym_val, str) else None
            expected = item.get("verified_hash")
            expected_valid = isinstance(expected, str) and bool(HEX_HASH_RE.fullmatch(expected))
            req_len = max(len(expected), 12) if expected_valid else 12

            try:
                code_path = safe_local_code_file(root, rel_code)
            except FileNotFoundError:
                missing.append({"record": rel_md, "path": rel_code, **({"symbol": sym_name} if sym_name else {})})
                rec_changes.append({
                    "path": rel_code,
                    **({"symbol": sym_name} if sym_name else {}),
                    "status": "missing_file",
                    "currentHash": expected if isinstance(expected, str) else None,
                    "proposedHash": None,
                    "canAutoPropose": False,
                    "reason": f"Referenced file does not exist: {rel_code}",
                })
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        **({"symbol": sym_name} if sym_name else {}),
                        "status": "missing_file",
                        "verified_hash": expected if isinstance(expected, str) else None,
                        "actual_hash": None,
                        "detail": f"Referenced file not found: {rel_code}",
                    })
                continue
            except ValueError as exc:
                reason = str(exc)
                invalid_paths.append({"record": rel_md, "path": rel_code, "reason": reason})
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        **({"symbol": sym_name} if sym_name else {}),
                        "status": "invalid_path",
                        "verified_hash": expected if isinstance(expected, str) else None,
                        "actual_hash": None,
                        "detail": reason,
                    })
                continue

            if sym_name is not None and defer_symbol_pins:
                # Everything that needs no parser is still enforced: file, path, symbol name, hash format.
                rec_proposed.append(dict(item))
                if expected_valid:
                    checked -= 1  # counted above, but this checker verifies nothing about it
                    status, detail = "deferred", DEFERRED_MESSAGE
                    deferred.append({"record": rel_md, "path": rel_code, "symbol": sym_name,
                                     "verified_hash": expected, "reason": detail})
                else:
                    status, detail = "short_hash", f"Short or missing verified_hash for {rel_code}#{sym_name}; require >= 8 hex chars."
                    stale.append({"record": rel_md, "path": rel_code, "symbol": sym_name,
                                  "verified_hash": expected if isinstance(expected, str) and expected else None,
                                  "actual_hash": None, "reason": detail})
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        "symbol": sym_name,
                        "status": status,
                        "verified_hash": expected if isinstance(expected, str) else None,
                        "actual_hash": None,
                        "detail": detail,
                    })
                continue

            if sym_name is not None:
                reason = f"{rel_code}#{sym_name}: {SYMBOL_PIN_MESSAGE}"
                invalid_paths.append({"record": rel_md, "path": rel_code, "symbol": sym_name, "reason": reason})
                rec_proposed.append(dict(item))
                rec_changes.append({
                    "path": rel_code,
                    "symbol": sym_name,
                    "status": "unverifiable_symbol",
                    "currentHash": expected if isinstance(expected, str) else None,
                    "proposedHash": None,
                    "canAutoPropose": False,
                    "reason": reason,
                })
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        "symbol": sym_name,
                        "status": "unverifiable_symbol",
                        "verified_hash": expected if isinstance(expected, str) else None,
                        "actual_hash": None,
                        "detail": reason,
                    })
                continue

            actual = sha256_prefix(code_path, req_len)
            actual_short = actual[:12]
            if not expected_valid:
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    "verified_hash": expected if isinstance(expected, str) and expected else None,
                    "actual_hash": actual_short,
                })
                new_entry = dict(item)
                new_entry["verified_hash"] = actual_short
                rec_proposed.append(new_entry)
                rec_changes.append({
                    "path": rel_code,
                    "status": "short_hash",
                    "currentHash": expected if isinstance(expected, str) else None,
                    "proposedHash": actual_short,
                    "canAutoPropose": True,
                    "reason": f"Short or missing verified_hash for {rel_code}; require >= 8 hex chars.",
                })
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        "status": "short_hash",
                        "verified_hash": expected if isinstance(expected, str) and expected else None,
                        "actual_hash": actual_short,
                        "detail": f"Short/missing hash on {rel_code}: actual={actual_short}.",
                    })
                continue

            if not actual.lower().startswith(expected.lower()):
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    "verified_hash": expected,
                    "actual_hash": actual_short,
                })
                new_entry = dict(item)
                new_entry["verified_hash"] = actual_short
                rec_proposed.append(new_entry)
                rec_changes.append({
                    "path": rel_code,
                    "status": "stale_hash",
                    "currentHash": expected,
                    "proposedHash": actual_short,
                    "canAutoPropose": True,
                    "reason": f"Hash mismatch on {rel_code}: record pins {expected}, live content hashes to {actual_short}. Review prose before refreshing.",
                })
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        "status": "stale_hash",
                        "verified_hash": expected,
                        "actual_hash": actual_short,
                        "detail": f"Hash mismatch on {rel_code}: pinned {expected} != actual {actual_short}. Inspect diff and update record prose before refreshing.",
                    })
            else:
                new_entry = dict(item)
                rec_proposed.append(new_entry)
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        "status": "verified",
                        "verified_hash": expected,
                        "actual_hash": actual_short,
                        "detail": f"Verified {rel_code} ({actual_short}).",
                    })

        if rec_changes:
            proposal_records.append({
                "record": rel_md,
                "changes": rec_changes,
                **({"proposedCodeRefsLine": f"code_refs: {json.dumps(rec_proposed)}"} if rec_proposed else {}),
            })

    report = {
        "schema": "record-drift/v1",
        "valid": len(stale) == 0 and len(missing) == 0 and len(invalid_paths) == 0,
        "checked": checked,
        "stale": stale,
        "missing": missing,
        "invalidPaths": invalid_paths,
    }
    if defer_symbol_pins:
        report["deferred"] = deferred
    if explain:
        report["explanations"] = explanations
    report["_proposalRecords"] = proposal_records
    return report


def _is_earlier_proposal(path: Path) -> bool:
    try:
        if path.stat().st_size > MAX_PROPOSAL_BYTES:
            return False
        data = json.loads(path.read_bytes().decode("utf-8"))
    except (OSError, ValueError):
        return False
    return isinstance(data, dict) and data.get("schema") == PROPOSAL_SCHEMA


def _resolve_proposal_target(root: Path, proposal_path_str: str) -> Tuple[Path, str, bool]:
    """A file safe to write: inside PROPOSAL_DIR, reached through no symlink, absent or an earlier proposal."""
    if not proposal_path_str or not proposal_path_str.strip():
        raise ValueError("Proposal output path must be non-empty")
    real_root = root.resolve()
    # Lexical normalisation only: nothing is followed until each component has been checked.
    lexical = Path(os.path.normpath(real_root / proposal_path_str))
    parts: Tuple[str, ...] = ()
    # An absolute path may spell the root through a symlink (/var for /private/var on macOS).
    for base in (real_root, Path(os.path.abspath(root))):
        try:
            parts = lexical.relative_to(base).parts
            break
        except ValueError:
            continue
    if len(parts) < 2 or parts[0] != PROPOSAL_DIR or ".." in parts:
        raise ValueError(f"Proposals may only be written to a file inside {PROPOSAL_DIR}/: {proposal_path_str}")
    current = real_root
    exists = False
    for index, part in enumerate(parts):
        current = current / part
        try:
            mode = os.lstat(current).st_mode
        except FileNotFoundError:
            break
        last = index == len(parts) - 1
        if stat.S_ISLNK(mode):
            raise ValueError(f"Refusing to write a proposal through a symlink: {proposal_path_str}")
        if not last and not stat.S_ISDIR(mode):
            raise ValueError(f"Not a directory on the proposal path: {proposal_path_str}")
        if last:
            if not stat.S_ISREG(mode) or not _is_earlier_proposal(current):
                raise ValueError(f"Refusing to overwrite an existing file that is not an earlier proposal: {proposal_path_str}")
            exists = True
    return real_root.joinpath(*parts), "/".join(parts), exists


def write_proposal_file(root: Path, proposal_path_str: str, proposal_records: List[dict]) -> str:
    out_path, rel_out, exists = _resolve_proposal_target(root, proposal_path_str)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema": PROPOSAL_SCHEMA,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "applied": False,
        "requiresHumanReview": True,
        "staleRecords": proposal_records,
    }
    body = json.dumps(payload, indent=2) + "\n"
    # Mode "x" fails rather than replace a file that appeared since the check.
    target = out_path.with_name(f"{out_path.name}.proposal-tmp-{os.getpid()}") if exists else out_path
    with open(target, "x", encoding="utf-8") as handle:
        handle.write(body)
    if exists:
        os.replace(target, out_path)
    return rel_out


def main() -> None:
    parser = argparse.ArgumentParser(description="Check or refresh code_refs hashes in project records.")
    parser.add_argument("--root", default=".", help="Project root directory")
    parser.add_argument("--strict", action="store_true", help="Exit nonzero if any stale, missing, or invalid code_refs exist")
    parser.add_argument("--explain", action="store_true", help="Include detailed per-reference hash verification explanations")
    parser.add_argument("--propose", default=None, help=f"Write a refresh proposal to a file inside {PROPOSAL_DIR}/ (never replaces anything but an earlier proposal)")
    parser.add_argument("--refresh", default=None, help="Relative path to record markdown file to refresh")
    parser.add_argument("--defer-symbol-pins", action="store_true",
                        help="List symbol pins as deferred (not verified) instead of failing; run `pk-mcp drift --strict` too")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if args.refresh and args.propose:
        print(json.dumps({"error": "--refresh and --propose cannot be used together"}, indent=2), file=sys.stderr)
        sys.exit(1)
    if args.refresh and args.defer_symbol_pins:
        print(json.dumps({"error": "--defer-symbol-pins applies to checking and cannot be used with --refresh"}, indent=2), file=sys.stderr)
        sys.exit(1)
    if args.refresh:
        try:
            result = refresh_file(root, args.refresh)
            print(json.dumps(result, indent=2))
            if result.get("skippedSymbolPins"):
                # A script must not read this as "every pin in the record is current".
                sys.exit(1)
        except (ValueError, LookupError, OSError) as exc:
            print(json.dumps({"refreshed": False, "error": str(exc)}, indent=2), file=sys.stderr)
            sys.exit(1)
        return

    try:
        report = check_drift(root, explain=args.explain, defer_symbol_pins=args.defer_symbol_pins)
    except NotADirectoryError as exc:
        # A wrong --root must never look like a clean project.
        print(json.dumps({"schema": "record-drift/v1", "valid": False, "error": str(exc)}, indent=2), file=sys.stderr)
        sys.exit(2)
    proposal_records = report.pop("_proposalRecords", [])
    if args.propose is not None:
        try:
            written = write_proposal_file(root, args.propose, proposal_records)
        except (ValueError, OSError) as exc:
            print(json.dumps({"schema": "record-drift/v1", "valid": False, "error": str(exc)}, indent=2), file=sys.stderr)
            sys.exit(1)
        report["proposalFile"] = written
        report["applied"] = False
        report["modifiedRecords"] = []
    print(json.dumps(report, indent=2))
    if report.get("deferred"):
        print(f"warning: {len(report['deferred'])} symbol pin(s) deferred and NOT verified by this run; "
              "they are only checked if `pk-mcp drift --strict` also runs", file=sys.stderr)
    if args.strict and not report["valid"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

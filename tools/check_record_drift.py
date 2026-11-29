#!/usr/bin/env python3
"""Detect and refresh record rot via frontmatter `code_refs` SHA-256 checks.

Each decision/record may include in YAML frontmatter:
  code_refs: [{"path": "src/service.ts", "verified_hash": "a1b2c3d4e5f6"}]

Usage:
  python3 tools/check_record_drift.py --root . [--strict] [--explain] [--propose proposal.json]
  python3 tools/check_record_drift.py --root . --refresh docs/project/decisions/D-0002.md
"""
import argparse
from datetime import datetime, timezone
import hashlib
import json
import os
import re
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


def sha256_text_prefix(text: str, length: int = 12) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:length]


_CONTROL_FLOW_KEYWORDS = frozenset({
    "if", "else", "for", "while", "switch", "catch", "return", "throw", "new",
    "await", "typeof", "delete", "void", "sizeof", "select", "match", "loop",
})
_PY_DEF_RE = re.compile(r"^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(")
_PY_CLASS_RE = re.compile(r"^class\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:[:(\[]|$)")
_JS_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}
_CPP_JAVA_EXTS = {".java", ".c", ".h", ".cpp"}
_JS_FUNC_RE = re.compile(
    r"^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\("
)
_JS_ARROW_RE = re.compile(
    r"^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)"
)
_JS_CLASS_RE = re.compile(r"^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)\b")
_JS_TYPE_RE = re.compile(r"^(?:export\s+)?(interface|type|enum|namespace)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b")
_JS_METHOD_RE = re.compile(
    r"^(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([#A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>]*>)?\s*\("
)
_GO_FUNC_RE = re.compile(r"^func\s+(?:\((?:[A-Za-z_][A-Za-z0-9_]*\s+)?\*?([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:\[[^\]]*\]\s*)?\(")
_GO_TYPE_RE = re.compile(r"^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b")
_RS_FN_RE = re.compile(
    r'^(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]+"\s+)?)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\b'
)
_RS_TYPE_RE = re.compile(r"^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)\b")
_RS_IMPL_RE = re.compile(r"^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_][A-Za-z0-9_]*)\b")
_SH_FUNC_RE = re.compile(r"^(?:function\s+([A-Za-z_][A-Za-z0-9_-]*)(?:\s*\(\))?|([A-Za-z_][A-Za-z0-9_-]*)\s*\(\))")
_JAVA_TYPE_RE = re.compile(r"^(?:(?:public|private|protected|static|final|abstract|sealed)\s+)*(?:class|interface|enum|record|struct)\s+([A-Za-z_][A-Za-z0-9_]*)\b")
_JAVA_FUNC_RE = re.compile(r"^(?:[\w:<>*&\s\[\]]+\s+)?([~A-Za-z_][A-Za-z0-9_]*)\s*\(")


def _extract_python_symbol_spans(lines: List[str]) -> List[dict]:
    """Deterministic Python AST-free symbol boundary extractor matching Node records.ts."""
    prev_non_blank = [0] * (len(lines) + 1)
    last_code = 0
    for idx, line in enumerate(lines, 1):
        stripped = line.strip()
        if stripped and not (not line.startswith((" ", "\t")) and stripped.startswith("#")):
            last_code = idx
        prev_non_blank[idx] = last_code

    symbols: List[dict] = []
    stack: List[dict] = []
    in_triple: Optional[str] = None

    for ln, raw in enumerate(lines, 1):
        line_started_in_str = in_triple is not None
        i = 0
        escaped = False
        while i < len(raw):
            ch = raw[i]
            if in_triple is not None:
                if escaped:
                    escaped = False
                    i += 1
                    continue
                if ch == "\\":
                    escaped = True
                    i += 1
                    continue
                if raw.startswith(in_triple, i):
                    in_triple = None
                    i += 3
                    continue
                i += 1
                continue
            if ch == "#":
                break
            if raw.startswith('"""', i) or raw.startswith("'''", i):
                in_triple = raw[i : i + 3]
                i += 3
                continue
            if ch in ('"', "'"):
                q = ch
                i += 1
                esc = False
                while i < len(raw):
                    if esc:
                        esc = False
                    elif raw[i] == "\\":
                        esc = True
                    elif raw[i] == q:
                        break
                    i += 1
            i += 1

        if line_started_in_str:
            continue
        stripped = raw.lstrip(" \t")
        if not stripped or stripped.startswith("#"):
            continue
        expanded = raw[: len(raw) - len(stripped)].replace("\t", "    ")
        indent = len(expanded)

        m_def = _PY_DEF_RE.match(stripped)
        m_cls = None if m_def else _PY_CLASS_RE.match(stripped)
        if not m_def and not m_cls:
            continue

        start_ln = ln
        while start_ln > 1:
            above = lines[start_ln - 2]
            ab_stripped = above.lstrip(" \t")
            ab_ind = len(above[: len(above) - len(ab_stripped)].replace("\t", "    "))
            if ab_stripped.startswith("@") and ab_ind == indent:
                start_ln -= 1
            else:
                break

        close_at = max(1, prev_non_blank[start_ln - 1])
        while stack and stack[-1]["indent"] >= indent:
            top = stack.pop()
            top["end"] = max(top["start"], close_at)

        parent = stack[-1]["name"] if stack else None
        name = m_def.group(1) if m_def else m_cls.group(1)
        kind = "function" if m_def else "class"
        entry = {"name": name, "kind": kind, "parent": parent, "start": start_ln, "end": ln, "indent": indent, "scopeOnly": False}
        stack.append(entry)
        symbols.append(entry)

    eof_line = max(1, prev_non_blank[len(lines)])
    while stack:
        top = stack.pop()
        top["end"] = max(top["start"], eof_line)
    return symbols


def _scan_brace_code_lines(lines: List[str], hash_comments: bool) -> List[dict]:
    """Strip string literals and comments while tracking brace depth per line."""
    out: List[dict] = []
    depth = 0
    in_block = False
    in_quote: Optional[str] = None
    for raw in lines:
        depth_before = depth
        chars: list[str] = []
        i = 0
        n = len(raw)
        while i < n:
            ch = raw[i]
            nxt = raw[i + 1] if i + 1 < n else ""
            if in_block:
                if ch == "*" and nxt == "/":
                    in_block = False
                    chars.extend([" ", " "])
                    i += 2
                    continue
                chars.append(" ")
                i += 1
                continue
            if in_quote is not None:
                if ch == "\\":
                    chars.extend([" ", " "])
                    i += 2
                    continue
                if ch == in_quote:
                    in_quote = None
                chars.append(" ")
                i += 1
                continue
            if ch == "/" and nxt == "*":
                in_block = True
                chars.extend([" ", " "])
                i += 2
                continue
            if ch == "/" and nxt == "/":
                break
            if hash_comments and ch == "#" and (i == 0 or raw[i - 1].isspace()):
                break
            if ch in ('"', "'", "`"):
                in_quote = ch
                chars.append(" ")
                i += 1
                continue
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth = max(0, depth - 1)
            chars.append(ch)
            i += 1
        if in_quote in ('"', "'"):
            in_quote = None
        out.append({"code": "".join(chars), "depthBefore": depth_before, "depthAfter": depth})
    return out


def _match_brace_decl(ext: str, trimmed: str, depth_before: int, scope_stack: List[dict]) -> Optional[dict]:
    if not trimmed or trimmed.startswith(("}", "//", "/*")):
        return None
    top_container = next((s for s in reversed(scope_stack) if s["isContainer"]), None)
    parent = top_container["name"] if top_container else None

    if ext in _JS_EXTS:
        m = _JS_FUNC_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "function", "parent": parent, "isContainer": False, "scopeOnly": False, "singleStmt": False}
        m = _JS_ARROW_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "function", "parent": parent, "isContainer": False, "scopeOnly": False, "singleStmt": False}
        m = _JS_CLASS_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "class", "parent": parent, "isContainer": True, "scopeOnly": False, "singleStmt": False}
        m = _JS_TYPE_RE.match(trimmed)
        if m:
            is_ns = m.group(1) == "namespace"
            return {"name": m.group(2), "kind": m.group(1), "parent": parent, "isContainer": is_ns, "scopeOnly": False, "singleStmt": m.group(1) in {"type", "interface"}}
        if top_container and top_container["kind"] == "class" and depth_before == top_container["bodyDepth"]:
            m = _JS_METHOD_RE.match(trimmed)
            if m and m.group(1) not in _CONTROL_FLOW_KEYWORDS:
                return {"name": m.group(1), "kind": "method", "parent": top_container["name"], "isContainer": False, "scopeOnly": False, "singleStmt": False}
        return None

    if ext == ".go":
        m = _GO_FUNC_RE.match(trimmed)
        if m:
            return {"name": m.group(2), "kind": "function", "parent": m.group(1), "isContainer": False, "scopeOnly": False, "singleStmt": False}
        m = _GO_TYPE_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "type", "parent": None, "isContainer": True, "scopeOnly": False, "singleStmt": False}
        return None

    if ext == ".rs":
        m = _RS_FN_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "function", "parent": parent, "isContainer": False, "scopeOnly": False, "singleStmt": False}
        m = _RS_TYPE_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "type", "parent": parent, "isContainer": True, "scopeOnly": False, "singleStmt": False}
        m = _RS_IMPL_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "impl", "parent": None, "isContainer": True, "scopeOnly": True, "singleStmt": False}
        return None

    if ext in {".sh", ".bash"}:
        m = _SH_FUNC_RE.match(trimmed)
        if m:
            return {"name": m.group(1) or m.group(2), "kind": "function", "parent": None, "isContainer": False, "scopeOnly": False, "singleStmt": False}
        return None

    if ext in _CPP_JAVA_EXTS:
        m = _JAVA_TYPE_RE.match(trimmed)
        if m:
            return {"name": m.group(1), "kind": "class", "parent": parent, "isContainer": True, "scopeOnly": False, "singleStmt": False}
        m = _JAVA_FUNC_RE.match(trimmed)
        if m and m.group(1) not in _CONTROL_FLOW_KEYWORDS and not trimmed.endswith(";"):
            return {"name": m.group(1), "kind": "function", "parent": parent, "isContainer": False, "scopeOnly": False, "singleStmt": False}
    return None


def _extract_symbol_spans(rel_path: str, text: str) -> List[dict]:
    norm = LINE_BREAKS_RE.sub("\n", text)
    lines = norm.split("\n")
    ext = Path(rel_path).suffix.lower()
    if ext == ".py":
        return _extract_python_symbol_spans(lines)

    scanned = _scan_brace_code_lines(lines, hash_comments=ext in {".sh", ".bash"})
    symbols: List[dict] = []
    scope_stack: List[dict] = []
    pending: Optional[dict] = None

    for idx, info in enumerate(scanned):
        ln = idx + 1
        code = info["code"]
        trimmed = code.strip()
        d_before = info["depthBefore"]
        d_after = info["depthAfter"]

        while scope_stack and d_after <= scope_stack[-1]["closeDepth"]:
            top = scope_stack.pop()
            top["entry"]["end"] = ln

        if pending is not None:
            p_entry = pending["entry"]
            p_base = pending["baseDepth"]
            if pending["singleStmt"] and ";" in code and "{" not in code:
                p_entry["end"] = ln
                pending = None
                continue
            if "{" in code:
                if d_after <= p_base:
                    p_entry["end"] = ln
                else:
                    scope_stack.append({
                        "name": p_entry["name"],
                        "kind": p_entry["kind"],
                        "isContainer": pending["isContainer"],
                        "closeDepth": p_base,
                        "bodyDepth": p_base + 1,
                        "entry": p_entry,
                    })
                pending = None
                continue
            if ln - p_entry["start"] > 12:
                pending = None

        decl = _match_brace_decl(ext, trimmed, d_before, scope_stack)
        if decl is None:
            continue
        entry = {
            "name": decl["name"],
            "kind": decl["kind"],
            "parent": decl["parent"],
            "start": ln,
            "end": ln,
            "scopeOnly": decl["scopeOnly"],
        }
        if not decl["scopeOnly"]:
            symbols.append(entry)
        if decl["singleStmt"] and ";" in code and "{" not in code:
            entry["end"] = ln
        elif "{" in code:
            if d_after <= d_before:
                entry["end"] = ln
            else:
                scope_stack.append({
                    "name": decl["name"],
                    "kind": decl["kind"],
                    "isContainer": decl["isContainer"],
                    "closeDepth": d_before,
                    "bodyDepth": d_before + 1,
                    "entry": entry,
                })
        else:
            pending = {
                "entry": entry,
                "baseDepth": d_before,
                "isContainer": decl["isContainer"],
                "singleStmt": decl["singleStmt"],
            }

    eof_ln = len(lines)
    while scope_stack:
        top = scope_stack.pop()
        top["entry"]["end"] = max(top["entry"]["start"], eof_ln)
    return symbols


def resolve_symbol_hash(rel_path: str, text: str, symbol_query: str, length: int = 12) -> Tuple[str, Tuple[int, int]]:
    """Resolve a single symbol span and return (sha256_prefix, (start_line, end_line))."""
    target = symbol_query.strip()
    if not target:
        raise ValueError(f"Empty code_ref symbol for {rel_path}")
    spans = _extract_symbol_spans(rel_path, text)
    if "." in target:
        parent_name, member_name = target.rsplit(".", 1)
        matches = [s for s in spans if s["name"] == member_name and s["parent"] == parent_name]
    else:
        matches = [s for s in spans if s["name"] == target]
    if not matches:
        raise LookupError(f"code_ref symbol not found: {rel_path}#{target}")
    if len(matches) > 1:
        raise ValueError(f"ambiguous code_ref symbol {rel_path}#{target} ({len(matches)} matches; qualify as Parent.symbol)")
    sym = matches[0]
    norm_lines = LINE_BREAKS_RE.sub("\n", text).split("\n")
    slice_text = "\n".join(norm_lines[sym["start"] - 1 : sym["end"]])
    return sha256_text_prefix(slice_text, length), (sym["start"], sym["end"])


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
            try:
                sym_hash, _span = resolve_symbol_hash(item["path"], read_record_text(target), sym, 12)
                entry["verified_hash"] = sym_hash
            except LookupError:
                # Preserve legacy whole-file code_refs that carried extra author metadata keys like "symbol".
                entry["verified_hash"] = sha256_prefix(target)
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
    if new_text == text:
        return {"refreshed": False, "path": rel_md, "reason": "hashes already current", "code_refs": updated}
    # Write through a sibling temp file so an interrupted run cannot leave a half-written record.
    tmp_path = md_path.with_name(md_path.name + ".refresh-tmp")
    tmp_path.write_bytes(new_text.encode("utf-8"))
    os.replace(tmp_path, md_path)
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


def check_drift(root: Path, explain: bool = False) -> dict:
    checked = 0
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

            span = None
            if sym_name is not None:
                try:
                    code_text = read_record_text(code_path)
                    actual, span = resolve_symbol_hash(rel_code, code_text, sym_name, req_len)
                except LookupError as exc:
                    reason = str(exc)
                    stale.append({
                        "record": rel_md,
                        "path": rel_code,
                        "symbol": sym_name,
                        "verified_hash": expected if isinstance(expected, str) and expected else None,
                        "actual_hash": None,
                        "reason": reason,
                    })
                    rec_changes.append({
                        "path": rel_code,
                        "symbol": sym_name,
                        "status": "missing_symbol",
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
                            "status": "missing_symbol",
                            "verified_hash": expected if isinstance(expected, str) else None,
                            "actual_hash": None,
                            "detail": reason,
                        })
                    continue
                except (ValueError, UnicodeDecodeError) as exc:
                    reason = str(exc)
                    invalid_paths.append({"record": rel_md, "path": rel_code, **({"symbol": sym_name} if sym_name else {}), "reason": reason})
                    if explain:
                        explanations.append({
                            "record": rel_md,
                            "path": rel_code,
                            "symbol": sym_name,
                            "status": "ambiguous_symbol",
                            "verified_hash": expected if isinstance(expected, str) else None,
                            "actual_hash": None,
                            "detail": reason,
                        })
                    continue
            else:
                actual = sha256_prefix(code_path, req_len)

            target_label = f"{rel_code}#{sym_name} (lines {span[0]}-{span[1]})" if sym_name and span else rel_code
            actual_short = actual[:12]
            if not expected_valid:
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    **({"symbol": sym_name} if sym_name else {}),
                    "verified_hash": expected if isinstance(expected, str) and expected else None,
                    "actual_hash": actual_short,
                })
                new_entry = dict(item)
                new_entry["verified_hash"] = actual_short
                rec_proposed.append(new_entry)
                rec_changes.append({
                    "path": rel_code,
                    **({"symbol": sym_name} if sym_name else {}),
                    "status": "short_hash",
                    "currentHash": expected if isinstance(expected, str) else None,
                    "proposedHash": actual_short,
                    "canAutoPropose": True,
                    **({"startLine": span[0], "endLine": span[1]} if span else {}),
                    "reason": f"Short or missing verified_hash for {target_label}; require >= 8 hex chars.",
                })
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        **({"symbol": sym_name} if sym_name else {}),
                        **({"startLine": span[0], "endLine": span[1]} if span else {}),
                        "status": "short_hash",
                        "verified_hash": expected if isinstance(expected, str) and expected else None,
                        "actual_hash": actual_short,
                        "detail": f"Short/missing hash on {target_label}: actual={actual_short}.",
                    })
                continue

            if not actual.lower().startswith(expected.lower()):
                stale.append({
                    "record": rel_md,
                    "path": rel_code,
                    **({"symbol": sym_name} if sym_name else {}),
                    "verified_hash": expected,
                    "actual_hash": actual_short,
                })
                new_entry = dict(item)
                new_entry["verified_hash"] = actual_short
                rec_proposed.append(new_entry)
                rec_changes.append({
                    "path": rel_code,
                    **({"symbol": sym_name} if sym_name else {}),
                    "status": "stale_hash",
                    "currentHash": expected,
                    "proposedHash": actual_short,
                    "canAutoPropose": True,
                    **({"startLine": span[0], "endLine": span[1]} if span else {}),
                    "reason": f"Hash mismatch on {target_label}: record pins {expected}, live content hashes to {actual_short}. Review prose before refreshing.",
                })
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        **({"symbol": sym_name} if sym_name else {}),
                        **({"startLine": span[0], "endLine": span[1]} if span else {}),
                        "status": "stale_hash",
                        "verified_hash": expected,
                        "actual_hash": actual_short,
                        "detail": f"Hash mismatch on {target_label}: pinned {expected} != actual {actual_short}. Inspect diff and update record prose before refreshing.",
                    })
            else:
                new_entry = dict(item)
                rec_proposed.append(new_entry)
                if explain:
                    explanations.append({
                        "record": rel_md,
                        "path": rel_code,
                        **({"symbol": sym_name} if sym_name else {}),
                        **({"startLine": span[0], "endLine": span[1]} if span else {}),
                        "status": "verified",
                        "verified_hash": expected,
                        "actual_hash": actual_short,
                        "detail": f"Verified {target_label} ({actual_short}).",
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
    if explain:
        report["explanations"] = explanations
    report["_proposalRecords"] = proposal_records
    return report


def write_proposal_file(root: Path, proposal_path_str: str, proposal_records: List[dict]) -> str:
    if not proposal_path_str or not proposal_path_str.strip():
        raise ValueError("Proposal output path must be non-empty")
    real_root = root.resolve()
    out_path = Path(proposal_path_str)
    if not out_path.is_absolute():
        out_path = real_root / out_path
    if out_path.is_symlink():
        raise ValueError(f"Refusing to write proposal through symlink: {proposal_path_str}")
    try:
        rel_out = out_path.resolve().relative_to(real_root).as_posix()
    except ValueError:
        rel_out = None
    if rel_out is not None and (
        rel_out == "PROJECT.md"
        or rel_out.startswith("docs/project/")
        or rel_out == ".git"
        or rel_out.startswith(".git/")
    ):
        raise ValueError(f"Proposal must not overwrite canonical records or .git: {proposal_path_str}")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema": "record-drift-proposal/v1",
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "applied": False,
        "requiresHumanReview": True,
        "staleRecords": proposal_records,
    }
    tmp = out_path.with_name(out_path.name + ".proposal-tmp")
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, out_path)
    return rel_out if rel_out is not None else out_path.name


def main() -> None:
    parser = argparse.ArgumentParser(description="Check or refresh code_refs hashes in project records.")
    parser.add_argument("--root", default=".", help="Project root directory")
    parser.add_argument("--strict", action="store_true", help="Exit nonzero if any stale, missing, or invalid code_refs exist")
    parser.add_argument("--explain", action="store_true", help="Include detailed per-reference hash verification explanations")
    parser.add_argument("--propose", default=None, help="Write a non-destructive refresh proposal JSON to this file only")
    parser.add_argument("--refresh", default=None, help="Relative path to record markdown file to refresh")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if args.refresh and args.propose:
        print(json.dumps({"error": "--refresh and --propose cannot be used together"}, indent=2), file=sys.stderr)
        sys.exit(1)
    if args.refresh:
        try:
            print(json.dumps(refresh_file(root, args.refresh), indent=2))
        except (ValueError, LookupError, OSError) as exc:
            print(json.dumps({"refreshed": False, "error": str(exc)}, indent=2), file=sys.stderr)
            sys.exit(1)
        return

    try:
        report = check_drift(root, explain=args.explain)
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
    if args.strict and not report["valid"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

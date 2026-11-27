#!/usr/bin/env python3
"""Synchronize knowledge-project.json codeFiles with files present in sourceRoots.

Scans configured sourceRoots for supported code files (.ts, .tsx, .js, .jsx,
.mjs, .cjs, .py, .go, .rs, .java, .c, .h, .cpp, .sh, .bash), updates
codeFiles in knowledge-project.json in sorted order (skipping symlinks,
binary files, files > 1 MiB, or single lines > 16 KiB), and preserves all other fields.
"""
import argparse
import json
import sys
from pathlib import Path
from typing import Optional

MAX_CODE_FILE_BYTES = 1024 * 1024
MAX_CODE_LINE_BYTES = 16 * 1024

SUPPORTED_EXTENSIONS = {
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".sh", ".bash",
}

IGNORE_DIRS = {
    "__pycache__", ".venv", "venv", "node_modules", ".git",
    ".pytest_cache", ".tox", "dist", "build", ".mypy_cache",
    ".next", ".nuxt", "coverage", ".coverage",
}


def _check_code_file_limits(path: Path) -> Optional[str]:
    size = path.stat().st_size
    if size > MAX_CODE_FILE_BYTES:
        return ">1 MiB"
    raw = path.read_bytes()
    if b"\x00" in raw:
        return "binary"
    if len(raw) > MAX_CODE_LINE_BYTES:
        for line in raw.splitlines():
            if len(line) > MAX_CODE_LINE_BYTES:
                return ">16 KiB line"
    return None


def sync_catalog(project_root: Path, max_files: int = None):
    catalog_path = project_root / "knowledge-project.json"
    if not catalog_path.is_file():
        print(f"Error: {catalog_path} not found.", file=sys.stderr)
        sys.exit(1)

    try:
        data = json.loads(catalog_path.read_text(encoding="utf-8"))
    except Exception as e:
        print(f"Error reading catalog: {e}", file=sys.stderr)
        sys.exit(1)

    source_roots = data.get("sourceRoots", [])
    found_files = []
    skipped_symlinks = []
    skipped_oversized = []

    for root_name in source_roots:
        root_dir = project_root / root_name
        if not (root_dir.is_dir() or root_dir.is_symlink()):
            continue
        if root_dir.is_symlink():
            skipped_symlinks.append(Path(root_name).as_posix())
            continue
        for p in root_dir.rglob("*"):
            rel_path = p.relative_to(project_root)
            rel_parts = rel_path.parts
            if any(part in IGNORE_DIRS or (part.startswith(".") and part != ".") for part in rel_parts):
                continue

            has_symlink = False
            curr = project_root
            for part in rel_parts:
                curr = curr / part
                if curr.is_symlink():
                    has_symlink = True
                    break
            rel = rel_path.as_posix()
            if has_symlink:
                if not p.is_dir() or p.is_symlink():
                    skipped_symlinks.append(rel)
                continue
            if p.is_file() and p.suffix.lower() in SUPPORTED_EXTENSIONS:
                skip_reason = _check_code_file_limits(p)
                if skip_reason:
                    skipped_oversized.append((skip_reason, rel))
                    continue
                found_files.append(rel)

    found_files.sort()
    previous_count = len(data.get("codeFiles", []))

    if max_files is not None and len(found_files) > max_files:
        print(
            f"Notice: {len(found_files)} files found, exceeding specified bound of {max_files}.\n"
            f"Catalog will include first {max_files} files.",
            file=sys.stderr,
        )
        data["codeFiles"] = found_files[:max_files]
    else:
        data["codeFiles"] = found_files

    catalog_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    print(f"Synced {catalog_path.name}: {len(data['codeFiles'])} code file(s) cataloged (previously {previous_count}).")
    for f in data["codeFiles"]:
        print(f"  + {f}")
    for s in sorted(skipped_symlinks):
        print(f"  - skipped (symlink): {s}")
    for reason, s in sorted(skipped_oversized, key=lambda x: x[1]):
        print(f"  - skipped ({reason}): {s}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Synchronize knowledge-project.json codeFiles with files present in sourceRoots.")
    parser.add_argument("--root", default=None, help="Project root directory")
    parser.add_argument("--max-files", type=int, default=None, help="Maximum number of files to catalog (default: unlimited)")
    args = parser.parse_args()

    root = Path(args.root).resolve() if args.root else Path(__file__).resolve().parent.parent
    sync_catalog(root, max_files=args.max_files)

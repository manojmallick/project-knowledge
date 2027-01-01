#!/usr/bin/env python3
"""Synchronize knowledge-project.json codeFiles with files present in sourceRoots.

Scans configured sourceRoots for supported code files (.ts, .tsx, .js, .jsx,
.mjs, .cjs, .py, .go, .rs, .java, .c, .h, .cpp, .sh, .bash), updates
codeFiles in knowledge-project.json in sorted order (skipping symlinks,
binary files, files > 1 MiB, or single lines > 16 KiB), and preserves all other fields.
"""
import argparse
import json
import os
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


class CatalogError(ValueError):
    """A catalog or sourceRoots problem that must stop the sync without writing anything."""


def _validated_source_roots(project_root: Path, data: dict) -> list:
    roots = data.get("sourceRoots")
    if not isinstance(roots, list) or not roots or not all(isinstance(r, str) and r for r in roots):
        raise CatalogError('"sourceRoots" must be a non-empty array of directory names, e.g. ["src"]')
    for root_name in roots:
        parts = Path(root_name).parts
        if Path(root_name).is_absolute() or "\\" in root_name or ".." in parts:
            raise CatalogError(f"sourceRoot must be a relative path inside the project: {root_name}")
        bad = [p for p in parts if p in IGNORE_DIRS or (p.startswith(".") and p != ".")]
        if bad:
            raise CatalogError(f"sourceRoot is inside an ignored or hidden directory ({bad[0]}): {root_name}")
        root_dir = project_root / root_name
        if root_dir.is_symlink():
            continue  # reported as skipped below, as before
        if not root_dir.is_dir():
            raise CatalogError(f"sourceRoot does not exist or is not a directory: {root_name}")
    return roots


def sync_catalog(project_root: Path, max_files: int = None, allow_empty: bool = False, check: bool = False) -> bool:
    """Rewrite codeFiles from sourceRoots. Returns True when the catalog was (or, with check, would be) changed.

    Never writes on a configuration error, and never empties a non-empty list unless allow_empty is set.
    """
    catalog_path = project_root / "knowledge-project.json"
    if not catalog_path.is_file():
        raise CatalogError(f"{catalog_path} not found")
    try:
        data = json.loads(catalog_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise CatalogError(f"cannot read catalog: {e}") from e
    if not isinstance(data, dict):
        raise CatalogError("knowledge-project.json must be a JSON object")
    if max_files is not None and max_files < 1:
        raise CatalogError("--max-files must be at least 1")
    previous = data.get("codeFiles", [])
    if not isinstance(previous, list):
        raise CatalogError('"codeFiles" must be an array')

    source_roots = _validated_source_roots(project_root, data)
    found_files = []
    skipped_symlinks = []
    skipped_oversized = []

    for root_name in source_roots:
        root_dir = project_root / root_name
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

    found_files = sorted(set(found_files))
    previous_count = len(previous)

    if max_files is not None and len(found_files) > max_files:
        print(
            f"Notice: {len(found_files)} files found, exceeding specified bound of {max_files}.\n"
            f"Catalog will include first {max_files} files.",
            file=sys.stderr,
        )
        found_files = found_files[:max_files]

    if not found_files and previous_count > 0 and not allow_empty:
        raise CatalogError(
            f"no supported code files found under sourceRoots {source_roots}; refusing to empty a catalog of "
            f"{previous_count} file(s). Fix sourceRoots, or pass --allow-empty if this is intended."
        )

    changed = found_files != previous
    if check:
        added = sorted(set(found_files) - set(x for x in previous if isinstance(x, str)))
        removed = sorted(set(x for x in previous if isinstance(x, str)) - set(found_files))
        if changed:
            print(f"{catalog_path.name} is out of date: {len(added)} to add, {len(removed)} to remove.")
            for f in added:
                print(f"  + {f}")
            for f in removed:
                print(f"  - {f}")
        else:
            print(f"{catalog_path.name} is up to date ({len(found_files)} code file(s)).")
        return changed

    if changed:
        data["codeFiles"] = found_files
        # Write through a sibling temp file so an interrupted run cannot truncate the catalog.
        tmp_path = catalog_path.with_name(catalog_path.name + ".sync-tmp")
        tmp_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_path, catalog_path)
    print(f"Synced {catalog_path.name}: {len(found_files)} code file(s) cataloged (previously {previous_count}).")
    for f in found_files:
        print(f"  + {f}")
    for s in sorted(skipped_symlinks):
        print(f"  - skipped (symlink): {s}")
    for reason, s in sorted(skipped_oversized, key=lambda x: x[1]):
        print(f"  - skipped ({reason}): {s}")
    return changed


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Synchronize knowledge-project.json codeFiles with files present in sourceRoots.")
    parser.add_argument("--root", default=".", help="Project root directory (default: current directory)")
    parser.add_argument("--max-files", type=int, default=None, help="Maximum number of files to catalog (default: unlimited)")
    parser.add_argument("--allow-empty", action="store_true", help="Allow the sync to empty a non-empty codeFiles list")
    parser.add_argument("--check", action="store_true", help="Do not write; exit 1 if the catalog is out of date")
    args = parser.parse_args()

    try:
        was_changed = sync_catalog(Path(args.root).resolve(), max_files=args.max_files, allow_empty=args.allow_empty, check=args.check)
    except CatalogError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(2)
    if args.check and was_changed:
        sys.exit(1)

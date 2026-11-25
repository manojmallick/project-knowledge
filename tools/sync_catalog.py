#!/usr/bin/env python3
"""Synchronize knowledge-project.json codeFiles with files present in sourceRoots.

Scans configured sourceRoots for supported code files (.ts, .tsx, .js, .jsx, .py),
updates codeFiles in knowledge-project.json in sorted order, and preserves all other fields.
"""
import argparse
import json
import sys
from pathlib import Path

SUPPORTED_EXTENSIONS = {".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".rs", ".java", ".c", ".cpp", ".sh"}

IGNORE_DIRS = {
    "__pycache__", ".venv", "venv", "node_modules", ".git",
    ".pytest_cache", ".tox", "dist", "build", ".mypy_cache",
    ".next", ".nuxt", "coverage", ".coverage"
}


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
    for root_name in source_roots:
        root_dir = project_root / root_name
        if root_dir.is_dir():
            for p in root_dir.rglob("*"):
                rel_parts = p.relative_to(project_root).parts
                # Skip cache and ignored directories inside project_root only
                if any(part in IGNORE_DIRS or (part.startswith(".") and part != ".") for part in rel_parts):
                    continue
                if p.is_file() and p.suffix in SUPPORTED_EXTENSIONS:
                    rel = p.relative_to(project_root).as_posix()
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Synchronize knowledge-project.json codeFiles with files present in sourceRoots.")
    parser.add_argument("--root", default=None, help="Project root directory")
    parser.add_argument("--max-files", type=int, default=None, help="Maximum number of files to catalog (default: unlimited)")
    args = parser.parse_args()

    root = Path(args.root).resolve() if args.root else Path(__file__).resolve().parent.parent
    sync_catalog(root, max_files=args.max_files)

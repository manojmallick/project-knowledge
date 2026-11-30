import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

from check_record_drift import check_drift, refresh_file  # noqa: E402
from sync_catalog import SUPPORTED_EXTENSIONS, sync_catalog  # noqa: E402
from egm_review import build_review_packet, extract_verdict, resolve_findings_into_spec, run_prefetch  # noqa: E402


class TestPythonToolsStage2(unittest.TestCase):
    def test_drift_crlf_block_yaml_short_hash_and_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "docs/project/decisions").mkdir(parents=True)
            (root / "src/a.py").write_text("print(1)\n", encoding="utf-8")

            (root / "docs/project/decisions/D-0001.md").write_bytes(
                b'---\r\nid: "D-0001"\r\ncode_refs: [{"path": "src/a.py", "verified_hash": "bad000000000"}]\r\n---\r\n# D1\r\n'
            )
            (root / "docs/project/decisions/D-0002.md").write_text(
                "---\nid: D-0002\ncode_refs:\n  - path: src/a.py\n    verified_hash: abc\n---\n# D2\n",
                encoding="utf-8",
            )
            (root / "docs/project/decisions/D-0003.md").write_text(
                '---\nid: "D-0003"\ncode_refs: [{"path": "../outside.py", "verified_hash": "1234567890ab"}]\n---\n# D3\n',
                encoding="utf-8",
            )

            report = check_drift(root)
            self.assertFalse(report["valid"])
            self.assertEqual(len(report["stale"]), 2)
            self.assertEqual(len(report["invalidPaths"]), 1)

    def test_sync_catalog_under_dot_work_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            work_parent = Path(tmp) / ".work" / "myproj"
            (work_parent / "src").mkdir(parents=True)
            (work_parent / "src/main.py").write_text("def hello():\n    return 1\n", encoding="utf-8")
            (work_parent / "knowledge-project.json").write_text(
                json.dumps({"schema": "knowledge-project/v1", "projectId": "p", "sourceRoots": ["src"], "codeFiles": []}),
                encoding="utf-8",
            )
            sync_catalog(work_parent)
            updated = json.loads((work_parent / "knowledge-project.json").read_text(encoding="utf-8"))
            self.assertEqual(updated["codeFiles"], ["src/main.py"])

    def test_egm_review_echoed_template_is_not_approved_and_never_auto_accepts(self):
        template_echo = "## Goldfish Audit Findings\n- **Verdict:** [APPROVED | REVISE_REQUIRED | REJECTED]\n"
        self.assertNotEqual(extract_verdict(template_echo), "APPROVED")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            spec = root / "D-0001.md"
            findings = root / "findings.md"
            spec.write_text('---\nid: "D-0001"\nstatus: "proposed"\n---\n# Draft\n', encoding="utf-8")
            findings.write_text("## Goldfish Audit Findings\n- **Verdict:** APPROVED\n", encoding="utf-8")
            resolve_findings_into_spec(spec, findings, 1, root)
            spec_text = spec.read_text(encoding="utf-8")
            self.assertIn('status: "proposed"', spec_text)
            self.assertIn("- **Source Audit:** `findings.md`", spec_text)

    def test_v011_drift_fail_closed_formats_roadmap_refresh_and_node_parity(self):
        cli_js = ROOT / "packages/mcp-server/dist/cli.js"
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src_hash_file = base / "ref.py"
            src_hash_file.write_text("x=1\n", encoding="utf-8")
            import hashlib
            good_hash = hashlib.sha256(b"x=1\n").hexdigest()[:12]
            bad_hash = "0000000000000000"

            scenarios = [
                ("docs/project/ROADMAP.md", f"code_refs:\n  - path: src/a.py\n    verified_hash: {bad_hash}", False),
                ("docs/project/nested/note.md", f"code_refs:\n- path: src/a.py\n  verified_hash: {bad_hash}", False),
                ("docs/project/decisions/D-0001.md", f"code_refs: # pinned\n  - path: src/a.py\n    verified_hash: {bad_hash}", False),
                ("docs/project/decisions/D-0002.md", f'code_refs: [\n  {{"path": "src/a.py", "verified_hash": "{bad_hash}"}}\n]', False),
                ("docs/project/decisions/D-0003.md", "code_refs: null", False),
                ("docs/project/decisions/D-0004.md", "code_refs:", False),
                ("docs/project/decisions/D-0005.md", 'code_refs: [{"path": "src/a.py"}]', False),
                ("docs/project/decisions/D-0006.md", "code_refs: []", True),
                ("docs/project/decisions/D-0007.md", f"code_refs:\n- path: src/a.py\n  verified_hash: {good_hash}", True),
                ("docs/project/decisions/D-0008.md", f"code_refs: # pinned\n  - path: src/a.py\n    verified_hash: {good_hash}", True),
                ("docs/project/decisions/D-0009.md", f'code_refs: [\n  {{"path": "src/a.py", "verified_hash": "{good_hash}"}}\n]', True),
            ]
            for idx, (rel_md, fm_body, expect_valid) in enumerate(scenarios):
                case_root = base / f"case_{idx}"
                (case_root / "src").mkdir(parents=True)
                (case_root / "docs/project/decisions").mkdir(parents=True)
                (case_root / "docs/project/nested").mkdir(parents=True)
                (case_root / "src/a.py").write_text("x=1\n", encoding="utf-8")
                (case_root / "PROJECT.md").write_text('---\nschema: "project-records/v1"\n---\n# P\n', encoding="utf-8")
                (case_root / rel_md).write_text(f'---\nschema: "project-records/v1"\n{fm_body}\n---\n# R\n', encoding="utf-8")

                py_report = check_drift(case_root)
                self.assertEqual(py_report["valid"], expect_valid, f"Python failed for {rel_md} ({fm_body}): {py_report}")
                if cli_js.is_file():
                    node_proc = subprocess.run(
                        ["node", str(cli_js), "drift", "--root", str(case_root)],
                        capture_output=True, text=True, check=False,
                    )
                    node_report = json.loads(node_proc.stdout)
                    self.assertEqual(node_report["valid"], py_report["valid"], f"Parity mismatch on {rel_md} ({fm_body})")

            # --refresh handles unindented, commented, multiline; refuses malformed without mutating file
            ref_root = base / "refresh_cases"
            (ref_root / "src").mkdir(parents=True)
            (ref_root / "docs/project/decisions").mkdir(parents=True)
            (ref_root / "src/a.py").write_text("x=1\n", encoding="utf-8")
            (ref_root / "PROJECT.md").write_text('---\nschema: "project-records/v1"\n---\n# P\n', encoding="utf-8")
            for name, fm in [
                ("unindented.md", f"code_refs:\n- path: src/a.py\n  verified_hash: {bad_hash}"),
                ("comment.md", f"code_refs: # pinned\n  - path: src/a.py\n    verified_hash: {bad_hash}"),
                ("multiline.md", f'code_refs: [\n  {{"path": "src/a.py", "verified_hash": "{bad_hash}"}}\n]'),
            ]:
                p = ref_root / "docs/project/decisions" / name
                p.write_text(f'---\nschema: "project-records/v1"\n{fm}\n---\n# R\n', encoding="utf-8")
                res = refresh_file(ref_root, f"docs/project/decisions/{name}")
                self.assertTrue(res["refreshed"])
            self.assertTrue(check_drift(ref_root)["valid"])

            bad_p = ref_root / "docs/project/decisions/broken.md"
            orig_bad = "---\ncode_refs: null\n---\n# B\n"
            bad_p.write_text(orig_bad, encoding="utf-8")
            with self.assertRaises(ValueError):
                refresh_file(ref_root, "docs/project/decisions/broken.md")
            self.assertEqual(bad_p.read_text(encoding="utf-8"), orig_bad)

            raw_scenarios = [
                ("BOM wrong hash", f'\ufeff---\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/a.py", "verified_hash": "{bad_hash}"}}]\n---\n# R\n', False),
                ("BOM valid hash", f'\ufeff---\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/a.py", "verified_hash": "{good_hash}"}}]\n---\n# R\n', True),
                ("leading blank wrong", f'\n\n---\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/a.py", "verified_hash": "{bad_hash}"}}]\n---\n# R\n', False),
                ("leading blank valid", f'\n\n---\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/a.py", "verified_hash": "{good_hash}"}}]\n---\n# R\n', True),
                ("quoted double wrong", f'---\n"code_refs": [{{"path": "src/a.py", "verified_hash": "{bad_hash}"}}]\n---\n# R\n', False),
                ("quoted single valid", f"---\n'code_refs':\n  - 'path': src/a.py\n    \"verified_hash\": {good_hash}\n---\n# R\n", True),
                ("malformed unclosed ---", f'---\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/a.py", "verified_hash": "{bad_hash}"}}]\n# unclosed\n', False),
                ("malformed 4-dash ----", f'----\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/a.py", "verified_hash": "{bad_hash}"}}]\n----\n# R\n', False),
            ]
            for idx, (label, raw_md, expect_valid) in enumerate(raw_scenarios):
                case_root = base / f"raw_{idx}"
                (case_root / "src").mkdir(parents=True)
                (case_root / "docs/project/decisions").mkdir(parents=True)
                (case_root / "src/a.py").write_text("x=1\n", encoding="utf-8")
                (case_root / "PROJECT.md").write_text('---\nschema: "project-records/v1"\n---\n# P\n', encoding="utf-8")
                (case_root / "docs/project/decisions/D-0010.md").write_text(raw_md, encoding="utf-8")

                py_report = check_drift(case_root)
                self.assertEqual(py_report["valid"], expect_valid, f"Python failed for {label}: {py_report}")
                if cli_js.is_file():
                    node_proc = subprocess.run(
                        ["node", str(cli_js), "drift", "--root", str(case_root)],
                        capture_output=True, text=True, check=False,
                    )
                    node_report = json.loads(node_proc.stdout)
                    self.assertEqual(node_report["valid"], py_report["valid"], f"Parity mismatch for {label}")

            # --refresh also supports BOM + quoted key cleanly
            q_root = base / "quoted_bom_root"
            (q_root / "src").mkdir(parents=True)
            (q_root / "docs/project/decisions").mkdir(parents=True)
            (q_root / "src/a.py").write_text("x=1\n", encoding="utf-8")
            (q_root / "PROJECT.md").write_text('---\nschema: "project-records/v1"\n---\n# P\n', encoding="utf-8")
            quoted_ref = q_root / "docs/project/decisions/quoted_bom.md"
            quoted_ref.write_text(f'\ufeff---\n"code_refs": [{{"path": "src/a.py", "verified_hash": "{bad_hash}"}}]\n---\n# Q\n', encoding="utf-8")
            q_res = refresh_file(q_root, "docs/project/decisions/quoted_bom.md")
            self.assertTrue(q_res["refreshed"])
            self.assertTrue(check_drift(q_root)["valid"])

    def test_v011_egm_review_relative_and_outside_paths_and_catalog_inventory(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "proj"
            outside = Path(tmp) / "outside_findings.md"
            (root / "docs/project").mkdir(parents=True)
            spec = root / "spec.md"
            inside_findings = root / "docs/project/audit.md"
            spec.write_text("# Spec\n", encoding="utf-8")
            inside_findings.write_text("- **Verdict:** REVISE_REQUIRED\n", encoding="utf-8")
            outside.write_text("- **Verdict:** REJECTED\n", encoding="utf-8")

            resolve_findings_into_spec(spec, inside_findings, 1, root)
            self.assertIn("- **Source Audit:** `docs/project/audit.md`", spec.read_text(encoding="utf-8"))
            resolve_findings_into_spec(spec, outside, 2, root)
            text = spec.read_text(encoding="utf-8")
            self.assertIn("- **Source Audit:** `outside_findings.md`", text)
            self.assertNotIn(str(tmp), text)

        payload = run_prefetch(ROOT / "examples/quickstart", "calculateBudget function")
        self.assertIn("src/service.ts", payload["inventory"]["codeFiles"])

    def test_v011_sync_catalog_extensions_and_skip_symlinks_and_oversized(self):
        for ext in [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".sh", ".bash"]:
            self.assertIn(ext, SUPPORTED_EXTENSIONS)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            for ext in ["ts", "py", "mjs", "cjs", "h", "bash"]:
                (root / f"src/f.{ext}").write_text("x\n", encoding="utf-8")
            (root / "outside.ts").write_text("secret\n", encoding="utf-8")
            os.symlink(root / "outside.ts", root / "src/linked.ts")
            (root / "src/huge.ts").write_text("a" * (260 * 1024), encoding="utf-8")
            (root / "src/over_mib.ts").write_text(("export const x = 1;\n" * 60000), encoding="utf-8")
            (root / "src/large_multiline.py").write_text(("def fn_x():\n    return 'padding line to cross 256 KiB cleanly'\n" * 5200), encoding="utf-8")
            (root / "knowledge-project.json").write_text(json.dumps({"sourceRoots": ["src"]}), encoding="utf-8")

            buf = io.StringIO()
            with redirect_stdout(buf):
                sync_catalog(root)
            out = buf.getvalue()
            updated = json.loads((root / "knowledge-project.json").read_text(encoding="utf-8"))
            self.assertEqual(
                updated["codeFiles"],
                ["src/f.bash", "src/f.cjs", "src/f.h", "src/f.mjs", "src/f.py", "src/f.ts", "src/large_multiline.py"],
            )
            self.assertIn("src/linked.ts", out)
            self.assertIn("src/huge.ts", out)
            self.assertIn("src/over_mib.ts", out)

    def test_v011_drift_code_refs_1mib_multiline_vs_256kib_record_and_16kib_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "docs/project/decisions").mkdir(parents=True)
            (root / "PROJECT.md").write_text('---\nschema: "project-records/v1"\n---\n# P\n', encoding="utf-8")

            large_py = root / "src/large_multiline.py"
            large_py.write_text(("def step():\n    return 'multi-line code over 256 KiB'\n" * 5500), encoding="utf-8")
            import hashlib
            h_large = hashlib.sha256(large_py.read_bytes()).hexdigest()[:12]

            (root / "docs/project/decisions/D-0001.md").write_text(
                f'---\nschema: "project-records/v1"\ncode_refs: [{{"path": "src/large_multiline.py", "verified_hash": "{h_large}"}}]\n---\n# D1\n',
                encoding="utf-8",
            )
            report_ok = check_drift(root)
            self.assertTrue(report_ok["valid"], f"Expected >256 KiB multi-line code_ref to be valid, got {report_ok}")

            # Record markdown > 256 KiB must still be rejected
            (root / "docs/project/decisions/D-oversized.md").write_text("# " + ("r\n" * (140 * 1024)), encoding="utf-8")
            report_big_md = check_drift(root)
            self.assertFalse(report_big_md["valid"])
            self.assertTrue(any(p["record"].endswith("D-oversized.md") for p in report_big_md["invalidPaths"]))


def _materialise_conformance_case(doc, case, root):
    """Write one tools/drift-conformance.json case into an empty directory."""
    import base64

    files = {
        doc["codeFile"]["path"]: doc["codeFile"]["content"].encode("utf-8"),
        "PROJECT.md": doc["defaultProject"].encode("utf-8"),
        "knowledge-project.json": json.dumps(case.get("catalog", doc["defaultCatalog"])).encode("utf-8"),
    }
    for rel, content in case.get("files", {}).items():
        files[rel] = content.encode("utf-8")
    for rel, content in case.get("filesBase64", {}).items():
        files[rel] = base64.b64decode(content)
    for rel, raw in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)


class TestHardening(unittest.TestCase):
    """Regression tests for the independent review of 50bea9e (fail-open drift, sync wipes, verdict misread)."""

    def test_drift_conformance_fixtures_python(self):
        doc = json.loads((ROOT / "tools/drift-conformance.json").read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(doc["cases"]), 70)
        for case in doc["cases"]:
            with self.subTest(case=case["name"]), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                _materialise_conformance_case(doc, case, root)
                self.assertEqual(check_drift(root)["valid"], case.get("expectValidPython", case["expectValid"]), case["name"])

    def test_drift_missing_root_is_an_error_not_a_clean_project(self):
        script = str(ROOT / "tools/check_record_drift.py")
        with tempfile.TemporaryDirectory() as tmp:
            res = subprocess.run([sys.executable, script, "--root", str(Path(tmp) / "nope"), "--strict"], capture_output=True, text=True)
            self.assertEqual(res.returncode, 2)
            self.assertIn('"valid": false', res.stderr)
            # even without --strict a wrong root must not exit 0
            res = subprocess.run([sys.executable, script, "--root", str(Path(tmp) / "nope")], capture_output=True, text=True)
            self.assertEqual(res.returncode, 2)

    def test_refresh_keeps_extra_fields_and_crlf_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "docs").mkdir()
            (root / "src/a.py").write_text("print(1)\n", encoding="utf-8")
            rec = root / "docs/R.md"
            rec.write_bytes(
                b'---\r\ntitle: "x"\r\ncode_refs:\r\n  - path: src/a.py\r\n    verified_hash: deadbeef0000\r\n'
                b'    symbol: main\r\n    note: "keep me"\r\nstatus: "proposed"\r\n---\r\n# D\r\nbody\r\n'
            )
            res = refresh_file(root, "docs/R.md")
            self.assertTrue(res["refreshed"])
            raw = rec.read_bytes()
            self.assertNotIn(b"\n", raw.replace(b"\r\n", b""), "CRLF record must stay CRLF throughout")
            self.assertIn(b'"symbol": "main"', raw)
            self.assertIn(b'"note": "keep me"', raw)
            self.assertIn(b'status: "proposed"', raw)
            before = rec.read_bytes()
            again = refresh_file(root, "docs/R.md")
            self.assertFalse(again["refreshed"])
            self.assertEqual(rec.read_bytes(), before)
            self.assertFalse((root / "docs/R.md.refresh-tmp").exists())

    def test_sync_catalog_never_empties_or_writes_on_bad_config(self):
        from sync_catalog import CatalogError

        def make(catalog):
            tmp = tempfile.TemporaryDirectory()
            root = Path(tmp.name)
            (root / "src/.hidden").mkdir(parents=True)
            (root / "src/main.py").write_text("x = 1\n", encoding="utf-8")
            (root / "src/.hidden/h.py").write_text("x = 1\n", encoding="utf-8")
            (root / "knowledge-project.json").write_text(json.dumps(catalog), encoding="utf-8")
            return tmp, root

        bad_configs = [
            {"sourceRoots": ["scr"], "codeFiles": ["src/main.py"]},        # misspelled root
            {"codeFiles": ["src/main.py"]},                                # no sourceRoots
            {"sourceRoots": "src", "codeFiles": ["src/main.py"]},          # string, not list
            {"sourceRoots": [], "codeFiles": ["src/main.py"]},             # empty list
            {"sourceRoots": ["src/.hidden"], "codeFiles": ["src/main.py"]},  # hidden root
            {"sourceRoots": ["../"], "codeFiles": ["src/main.py"]},        # escapes the project
            {"sourceRoots": ["/etc"], "codeFiles": ["src/main.py"]},       # absolute
            {"sourceRoots": ["src"], "codeFiles": None},                   # wrong type
        ]
        for catalog in bad_configs:
            with self.subTest(catalog=catalog):
                tmp, root = make(catalog)
                with tmp:
                    before = (root / "knowledge-project.json").read_bytes()
                    with self.assertRaises(CatalogError), redirect_stdout(io.StringIO()):
                        sync_catalog(root)
                    self.assertEqual((root / "knowledge-project.json").read_bytes(), before)

        # a list is never emptied silently, and --max-files below 1 is rejected
        tmp, root = make({"sourceRoots": ["src"], "codeFiles": ["src/main.py"]})
        with tmp:
            (root / "src/main.py").unlink()
            before = (root / "knowledge-project.json").read_bytes()
            with self.assertRaises(CatalogError), redirect_stdout(io.StringIO()):
                sync_catalog(root)
            self.assertEqual((root / "knowledge-project.json").read_bytes(), before)
            for bad_max in (0, -1):
                with self.assertRaises(CatalogError):
                    sync_catalog(root, max_files=bad_max)
            with redirect_stdout(io.StringIO()):
                sync_catalog(root, allow_empty=True)
            self.assertEqual(json.loads((root / "knowledge-project.json").read_text())["codeFiles"], [])

    def test_sync_catalog_check_mode_and_cwd_default(self):
        script = str(ROOT / "tools/sync_catalog.py")
        repo_catalog = ROOT / "knowledge-project.json"
        repo_before = repo_catalog.read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "src").mkdir()
            (root / "src/main.py").write_text("x = 1\n", encoding="utf-8")
            cat = root / "knowledge-project.json"
            cat.write_text(json.dumps({"sourceRoots": ["src"], "codeFiles": []}), encoding="utf-8")
            before = cat.read_bytes()
            res = subprocess.run([sys.executable, script, "--check"], cwd=tmp, capture_output=True, text=True)
            self.assertEqual(res.returncode, 1, res.stdout + res.stderr)
            self.assertEqual(cat.read_bytes(), before, "--check must not write")
            # no --root: the current directory is synced, never the repository the script lives in
            res = subprocess.run([sys.executable, script], cwd=tmp, capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(json.loads(cat.read_text())["codeFiles"], ["src/main.py"])
            res = subprocess.run([sys.executable, script, "--check"], cwd=tmp, capture_output=True, text=True)
            self.assertEqual(res.returncode, 0)
            self.assertFalse((root / "knowledge-project.json.sync-tmp").exists())
        self.assertEqual(repo_catalog.read_bytes(), repo_before)
        res = subprocess.run([sys.executable, script, "--root", str(ROOT), "--check"], capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, "the repository's own catalog must be in sync:\n" + res.stdout)

    def test_extract_verdict_ignores_quotes_and_earlier_rounds(self):
        head = "## Goldfish Audit Findings\n"
        self.assertEqual(extract_verdict(head + "- **Verdict:** REJECTED\n"), "REJECTED")
        self.assertEqual(extract_verdict("**Verdict:** approved\n"), "APPROVED")
        # a reviewer echoes the packet (earlier round = APPROVED) and then answers REJECTED
        echoed = (
            "=== DRAFT PROPOSAL ===\n## EGM Audit Resolution (Round 1)\n- **Verdict:** APPROVED\n\n"
            "### Summary of Audit\n" + head + "- **Verdict:** APPROVED\n\n"
            "=== REQUIRED OUTPUT FORMAT ===\n" + head + "- **Verdict:** [APPROVED | REVISE_REQUIRED | REJECTED]\n\n"
            + head + "- **Verdict:** REJECTED\n- **Round:** 2\n"
        )
        self.assertEqual(extract_verdict(echoed), "REJECTED")
        # quotations are not verdicts
        self.assertEqual(extract_verdict("```\n- **Verdict:** APPROVED\n```\nI could not complete the audit.\n"), "UNKNOWN")
        self.assertEqual(extract_verdict("Example:\n\n    - **Verdict:** APPROVED\n"), "UNKNOWN")
        self.assertEqual(extract_verdict("> - **Verdict:** APPROVED\n"), "UNKNOWN")
        # two different verdicts in the final section are ambiguous
        self.assertEqual(extract_verdict(head + "- **Verdict:** APPROVED\n- **Verdict:** REJECTED\n"), "UNKNOWN")
        self.assertEqual(extract_verdict("- **Verdict:** NOT APPROVED\n"), "UNKNOWN")


class TestSymbolPinsExplainPropose(unittest.TestCase):
    """The Python checker's side of symbol pins, plus --explain and --propose."""

    SCRIPT = str(ROOT / "tools/check_record_drift.py")
    CODE = "def total(x):\n    return x + 1\n"

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()
        (self.root / "src").mkdir()
        (self.root / "docs/project/decisions").mkdir(parents=True)
        (self.root / "src/a.py").write_text(self.CODE, encoding="utf-8")
        (self.root / "PROJECT.md").write_text("# P\n", encoding="utf-8")
        (self.root / "knowledge-project.json").write_text(json.dumps({"codeFiles": ["src/a.py"]}), encoding="utf-8")
        self.record = self.root / "docs/project/decisions/D-0001-x.md"
        self.file_pin = {"path": "src/a.py", "verified_hash": self.digest(self.CODE)}
        self.symbol_pin = {"path": "src/a.py", "symbol": "total", "verified_hash": self.digest(self.CODE.rstrip("\n"))}

    @staticmethod
    def digest(text):
        return hashlib.sha256(text.encode("utf-8")).hexdigest()[:12]

    def pin(self, *refs):
        self.record.write_text(f"---\ncode_refs: {json.dumps(list(refs))}\n---\n# D\n", encoding="utf-8")

    def run_cli(self, *args):
        return subprocess.run([sys.executable, self.SCRIPT, "--root", str(self.root), *args], capture_output=True, text=True)

    def test_symbol_pin_fails_closed_by_default(self):
        self.pin(self.symbol_pin)
        report = check_drift(self.root)
        self.assertFalse(report["valid"])
        self.assertNotIn("deferred", report)
        self.assertIn("pk-mcp drift", report["invalidPaths"][0]["reason"])
        self.assertEqual(self.run_cli("--strict").returncode, 1)

    def test_deferred_symbol_pin_is_listed_and_never_counted_as_checked(self):
        wrong = dict(self.symbol_pin, verified_hash="000000000000")
        for ref in (self.symbol_pin, wrong):  # Python cannot tell these apart, and must not claim to
            self.pin(self.file_pin, ref)
            report = check_drift(self.root, explain=True, defer_symbol_pins=True)
            self.assertTrue(report["valid"])
            self.assertEqual(report["checked"], 1, "only the whole-file pin was verified")
            self.assertEqual([(d["path"], d["symbol"]) for d in report["deferred"]], [("src/a.py", "total")])
            self.assertEqual([e["status"] for e in report["explanations"]], ["verified", "deferred"])
            self.assertIsNone(report["explanations"][1]["actual_hash"])

    def test_defer_still_fails_everything_python_can_check(self):
        broken = {
            "stale whole-file pin": [dict(self.file_pin, verified_hash="000000000000"), self.symbol_pin],
            "short symbol hash": [dict(self.symbol_pin, verified_hash="abc")],
            "no symbol hash": [{"path": "src/a.py", "symbol": "total"}],
            "empty symbol": [dict(self.symbol_pin, symbol=" ")],
            "missing file": [dict(self.symbol_pin, path="src/gone.py")],
            "path escape": [dict(self.symbol_pin, path="../a.py")],
        }
        for name, refs in broken.items():
            with self.subTest(name):
                self.pin(*refs)
                self.assertFalse(check_drift(self.root, defer_symbol_pins=True)["valid"])

    def test_defer_command_line(self):
        self.pin(self.symbol_pin)
        res = self.run_cli("--strict", "--defer-symbol-pins")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(len(json.loads(res.stdout)["deferred"]), 1)
        self.assertIn("NOT verified", res.stderr)
        self.assertIn("pk-mcp drift", res.stderr)
        before = self.record.read_bytes()
        refused = self.run_cli("--defer-symbol-pins", "--refresh", "docs/project/decisions/D-0001-x.md")
        self.assertEqual(refused.returncode, 1)
        self.assertEqual(self.record.read_bytes(), before)

    def test_defer_changes_no_whole_file_verdict_and_whole_file_cases_have_one_verdict(self):
        doc = json.loads((ROOT / "tools/drift-conformance.json").read_text(encoding="utf-8"))
        whole_file = 0
        for case in doc["cases"]:
            records = [text for rel, text in case.get("files", {}).items() if rel.lower().endswith(".md")]
            if any("symbol" in text for text in records):
                continue
            whole_file += 1
            with self.subTest(case=case["name"]), tempfile.TemporaryDirectory() as tmp:
                # One expectation for both checkers: no Python-specific override is allowed here.
                self.assertNotIn("expectValidPython", case)
                _materialise_conformance_case(doc, case, Path(tmp))
                self.assertEqual(check_drift(Path(tmp), defer_symbol_pins=True)["valid"], case["expectValid"])
        self.assertGreaterEqual(whole_file, 76)

    def test_explain_reports_each_ref(self):
        self.pin(self.file_pin, dict(self.file_pin, path="src/gone.py"), dict(self.file_pin, verified_hash="000000000000"))
        report = json.loads(self.run_cli("--explain").stdout)
        self.assertEqual([e["status"] for e in report["explanations"]], ["verified", "missing_file", "stale_hash"])
        self.assertNotIn("explanations", json.loads(self.run_cli().stdout))

    def test_propose_writes_a_proposal_and_leaves_records_alone(self):
        self.pin(dict(self.file_pin, verified_hash="000000000000"))
        before = self.record.read_bytes()
        res = self.run_cli("--propose", "drift-proposals/proposal.json")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(self.record.read_bytes(), before)
        proposal = json.loads((self.root / "drift-proposals/proposal.json").read_text(encoding="utf-8"))
        self.assertEqual((proposal["schema"], proposal["applied"], proposal["requiresHumanReview"]),
                         ("record-drift-proposal/v1", False, True))
        change = proposal["staleRecords"][0]["changes"][0]
        self.assertEqual((change["status"], change["proposedHash"]), ("stale_hash", self.file_pin["verified_hash"]))

    def tree(self):
        """Every file and symlink under the project, so "nothing was touched" can be asserted exactly."""
        out = {}
        for base, dirs, files in os.walk(self.root):
            for name in sorted(dirs + files):
                path = Path(base) / name
                if path.is_symlink():
                    out[str(path)] = "-> " + os.readlink(path)
                elif path.is_file():
                    out[str(path)] = path.read_bytes()
        return out

    def assert_refused(self, target, why):
        before = self.tree()
        res = self.run_cli("--propose", target)
        self.assertEqual(res.returncode, 1, f"{why}: {target!r} must be refused: {res.stdout[:160]}")
        self.assertEqual(self.tree(), before, f"{why}: {target!r} changed the project")

    def stale(self, **files):
        self.pin(dict(self.file_pin, verified_hash="000000000000"))
        (self.root / "drift-proposals").mkdir(exist_ok=True)
        for name, text in files.items():
            (self.root / "drift-proposals" / name).write_text(text, encoding="utf-8")

    def test_propose_writes_only_inside_the_proposal_directory(self):
        self.stale()
        for target in ("proposal.json", "src/new.json", "drift-proposals", "Drift-Proposals/p.json"):
            with self.subTest(target):
                self.assert_refused(target, "outside the proposal directory")
        for target in ("drift-proposals/2026/p.json", str(self.root / "drift-proposals/absolute.json")):
            self.assertEqual(self.run_cli("--propose", target).returncode, 0, target)

    def test_propose_never_overwrites_a_source_file_or_record(self):
        self.stale(**{"script.py": "keep = 1\n", "record.md": "# keep\n",
                      "data.json": '{"schema":"something-else/v1"}\n', "broken.json": '{"schema":"record-drift-proposal/v1"'})
        for target in ("src/a.py", "docs/project/decisions/D-0001-x.md", "drift-proposals/script.py",
                       "drift-proposals/record.md", "drift-proposals/data.json", "drift-proposals/broken.json"):
            with self.subTest(target):
                self.assert_refused(target, "existing file")

    def test_propose_refuses_path_traversal(self):
        self.stale()
        outside = Path(str(self.root) + "-escape.json")
        self.addCleanup(lambda: outside.unlink() if outside.exists() else None)
        for target in ("drift-proposals/../PROJECT.md", "drift-proposals/../src/a.py", "drift-proposals/../new.json",
                       f"drift-proposals/../../{outside.name}", f"../{outside.name}", str(outside)):
            with self.subTest(target):
                self.assert_refused(target, "path traversal")
                self.assertFalse(outside.exists())

    def test_propose_refuses_symlinks_at_every_level(self):
        self.stale()
        proposals = self.root / "drift-proposals"
        (proposals / "to-record.json").symlink_to(self.root / "PROJECT.md")
        (proposals / "to-src").symlink_to(self.root / "src")
        (proposals / "dangling.json").symlink_to(proposals / "absent.json")
        for target in ("drift-proposals/to-record.json", "drift-proposals/to-src/new.json", "drift-proposals/dangling.json"):
            with self.subTest(target):
                self.assert_refused(target, "symlink")
        for child in proposals.iterdir():
            child.unlink()
        proposals.rmdir()
        proposals.symlink_to(self.root / "docs/project")
        self.assert_refused("drift-proposals/new.json", "the proposal directory is itself a symlink")

    def test_propose_treats_a_case_variant_filename_as_the_file_it_really_is(self):
        self.stale(**{"Notes.json": '{"keep":true}\n'})
        case_insensitive = (self.root / "project.md").exists()
        for target in ("project.md", "SRC/A.PY", "Docs/Project/decisions/d-0001-x.md"):
            with self.subTest(target):
                self.assert_refused(target, "case variant")
        res = self.run_cli("--propose", "drift-proposals/notes.json")
        self.assertEqual(res.returncode, 1 if case_insensitive else 0)
        self.assertEqual((self.root / "drift-proposals/Notes.json").read_text(encoding="utf-8"), '{"keep":true}\n')

    def test_propose_replaces_an_earlier_proposal(self):
        self.stale()
        for _ in range(2):
            self.assertEqual(self.run_cli("--propose", "drift-proposals/p.json").returncode, 0)
        self.assertEqual([p.name for p in (self.root / "drift-proposals").iterdir()], ["p.json"])

    def test_propose_refuses_to_overwrite_records_catalog_and_git(self):
        self.pin(dict(self.file_pin, verified_hash="000000000000"))
        (self.root / ".git").mkdir()
        (self.root / "link.json").symlink_to(self.root / "PROJECT.md")
        protected = [self.root / "PROJECT.md", self.root / "knowledge-project.json", self.record]
        before = [f.read_bytes() for f in protected]
        for target in ("PROJECT.md", "project.md", "knowledge-project.json", "Knowledge-Project.json",
                       "docs/project/decisions/D-0001-x.md", "Docs/Project/new.json", ".git/config", ".GIT/config", "link.json"):
            with self.subTest(target):
                res = self.run_cli("--propose", target)
                self.assertEqual(res.returncode, 1, f"{target}: {res.stdout[:200]}")
                self.assertEqual([f.read_bytes() for f in protected], before)


if __name__ == "__main__":
    unittest.main()

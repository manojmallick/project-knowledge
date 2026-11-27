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


if __name__ == "__main__":
    unittest.main()

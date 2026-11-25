import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

from check_record_drift import check_drift, refresh_file  # noqa: E402
from sync_catalog import sync_catalog  # noqa: E402
from egm_review import extract_verdict, resolve_findings_into_spec  # noqa: E402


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
            resolve_findings_into_spec(spec, findings, 1)
            self.assertIn('status: "proposed"', spec.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()

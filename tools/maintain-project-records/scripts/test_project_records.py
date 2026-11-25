"""Behavior checks in temporary projects; no application/provider access."""
import argparse
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("records", Path(__file__).with_name("project_records.py"))
records = importlib.util.module_from_spec(spec)
spec.loader.exec_module(records)


class RecordsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()
        self.application = self.root / "application.txt"
        self.application.write_text("existing application; do not alter")
        self.init()

    def tearDown(self):
        self.assertEqual(self.application.read_text(), "existing application; do not alter")
        self.temp.cleanup()

    def init(self, **options):
        args = dict(root=self.root, project_id="other-client", name="Other Client", date="2026-11-22",
                    scope=None, agents=False, validator_command="tools/maintain-project-records/scripts/project_records.py")
        args.update(options)
        return records.initialize(argparse.Namespace(**args))

    def change(self, name, before, after):
        path = self.root / name
        text = path.read_text()
        self.assertIn(before, text)
        path.write_text(text.replace(before, after, 1))

    def errors(self):
        report = records.validate(self.root)
        self.assertFalse(report["valid"], report)
        return "\n".join(report["errors"])

    def add_decision(self, number="0001", **overrides):
        data = dict(schema=records.SCHEMA, kind="decision", id="D-"+number, updated="2026-11-22",
                    status="proposed", decision_maker="unknown", basis="proposal", decided="unknown",
                    recorded="2026-11-22", evidence=[], supersedes=[])
        data.update(overrides)
        path = self.root / f"docs/project/decisions/D-{number}-choice.md"
        path.parent.mkdir(exist_ok=True)
        path.write_text("---\n"+"\n".join(k+": "+json.dumps(v) for k,v in data.items())+"\n---\n# Choice\n")
        index = self.root / "docs/project/DECISIONS.md"
        index.write_text(index.read_text()+f"| D-{number} | {data['status']} | [Choice](decisions/D-{number}-choice.md) |\n")
        return path

    def test_bootstrap_is_unknown_and_portable(self):
        result = records.validate(self.root)
        self.assertTrue(result["valid"], result)
        self.assertEqual(result["progress"]["acceptance"], {"unknown": 1})
        self.assertEqual(result["network_requests"], 0)

    def test_refuses_existing_targets_before_new_writes(self):
        before = {p.relative_to(self.root):p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        with self.assertRaisesRegex(ValueError, "overwrite"):
            self.init()
        after = {p.relative_to(self.root):p.read_bytes() for p in self.root.rglob("*") if p.is_file()}
        self.assertEqual(before, after)

    def test_existing_scope_and_generated_agents_are_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            (root/"approved.md").write_text("# Contract\nDo not rewrite this.\n")
            tail = "## Auto-generated signatures\nKEEP EXACTLY\n"
            (root/"AGENTS.md").write_text(tail)
            self.init(root=root, scope="approved.md", agents=True)
            self.assertEqual((root/"approved.md").read_text(), "# Contract\nDo not rewrite this.\n")
            self.assertTrue((root/"AGENTS.md").read_text().endswith(tail))
            self.assertTrue((root/"tools/maintain-project-records/scripts/project_records.py").is_file())
            self.assertTrue(records.validate(root)["valid"])

    def test_missing_role_and_duplicate_ids_fail(self):
        self.change("docs/project/ARCHITECTURE.md", '"other-client-architecture"', '"other-client"')
        self.assertIn("duplicate", self.errors())
        (self.root/"docs/project/ROADMAP.md").unlink()
        self.assertIn("missing roadmap", self.errors())

    def test_broken_links_and_anchors_fail(self):
        p=self.root/"docs/project/ARCHITECTURE.md"
        p.write_text(p.read_text()+"\n[Missing](missing.md)\n[Anchor](../../PROJECT.md#absent)\n")
        errors=self.errors()
        self.assertIn("missing target", errors)
        self.assertIn("heading anchor", errors)

    def test_outside_and_private_paths_fail(self):
        p=self.root/"docs/project/ARCHITECTURE.md"
        p.write_text(p.read_text()+"\n[Outside](../../../../other.md)\n[Private](../../.runtime/secret.json)\n")
        errors=self.errors()
        self.assertIn("escapes project", errors)
        self.assertIn("private/runtime", errors)

    def test_invalid_date_and_unfilled_template_fail(self):
        self.change("PROJECT.md", '"2026-11-22"', '"2026-02-30"')
        self.assertIn("ISO date", self.errors())
        self.change("PROJECT.md", '"2026-02-30"', '"2026-11-22"')
        p=self.root/"PROJECT.md"; p.write_text(p.read_text()+"\n{{UNFILLED}}\n")
        self.assertIn("unfilled", self.errors())

    def test_accepted_decision_needs_authority_and_evidence(self):
        self.add_decision(status="accepted")
        self.assertIn("known decision maker and evidence", self.errors())

    def test_malformed_metadata_types_fail_without_traceback(self):
        self.change("PROJECT.md", 'kind: "project"', 'kind: ["project"]')
        self.assertIn("must be strings", self.errors())
        self.change("PROJECT.md", 'kind: ["project"]', 'kind: "project"')
        p=self.add_decision(supersedes=None)
        self.assertIn("supersedes must", self.errors())

    def test_index_must_match_and_link_exact_record(self):
        self.add_decision()
        self.add_decision("0002")
        self.change("docs/project/DECISIONS.md", "decisions/D-0001-choice.md", "decisions/D-0002-choice.md")
        self.assertIn("canonical decision file", self.errors())

    def test_supersession_cycle_fails(self):
        self.add_decision(status="superseded", supersedes=["D-0002"])
        self.add_decision("0002", status="superseded", supersedes=["D-0001"])
        self.assertIn("supersession cycle", self.errors())

    def test_progress_claim_needs_evidence_and_known_states(self):
        self.change("docs/project/ROADMAP.md", "| unknown | unknown | unknown | unknown | unknown |", "| implemented | passed | not_run | not_deployed | pending |")
        self.assertIn("needs linked evidence", self.errors())
        self.change("docs/project/ROADMAP.md", "| implemented |", "| magic |")
        self.assertIn("unsupported Implementation", self.errors())

    def test_work_completion_and_human_attribution(self):
        self.change("docs/project/work/2026-11.md", "- status: in_progress", "- status: completed")
        self.assertIn("completion needs", self.errors())
        self.change("docs/project/work/2026-11.md", "- actor: unknown", "- actor: human")
        self.assertIn("human model", self.errors())

    def test_reading_budget_is_enforced(self):
        p=self.root/"PROJECT.md"; p.write_text(p.read_text()+"\n"+"large "*800)
        self.assertIn("budget", self.errors())

    def test_measurement_assumptions_and_output_protection(self):
        args=argparse.Namespace(root=self.root, baseline=["PROJECT.md","docs/project/ROADMAP.md"],
                                optimized=["PROJECT.md"], setup=None, maintenance_tokens=20, assumed_input_tps=1000)
        report=records.measure(args)
        self.assertGreater(report["estimated_tokens_saved_per_read"],0)
        self.assertEqual(report["estimated_net_tokens_saved_per_handoff"],report["estimated_tokens_saved_per_read"]-20)
        p=self.root/"package.json";p.write_text('{"name":"keep"}')
        with self.assertRaisesRegex(ValueError,"refusing to overwrite"):
            records.output_path(self.root,p)
        self.assertEqual(p.read_text(),'{"name":"keep"}')


if __name__ == "__main__":
    unittest.main(verbosity=2)

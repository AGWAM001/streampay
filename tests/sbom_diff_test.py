#!/usr/bin/env python3
"""Unit tests for the dependency and SBOM diff gate (issue #895).

Fixture pairs live in tests/fixtures/sbom-diff/: an npm lockfile pair with
an added direct dependency, a downgrade, a transitive upgrade that gains
an install script, a licence change and a rename; a patch-only pair that
must pass with summary only; a Cargo.lock pair; and a CycloneDX pair.

Run: python3 tests/sbom_diff_test.py
"""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "tests" / "fixtures" / "sbom-diff"


def load_diff():
    spec = importlib.util.spec_from_file_location(
        "sbom_diff", ROOT / "scripts" / "sbom_diff.py")
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


DIFF = load_diff()
RULES = DIFF.load_rules(ROOT / "security" / "sbom-diff-rules.json")


def fixture_diff(base_name, head_name):
    base = DIFF.parse_inventory(
        (FIXTURES / base_name).read_text(encoding="utf-8"), path=base_name)
    head = DIFF.parse_inventory(
        (FIXTURES / head_name).read_text(encoding="utf-8"), path=head_name)
    return DIFF.diff_inventories(base, head)


def by_name(changes):
    return {change.name: change for change in changes}


class NpmFixtureTests(unittest.TestCase):
    def setUp(self):
        self.changes = fixture_diff("npm-base.json", "npm-head.json")
        self.named = by_name(self.changes)

    def test_new_direct_dependency_is_added_and_direct(self):
        change = self.named["new-direct"]
        self.assertEqual(change.kind, "added")
        self.assertTrue(change.direct)
        self.assertIn("licence:ISC", change.flags)

    def test_downgrade_is_classified(self):
        change = self.named["widget"]
        self.assertEqual(change.kind, "downgraded")
        self.assertEqual((change.from_version, change.to_version),
                         ("2.0.1", "1.9.0"))
        self.assertTrue(change.direct)

    def test_transitive_only_change_stays_transitive(self):
        change = self.named["gadget"]
        self.assertEqual(change.kind, "upgraded")
        self.assertFalse(change.direct)

    def test_new_install_script_is_flagged(self):
        self.assertIn("new_install_script", self.named["gadget"].flags)

    def test_licence_change_same_version_is_flagged(self):
        change = self.named["left-pad"]
        self.assertEqual(change.kind, "changed")
        self.assertIn("licence_change:WTFPL->MIT", change.flags)

    def test_renamed_package_is_one_change(self):
        change = self.named["new-name"]
        self.assertEqual(change.kind, "renamed")
        self.assertEqual(change.renamed_from, "old-name")
        self.assertNotIn("old-name", self.named)

    def test_gate_fails_until_acknowledged(self):
        results = {"frontend": self.changes}
        gate = DIFF.verdict(results, RULES, set())
        self.assertEqual(gate["state"], "fail")
        reasons = " ".join(gate["reasons"])
        self.assertIn("new-direct (new direct dependency)", reasons)
        self.assertIn("widget (downgrade)", reasons)
        self.assertIn("gadget (new install script)", reasons)
        acknowledged = DIFF.verdict(results, RULES, {RULES["acknowledgement_label"]})
        self.assertEqual(acknowledged["state"], "acknowledged")

    def test_patch_only_bump_passes_with_summary_only(self):
        changes = fixture_diff("npm-base.json", "npm-patch.json")
        self.assertEqual([c.kind for c in changes], ["upgraded"])
        gate = DIFF.verdict({"frontend": changes}, RULES, set())
        self.assertEqual(gate["state"], "pass")
        markdown = DIFF.render_markdown({"frontend": changes}, gate)
        self.assertIn("Gate: pass, summary only.", markdown)
        self.assertIn("`widget` 2.0.1 -> 2.0.2 (direct)", markdown)

    def test_no_op_reports_no_dependency_changes(self):
        changes = fixture_diff("npm-base.json", "npm-base.json")
        self.assertEqual(changes, [])
        markdown = DIFF.render_markdown(
            {"frontend": changes}, DIFF.verdict({"frontend": []}, RULES, set()))
        self.assertIn("No dependency changes", markdown)

    def test_formatting_only_churn_is_a_no_op(self):
        text = (FIXTURES / "npm-base.json").read_text(encoding="utf-8")
        churned = json.dumps(json.loads(text), separators=(",", ":"),
                             sort_keys=True)
        changes = DIFF.diff_inventories(
            DIFF.parse_npm_lock(text), DIFF.parse_npm_lock(churned))
        self.assertEqual(changes, [])

    def test_source_change_same_version_is_flagged(self):
        base = {"packages": {"": {"dependencies": {"a": "^1"}},
                             "node_modules/a": {
                                 "version": "1.0.0",
                                 "resolved": "https://registry.npmjs.org/a.tgz",
                                 "integrity": "sha512-x"}}}
        head = {"packages": {"": {"dependencies": {"a": "^1"}},
                             "node_modules/a": {
                                 "version": "1.0.0",
                                 "resolved": "https://mirror.example/a.tgz",
                                 "integrity": "sha512-y"}}}
        changes = DIFF.diff_inventories(
            DIFF.parse_npm_lock(json.dumps(base)),
            DIFF.parse_npm_lock(json.dumps(head)))
        self.assertEqual(len(changes), 1)
        self.assertIn("source_change", changes[0].flags)

    def test_transitive_becoming_direct_needs_acknowledgement(self):
        base = {"packages": {"": {"dependencies": {"a": "^1"}},
                             "node_modules/a": {"version": "1.0.0"},
                             "node_modules/b": {"version": "2.0.0"}}}
        head = {"packages": {"": {"dependencies": {"a": "^1", "b": "^2"}},
                             "node_modules/a": {"version": "1.0.0"},
                             "node_modules/b": {"version": "2.0.0"}}}
        changes = DIFF.diff_inventories(
            DIFF.parse_npm_lock(json.dumps(base)),
            DIFF.parse_npm_lock(json.dumps(head)))
        self.assertEqual([c.kind for c in changes], ["became_direct"])
        gate = DIFF.verdict({"frontend": changes}, RULES, set())
        self.assertEqual(gate["state"], "fail")


class CargoFixtureTests(unittest.TestCase):
    def test_cargo_direct_transitive_and_source(self):
        changes = fixture_diff("cargo-base.lock", "cargo-head.lock")
        named = by_name(changes)
        self.assertEqual(named["new-crate"].kind, "added")
        self.assertTrue(named["new-crate"].direct)
        self.assertEqual(named["serde"].kind, "upgraded")
        self.assertTrue(named["serde"].direct)
        self.assertIn("source_change", named["soroban-sdk"].flags)
        self.assertNotIn("fixture-contract", named)


class SbomFixtureTests(unittest.TestCase):
    def test_cyclonedx_direct_and_licence(self):
        changes = fixture_diff("sbom-base.cdx.json", "sbom-head.cdx.json")
        named = by_name(changes)
        self.assertEqual(named["alpha"].kind, "upgraded")
        self.assertTrue(named["alpha"].direct)
        self.assertFalse(named["beta"].direct)
        self.assertIn("licence_change:Apache-2.0->GPL-3.0-only",
                      named["beta"].flags)


class RenderAndCliTests(unittest.TestCase):
    def test_large_diff_is_truncated_with_counts(self):
        base = DIFF.parse_npm_lock(json.dumps({"packages": {"": {}}}))
        head_packages = {"": {"dependencies": {}}}
        for index in range(60):
            head_packages[f"node_modules/pkg-{index}"] = {"version": "1.0.0"}
        head = DIFF.parse_npm_lock(json.dumps({"packages": head_packages}))
        changes = DIFF.diff_inventories(base, head)
        markdown = DIFF.render_markdown(
            {"frontend": changes},
            DIFF.verdict({"frontend": changes}, RULES, set()), max_lines=30)
        self.assertIn("Truncated:", markdown)
        self.assertLessEqual(len(markdown.splitlines()), 32)
        self.assertIn("60 added", markdown)

    def test_cli_exit_codes_and_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            command = [sys.executable, str(ROOT / "scripts" / "sbom_diff.py"),
                       "--base", f"frontend={FIXTURES / 'npm-base.json'}",
                       "--head", f"frontend={FIXTURES / 'npm-head.json'}",
                       "--markdown-out", str(out / "diff.md"),
                       "--json-out", str(out / "diff.json"),
                       "--github-output", str(out / "outputs")]
            run = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(run.returncode, 1, run.stderr)
            self.assertIn(DIFF.MARKER, (out / "diff.md").read_text())
            payload = json.loads((out / "diff.json").read_text())
            self.assertEqual(payload["gate"]["state"], "fail")
            self.assertIn("has_changes=true", (out / "outputs").read_text())
            labelled = subprocess.run(
                command + ["--labels", RULES["acknowledgement_label"]],
                capture_output=True, text=True)
            self.assertEqual(labelled.returncode, 0, labelled.stderr)
            dry = subprocess.run(command + ["--dry-run"],
                                 capture_output=True, text=True)
            self.assertEqual(dry.returncode, 0, dry.stderr)

    def test_git_mode_diffs_against_merge_base(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)

            def git(*args):
                subprocess.run(["git", *args], cwd=root, check=True,
                               capture_output=True, text=True)

            git("init", "-q", "-b", "main")
            git("config", "user.email", "ci@example.invalid")
            git("config", "user.name", "CI Test")
            lock = root / "frontend" / "package-lock.json"
            lock.parent.mkdir(parents=True)
            lock.write_text((FIXTURES / "npm-base.json").read_text())
            git("add", ".")
            git("commit", "-qm", "base")
            git("checkout", "-qb", "feature")
            lock.write_text((FIXTURES / "npm-patch.json").read_text())
            git("commit", "-qam", "patch bump")
            git("checkout", "-q", "main")
            # An unrelated bump lands on main after the branch point; it
            # must not be attributed to the feature branch.
            lock.write_text((FIXTURES / "npm-head.json").read_text())
            git("commit", "-qam", "unrelated main bump")
            results = DIFF.diff_git_revisions(root, "main", "feature")
            names = {change.name for change in results["frontend"]}
            self.assertEqual(names, {"widget"})


if __name__ == "__main__":
    unittest.main(verbosity=2)

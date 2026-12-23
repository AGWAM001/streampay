"""Routing-table generation checks (#823)."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import emit_routing  # noqa: E402
import ir  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SPEC_PATH = ROOT / "sdks" / "spec" / "streampay.spec.json"


class RoutingEmitterTest(unittest.TestCase):
    def setUp(self) -> None:
        raw = json.loads(SPEC_PATH.read_text(encoding="utf-8"))
        self.spec = ir.parse_spec(raw)
        self.files = emit_routing.outputs(self.spec, self.spec.fingerprint, [])
        self.table = json.loads(self.files[emit_routing.ROUTING_JSON])

    def test_schema_and_contract_metadata(self) -> None:
        self.assertEqual(self.table["schema"], "streampay-routing/v1")
        self.assertEqual(self.table["spec_fingerprint"], self.spec.fingerprint)
        self.assertEqual(self.table["contracts"]["core"]["name"], self.spec.contract.name)
        self.assertEqual(self.table["contracts"]["admin"]["name"], self.spec.admin_contract.name)
        self.assertEqual(self.table["contracts"]["core"]["version"], self.spec.contract.version)
        self.assertEqual(self.table["contracts"]["admin"]["version"], self.spec.admin_contract.version)

    def test_every_spec_function_is_routed_to_its_contract(self) -> None:
        for function in self.spec.functions:
            self.assertIn(function.name, self.table["methods"])
            entry = self.table["methods"][function.name]
            self.assertIn(function.contract, entry["contracts"])
            self.assertEqual(entry["mutating"], bool(function.mutating))

    def test_admin_pairing_views_are_routed_to_admin(self) -> None:
        for name in ("core_contract", "governor"):
            self.assertEqual(self.table["methods"][name]["contracts"], ["admin"])
            self.assertIn(name, self.table["admin_only_methods"])

    def test_shared_methods_route_to_both_contracts(self) -> None:
        for name in self.table["shared_methods"]:
            self.assertEqual(sorted(self.table["methods"][name]["contracts"]), ["admin", "core"])

    def test_outputs_are_deterministic_and_match_generated_files(self) -> None:
        again = emit_routing.outputs(self.spec, self.spec.fingerprint, [])
        self.assertEqual(self.files, again)
        for path, content in sorted(self.files.items()):
            self.assertTrue(path.exists(), f"missing generated file {path}")
            self.assertEqual(path.read_text(encoding="utf-8"), content, f"stale generated file {path}")

    def test_sdks_export_the_routing_table(self) -> None:
        ts = self.files[ROOT / "sdks" / "typescript" / "src" / "routing.ts"]
        self.assertIn("export const ROUTING", ts)
        self.assertIn("contractsForMethod", ts)
        py = self.files[ROOT / "sdks" / "python" / "streampay" / "_routing.py"]
        self.assertIn("ROUTING: Final", py)
        self.assertIn("contracts_for_method", py)
        rs = self.files[ROOT / "sdks" / "rust" / "src" / "routing.rs"]
        self.assertIn("pub fn contract_for_method", rs)
        self.assertIn("ROUTING_JSON", rs)

    def test_python_routing_module_executes(self) -> None:
        py = self.files[ROOT / "sdks" / "python" / "streampay" / "_routing.py"]
        namespace: dict[str, object] = {}
        exec(compile(py, "_routing.py", "exec"), namespace)
        contracts_for_method = namespace["contracts_for_method"]
        method_routes_to = namespace["method_routes_to"]
        self.assertEqual(contracts_for_method("core_contract"), ("admin",))
        self.assertEqual(contracts_for_method("no_such_method"), ())
        self.assertTrue(method_routes_to("core_contract", "admin"))
        self.assertFalse(method_routes_to("core_contract", "core"))


if __name__ == "__main__":
    unittest.main()

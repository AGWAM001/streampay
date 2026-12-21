"""Tests for the Java SDK emitter (spec metadata, models, operations, errors)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import emit_java  # noqa: E402
import generate  # noqa: E402


class EmitJavaTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.spec = generate.load_spec()
        cls.errors = generate.load_error_catalog()
        cls.files = emit_java.outputs(
            cls.spec, cls.spec.fingerprint, cls.errors
        )

    def source(self, name: str) -> str:
        matches = [
            content
            for path, content in self.files.items()
            if path.name == name
        ]
        self.assertEqual(len(matches), 1, name)
        return matches[0]

    def test_outputs_live_under_sdks_java_with_generated_header(self) -> None:
        for path, content in self.files.items():
            relative = path.relative_to(emit_java.ROOT).as_posix()
            self.assertTrue(
                relative.startswith("sdks/java/src/main/java/com/streampay/sdk/"),
                relative,
            )
            self.assertIn("@generated", content)
            self.assertIn(self.spec.fingerprint, content)
            self.assertNotIn("\r", content)

    def test_every_spec_type_and_event_is_generated(self) -> None:
        model_names = {path.name for path in self.files if path.parent == emit_java.MODEL_DIR}
        for item in self.spec.structs + self.spec.enums + self.spec.unions:
            self.assertIn(f"{item.name}.java", model_names)
        events = self.source("StreamPayEvents.java")
        for event in self.spec.events:
            self.assertIn(f"public record {event.name}(", events)
        self.assertIn("public record UnknownEvent(", events)
        self.assertIn("implements StreamPayEvent", events)

    def test_spec_metadata_matches_ir(self) -> None:
        spec = self.source("StreamPaySpec.java")
        self.assertIn(f'SPEC_FINGERPRINT = "{self.spec.fingerprint}"', spec)
        self.assertIn("CORE_FUNCTIONS", spec)
        self.assertIn("ADMIN_FUNCTIONS", spec)
        self.assertIn("EVENTS_BY_TOPIC", spec)
        for event in self.spec.events:
            self.assertIn(f'put("{event.topic}"', spec)
        for function in self.spec.functions:
            self.assertIn(f'put("{function.name}"', spec)
        self.assertIn('TypeRef.named("Stream")', spec)

    def test_core_and_admin_clients_cover_functions_with_typed_signatures(self) -> None:
        core = self.source("CoreOperations.java")
        admin = self.source("AdminOperations.java")
        self.assertIn("public Stream getStream(BigInteger streamId)", core)
        self.assertIn(
            "public CompletableFuture<Stream> getStreamAsync(BigInteger streamId)",
            core,
        )
        self.assertIn(
            "public BigInteger createStream(String sender, String recipient", core
        )
        self.assertIn("public String governor()", admin)
        self.assertIn("BigInteger depositAmount", core)
        self.assertIn("BigInteger deposit", self.source("Stream.java"))

    def test_tuple_returns_use_tuple_records(self) -> None:
        core = self.source("CoreOperations.java")
        admin = self.source("AdminOperations.java")
        spec = self.source("StreamPaySpec.java")
        self.assertIn(
            "public com.streampay.sdk.Tuple2<BigInteger, BigInteger> settleSwap(",
            core,
        )
        self.assertIn(
            "com.streampay.sdk.Tuple2<Long, Long> resolveTemplateMapping(", admin
        )
        self.assertIn("TypeRef.tuple(List.of(", spec)

    def test_async_variants_exist_for_every_read_path_only(self) -> None:
        core = self.source("CoreOperations.java")
        admin = self.source("AdminOperations.java")
        reads = [f for f in self.spec.functions if not f.mutating]
        self.assertEqual(
            core.count("public CompletableFuture<")
            + admin.count("public CompletableFuture<"),
            len(reads),
        )
        for function in self.spec.functions:
            method = emit_java.camel(function.name)
            body = core if function.contract == "core" else admin
            self.assertIn(f" {method}(", body)
            if function.mutating:
                self.assertNotIn(f" {method}Async(", body)
            else:
                self.assertIn(f" {method}Async(", body)
        self.assertNotIn("createStreamAsync", core)
        self.assertIn("getStreamAsync", core)
        self.assertIn("governorAsync", admin)

    def test_enums_and_unions_are_forward_compatible(self) -> None:
        status = self.source("StreamStatus.java")
        self.assertIn("UNKNOWN(null)", status)
        self.assertIn("fromWire(Object value)", status)
        self.assertIn("wireValue()", status)
        union = self.source("GovernanceAction.java")
        self.assertIn("public sealed interface GovernanceAction", union)
        self.assertIn("record SetFeeBps(long value0)", union)
        self.assertIn("record ExecuteUpgrade()", union)

    def test_error_catalog_matches_shared_taxonomy(self) -> None:
        catalog = self.source("ErrorCatalog.java")
        taxonomy = emit_java._taxonomy()
        for category in taxonomy["categories"]:
            self.assertIn(f'"{category}"', catalog)
        for entry in taxonomy["contractErrors"]:
            self.assertIn(f"map.put({entry['code']}, new ErrorInfo(", catalog)
            self.assertIn(entry["name"], catalog)
            self.assertIn(entry["machineCode"], catalog)
            self.assertIn(entry["hint"].replace('"', '\\"'), catalog)
        for entry in taxonomy["syntheticErrors"]:
            self.assertIn(entry["code"], catalog)
        self.assertIn("UnknownContractError", catalog)
        self.assertIn("contract.unknown", catalog)

    def test_reruns_are_byte_identical(self) -> None:
        rerun = emit_java.outputs(self.spec, self.spec.fingerprint, self.errors)
        self.assertEqual(list(self.files), list(rerun))
        for path in self.files:
            self.assertEqual(self.files[path], rerun[path])

    def test_java_17_baseline_without_preview_features(self) -> None:
        all_sources = "\n".join(self.files.values())
        self.assertNotIn("--enable-preview", all_sources)
        self.assertIn("public record Stream(", all_sources)


if __name__ == "__main__":
    unittest.main()

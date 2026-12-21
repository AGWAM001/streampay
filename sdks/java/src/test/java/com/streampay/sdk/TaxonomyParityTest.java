package com.streampay.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.streampay.sdk.generated.ErrorCatalog;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class TaxonomyParityTest {
    private static Map<String, Object> fixture() throws Exception {
        return Json.parseObject(
                Files.readString(
                        Path.of("../spec", "error-taxonomy.json"),
                        StandardCharsets.UTF_8));
    }

    @Test
    void contractErrorsMatchTheCanonicalFixture() throws Exception {
        Map<String, Object> fixture = fixture();
        @SuppressWarnings("unchecked")
        List<String> categories = (List<String>) fixture.get("categories");
        assertEquals(categories, ErrorCatalog.ERROR_CATEGORIES);
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> entries =
                (List<Map<String, Object>>) fixture.get("contractErrors");
        assertEquals(entries.size(), ErrorCatalog.CONTRACT_ERRORS.size());
        for (Map<String, Object> entry : entries) {
            int code = ((Number) entry.get("code")).intValue();
            ErrorInfo info = ErrorCatalog.CONTRACT_ERRORS.get(code);
            assertEquals(entry.get("name"), info.name(), "name " + code);
            assertEquals(entry.get("machineCode"), info.machineCode(), "machine " + code);
            assertEquals(
                    ErrorCategory.fromWire((String) entry.get("category")),
                    info.category(),
                    "category " + code);
            assertEquals(entry.get("retryable"), info.retryable(), "retryable " + code);
            assertEquals(entry.get("hint"), info.hint(), "hint " + code);
            assertFalse(info.retryable(), "contract errors are never auto-retryable");
            assertTrue(
                    info.category() != ErrorCategory.NETWORK
                            && info.category() != ErrorCategory.RATE_LIMIT,
                    "contract errors are never transport categories");
        }
    }

    @Test
    void syntheticErrorsAndExitCodesMatchTheCanonicalFixture() throws Exception {
        Map<String, Object> fixture = fixture();
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> entries =
                (List<Map<String, Object>>) fixture.get("syntheticErrors");
        assertEquals(entries.size(), ErrorCatalog.SYNTHETIC_ERRORS.size());
        for (Map<String, Object> entry : entries) {
            String code = (String) entry.get("code");
            ErrorInfo info = ErrorCatalog.SYNTHETIC_ERRORS.get(code);
            assertEquals(entry.get("name"), info.name(), "name " + code);
            assertEquals(code, info.machineCode(), "machine " + code);
            assertEquals(
                    ErrorCategory.fromWire((String) entry.get("category")),
                    info.category(),
                    "category " + code);
            assertEquals(entry.get("retryable"), info.retryable(), "retryable " + code);
            assertEquals(entry.get("hint"), info.hint(), "hint " + code);
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> exitCodes =
                (Map<String, Object>) fixture.get("cliExitCodes");
        assertEquals(exitCodes.size(), ErrorCatalog.CLI_EXIT_CODES.size());
        for (Map.Entry<String, Object> entry : exitCodes.entrySet()) {
            assertEquals(
                    ((Number) entry.getValue()).intValue(),
                    ErrorCatalog.CLI_EXIT_CODES.get(entry.getKey()),
                    "exit " + entry.getKey());
        }
    }

    @Test
    void errorClassificationMatchesOtherSdks() {
        StreamPayException contract =
                StreamPayException.fromRpcMessage(
                        FailureKind.SIMULATION, "simulation failed: Error(Contract, #9)");
        assertEquals(ErrorCategory.VALIDATION, contract.category());
        assertEquals("contract.zero_amount", contract.machineCode());
        assertEquals("ZeroAmount", contract.errorName());
        assertFalse(contract.isRetryable());

        StreamPayException unknown =
                StreamPayException.fromRpcMessage(
                        FailureKind.SIMULATION, "Error(Contract, #9999)");
        assertEquals(ErrorCategory.UNKNOWN, unknown.category());
        assertFalse(unknown.isRetryable());

        StreamPayException network =
                StreamPayException.fromRpcMessage(FailureKind.TRANSPORT, "socket closed");
        assertEquals(ErrorCategory.NETWORK, network.category());
        assertTrue(network.isRetryable());

        StreamPayException confirmation =
                StreamPayException.fromSynthetic(
                        "transport.confirmation_timeout",
                        FailureKind.INCLUSION,
                        "timed out",
                        null);
        assertEquals(ErrorCategory.UNKNOWN, confirmation.category());
        assertFalse(confirmation.isRetryable());

        assertEquals(
                "transport.timeout",
                StreamPayException.fromHttpStatus(408, "timer", null).machineCode());
        assertEquals(
                "transport.rate_limited",
                StreamPayException.fromHttpStatus(429, "slow", 1000L).machineCode());
        assertEquals(
                "transport.network",
                StreamPayException.fromHttpStatus(503, "down", null).machineCode());
        assertEquals(
                "unknown",
                StreamPayException.fromHttpStatus(501, "not implemented", null).machineCode());
    }
}

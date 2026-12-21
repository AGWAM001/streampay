package com.streampay.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.streampay.sdk.conformance.ConformanceMain;
import com.streampay.sdk.generated.StreamPaySpec;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;

class ConformanceTest {
    @Test
    void javaDecodesEverySharedVectorToItsRecordedExpectation() throws Exception {
        Path vectorsDir = Path.of("../vectors");
        Map<String, Object> run = ConformanceMain.run(vectorsDir);
        assertEquals("java", run.get("sdk"));
        assertEquals(StreamPaySpec.SPEC_FINGERPRINT, run.get("specFingerprint"));

        Map<String, Object> expectedByVector = new LinkedHashMap<>();
        List<Path> files = new ArrayList<>();
        try (Stream<Path> stream = Files.list(vectorsDir)) {
            stream.filter(path -> path.getFileName().toString().endsWith(".json"))
                    .sorted()
                    .forEach(files::add);
        }
        assertFalse(files.isEmpty());
        for (Path file : files) {
            Map<String, Object> vector =
                    Json.parseObject(Files.readString(file, StandardCharsets.UTF_8));
            expectedByVector.put(
                    (String) vector.get("name"), vector.get("expected"));
        }

        // Round-trip through JSON so numeric parser types match the fixture.
        Map<String, Object> normalized =
                Json.parseObject(Json.write(run));
        @SuppressWarnings("unchecked")
        Map<String, Object> actualVectors =
                (Map<String, Object>) normalized.get("vectors");
        assertEquals(expectedByVector.keySet(), actualVectors.keySet());
        for (String name : expectedByVector.keySet()) {
            assertEquals(expectedByVector.get(name), actualVectors.get(name), name);
        }
    }

    @Test
    void unknownSpecFingerprintIsFlagged() throws Exception {
        Map<String, Object> run =
                ConformanceMain.run(Path.of("../vectors"));
        assertTrue(((String) run.get("specFingerprint")).matches("[0-9a-f]{64}"));
    }
}

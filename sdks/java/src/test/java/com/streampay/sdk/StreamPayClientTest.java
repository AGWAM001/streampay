package com.streampay.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.streampay.sdk.generated.StreamPaySpec;
import com.streampay.sdk.internal.TypeRef;
import com.streampay.sdk.model.Stream;
import com.streampay.sdk.model.StreamPayEvents;
import com.streampay.sdk.model.StreamStatus;
import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;

class StreamPayClientTest {
    private static final String DEPOSIT =
            "340282366920938463463374607431768211";
    private static final String RECIPIENT =
            "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4";

    private static Map<String, Object> fixture() throws Exception {
        return Json.parseObject(
                Files.readString(
                        Path.of("fixtures", "get-stream-active.json"),
                        StandardCharsets.UTF_8));
    }

    private static String fixtureContract(Map<String, Object> fixture) {
        @SuppressWarnings("unchecked")
        Map<String, Object> expected =
                (Map<String, Object>) fixture.get("expected");
        @SuppressWarnings("unchecked")
        Map<String, Object> transaction =
                (Map<String, Object>) expected.get("transaction");
        return (String) transaction.get("contract");
    }

    private static ScVal fixtureResult(Map<String, Object> fixture) {
        return Xdr.decodeScValBase64((String) fixture.get("resultXdr"));
    }

    private static RetryPolicy noRetry() {
        return RetryPolicy.builder()
                .maxAttempts(1)
                .baseDelayMillis(0)
                .maxDelayMillis(0)
                .multiplier(1.0)
                .jitter(RetryPolicy.Jitter.NONE)
                .build();
    }

    @Test
    void syncAndAsyncReadsDecodeTypedStream() throws Exception {
        Map<String, Object> fixture = fixture();
        ScVal result = fixtureResult(fixture);
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(noRetry())
                                .transport(request -> result)
                                .build());

        Stream stream = client.getStream(BigInteger.ONE);
        assertEquals(BigInteger.ONE, stream.id());
        assertEquals(new BigInteger(DEPOSIT), stream.deposit());
        assertEquals(BigInteger.ZERO, stream.withdrawn());
        assertEquals(BigInteger.ZERO, stream.startTime());
        assertEquals(BigInteger.valueOf(1000), stream.endTime());
        assertEquals(RECIPIENT, stream.recipient());
        assertEquals(StreamStatus.Active, stream.status());
        assertFalse(stream.cancelable());
        assertEquals(Boolean.FALSE, stream.useOracle());

        CompletableFuture<Stream> future = client.getStreamAsync(BigInteger.ONE);
        assertEquals(stream, future.get(5, TimeUnit.SECONDS));
    }

    @Test
    void adminClientUsesAdminContractAndAdminOperations() {
        String adminContract =
                "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M";
        String governor = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
        List<InvocationRequest> requests = new CopyOnWriteArrayList<>();
        StreamAdminClient admin =
                new StreamAdminClient(
                        ClientConfig.builder()
                                .adminContractId(adminContract)
                                .retryPolicy(noRetry())
                                .transport(
                                        request -> {
                                            requests.add(request);
                                            return ScVal.address(governor);
                                        })
                                .build());

        assertEquals(governor, admin.governor());
        assertEquals("admin", admin.contract());
        assertEquals(adminContract, requests.get(0).contractId());
        assertEquals("governor", requests.get(0).function());
        assertThrows(
                IllegalArgumentException.class,
                () ->
                        new StreamAdminClient(
                                ClientConfig.builder()
                                        .contractId("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M")
                                        .build()));
    }

    @Test
    void contractErrorIsTypedAndNeverRetried() throws Exception {
        Map<String, Object> fixture = fixture();
        AtomicInteger attempts = new AtomicInteger();
        List<Long> delays = new ArrayList<>();
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(
                                        RetryPolicy.builder()
                                                .maxAttempts(3)
                                                .baseDelayMillis(10)
                                                .maxDelayMillis(100)
                                                .jitter(RetryPolicy.Jitter.NONE)
                                                .build())
                                .sleeper(delays::add)
                                .transport(
                                        request -> {
                                            attempts.incrementAndGet();
                                            return ScVal.error(12);
                                        })
                                .build());

        StreamPayException error =
                assertThrows(
                        StreamPayException.class,
                        () -> client.getStream(BigInteger.ONE));
        assertEquals(12, error.contractCode());
        assertEquals("NotAuthorized", error.errorName());
        assertEquals("contract.not_authorized", error.machineCode());
        assertEquals(ErrorCategory.AUTH, error.category());
        assertFalse(error.isRetryable());
        assertNotNull(error.hint());
        assertEquals(FailureKind.SIMULATION, error.failureKind());
        assertEquals(1, attempts.get());
        assertTrue(delays.isEmpty());
    }

    @Test
    void unknownContractErrorCodeIsForwardCompatible() throws Exception {
        Map<String, Object> fixture = fixture();
        AtomicInteger attempts = new AtomicInteger();
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(noRetry())
                                .transport(
                                        request -> {
                                            attempts.incrementAndGet();
                                            return ScVal.error(9999);
                                        })
                                .build());
        StreamPayException error =
                assertThrows(
                        StreamPayException.class,
                        () -> client.getStream(BigInteger.ONE));
        assertEquals(9999, error.contractCode());
        assertEquals("UnknownContractError", error.errorName());
        assertEquals("contract.unknown", error.machineCode());
        assertEquals(ErrorCategory.UNKNOWN, error.category());
        assertFalse(error.isRetryable());
        assertEquals(1, attempts.get());
    }

    @Test
    void retryableTransportErrorRetriesWithBackoff() throws Exception {
        Map<String, Object> fixture = fixture();
        ScVal result = fixtureResult(fixture);
        AtomicInteger attempts = new AtomicInteger();
        List<Long> delays = new ArrayList<>();
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(
                                        RetryPolicy.builder()
                                                .maxAttempts(3)
                                                .baseDelayMillis(100)
                                                .maxDelayMillis(1_000)
                                                .multiplier(2.0)
                                                .jitter(RetryPolicy.Jitter.NONE)
                                                .build())
                                .sleeper(delays::add)
                                .transport(
                                        request -> {
                                            if (attempts.incrementAndGet() < 3) {
                                                throw StreamPayException.fromSynthetic(
                                                        "transport.network",
                                                        FailureKind.TRANSPORT,
                                                        "connection reset",
                                                        null);
                                            }
                                            return result;
                                        })
                                .build());

        Stream stream = client.getStream(BigInteger.ONE);
        assertEquals(new BigInteger(DEPOSIT), stream.deposit());
        assertEquals(3, attempts.get());
        assertEquals(List.of(100L, 200L), delays);
    }

    @Test
    void rateLimitedRetryHonoursRetryAfter() throws Exception {
        Map<String, Object> fixture = fixture();
        ScVal result = fixtureResult(fixture);
        AtomicInteger attempts = new AtomicInteger();
        List<Long> delays = new ArrayList<>();
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(
                                        RetryPolicy.builder()
                                                .maxAttempts(2)
                                                .baseDelayMillis(10)
                                                .maxDelayMillis(500)
                                                .multiplier(2.0)
                                                .jitter(RetryPolicy.Jitter.NONE)
                                                .build())
                                .sleeper(delays::add)
                                .transport(
                                        request -> {
                                            if (attempts.incrementAndGet() == 1) {
                                                throw StreamPayException.fromSynthetic(
                                                        "transport.rate_limited",
                                                        FailureKind.TRANSPORT,
                                                        "slow down",
                                                        450L,
                                                        null);
                                            }
                                            return result;
                                        })
                                .build());

        client.getStream(BigInteger.ONE);
        assertEquals(2, attempts.get());
        assertEquals(List.of(450L), delays);
    }

    @Test
    void retryableErrorsReachTheAttemptBudgetThenSurface() throws Exception {
        Map<String, Object> fixture = fixture();
        AtomicInteger attempts = new AtomicInteger();
        List<Long> delays = new ArrayList<>();
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(
                                        RetryPolicy.builder()
                                                .maxAttempts(2)
                                                .baseDelayMillis(5)
                                                .maxDelayMillis(50)
                                                .multiplier(1.0)
                                                .jitter(RetryPolicy.Jitter.NONE)
                                                .build())
                                .sleeper(delays::add)
                                .transport(
                                        request -> {
                                            attempts.incrementAndGet();
                                            throw StreamPayException.fromSynthetic(
                                                    "transport.network",
                                                    FailureKind.TRANSPORT,
                                                    "down",
                                                    null);
                                        })
                                .build());

        StreamPayException error =
                assertThrows(
                        StreamPayException.class,
                        () -> client.getStream(BigInteger.ONE));
        assertEquals(2, attempts.get());
        assertEquals(List.of(5L), delays);
        assertEquals(ErrorCategory.NETWORK, error.category());
        assertTrue(error.isRetryable());
        assertEquals("transport.network", error.machineCode());
    }

    @Test
    void secretsNeverAppearInLogsStringsOrErrors() throws Exception {
        Map<String, Object> fixture = fixture();
        String secret = "Bearer super-secret-token-123";
        AtomicInteger attempts = new AtomicInteger();
        AtomicReference<InvocationRequest> lastRequest = new AtomicReference<>();
        ClientConfig config =
                ClientConfig.builder()
                        .contractId(fixtureContract(fixture))
                        .retryPolicy(
                                RetryPolicy.builder()
                                        .maxAttempts(2)
                                        .baseDelayMillis(0)
                                        .maxDelayMillis(0)
                                        .jitter(RetryPolicy.Jitter.NONE)
                                        .build())
                        .sleeper(millis -> {})
                        .header("Authorization", secret)
                        .header("X-Api-Key", "another-secret-key")
                        .transport(
                                request -> {
                                    attempts.incrementAndGet();
                                    lastRequest.set(request);
                                    throw StreamPayException.fromSynthetic(
                                            "transport.network",
                                            FailureKind.TRANSPORT,
                                            "network unavailable",
                                            null);
                                })
                        .build();
        StreamPayClient client = new StreamPayClient(config);

        StreamPayException error =
                assertThrows(
                        StreamPayException.class,
                        () -> client.getStream(BigInteger.ONE));
        assertEquals(2, attempts.get());
        assertEquals(secret, lastRequest.get().headers().get("Authorization"));
        assertFalse(lastRequest.get().toString().contains(secret));
        assertFalse(lastRequest.get().toString().contains("another-secret-key"));
        assertFalse(config.toString().contains(secret));
        assertFalse(client.toString().contains(secret));
        Throwable current = error;
        while (current != null) {
            String message = current.getMessage();
            assertTrue(
                    message == null
                            || (!message.contains(secret)
                                    && !message.contains("another-secret-key")));
            current = current.getCause();
        }
        assertFalse(error.hint().contains(secret));
    }

    @Test
    void sharedClientIsThreadSafeAcrossSyncAndAsyncReads() throws Exception {
        Map<String, Object> fixture = fixture();
        ScVal result = fixtureResult(fixture);
        AtomicInteger calls = new AtomicInteger();
        ExecutorService pool = Executors.newFixedThreadPool(8);
        try {
            StreamPayClient client =
                    new StreamPayClient(
                            ClientConfig.builder()
                                    .contractId(fixtureContract(fixture))
                                    .retryPolicy(noRetry())
                                    .executor(pool)
                                    .transport(
                                            request -> {
                                                calls.incrementAndGet();
                                                return result;
                                            })
                                    .build());
            List<CompletableFuture<Stream>> async = new ArrayList<>();
            for (int index = 0; index < 16; index++) {
                async.add(client.getStreamAsync(BigInteger.ONE));
            }
            List<CompletableFuture<Stream>> sync = new ArrayList<>();
            for (int index = 0; index < 16; index++) {
                sync.add(
                        CompletableFuture.supplyAsync(
                                () -> client.getStream(BigInteger.ONE), pool));
            }
            for (CompletableFuture<Stream> future : async) {
                assertEquals(DEPOSIT, future.get(5, TimeUnit.SECONDS).deposit().toString());
            }
            for (CompletableFuture<Stream> future : sync) {
                assertEquals(DEPOSIT, future.get(5, TimeUnit.SECONDS).deposit().toString());
            }
            assertEquals(32, calls.get());
        } finally {
            pool.shutdownNow();
        }
    }

    @Test
    void i128AmountsRoundTripWithoutPrecisionLoss() throws Exception {
        Map<String, Object> fixture = fixture();
        BigInteger huge = new BigInteger(DEPOSIT);
        BigInteger negative = huge.negate();
        AtomicReference<List<ScVal>> sent = new AtomicReference<>();
        AtomicReference<ScVal> reply = new AtomicReference<>();
        StreamPayClient client =
                new StreamPayClient(
                        ClientConfig.builder()
                                .contractId(fixtureContract(fixture))
                                .retryPolicy(noRetry())
                                .transport(
                                        request -> {
                                            sent.set(request.args());
                                            return reply.get();
                                        })
                                .build());

        reply.set(ScVal.voidValue());
        client.withdraw(BigInteger.ONE, negative);
        assertEquals(ScVal.Kind.U64, sent.get().get(0).kind());
        assertEquals(BigInteger.ONE, sent.get().get(0).asBigInteger());
        assertEquals(ScVal.Kind.I128, sent.get().get(1).kind());
        assertEquals(negative, sent.get().get(1).asBigInteger());

        reply.set(ScVal.i128(huge));
        assertEquals(huge, client.available(BigInteger.ONE));

        reply.set(ScVal.voidValue());
        assertThrows(
                EncodeException.class,
                () -> client.withdraw(BigInteger.ONE, BigInteger.ONE.shiftLeft(127)));
    }

    @Test
    void unknownEnumsDecodeForwardCompatibleAndCannotBeEncoded() {
        StreamStatus status =
                (StreamStatus)
                        Codec.decode(
                                TypeRef.named("StreamStatus"),
                                ScVal.vec(List.of(ScVal.symbol("FutureStatus"))),
                                "status");
        assertEquals(StreamStatus.UNKNOWN, status);
        assertEquals(StreamStatus.UNKNOWN, StreamStatus.fromWire("FutureStatus"));
        assertThrows(
                EncodeException.class,
                () ->
                        Codec.encode(
                                TypeRef.named("StreamStatus"),
                                StreamStatus.UNKNOWN,
                                "status"));
    }

    @Test
    void knownAndUnknownEventsDecodeWithoutCrashing() throws Exception {
        Map<String, Object> batch =
                Json.parseObject(
                        Files.readString(
                                Path.of("../vectors", "batch-withdraw-success.json"),
                                StandardCharsets.UTF_8));
        @SuppressWarnings("unchecked")
        List<String> events = (List<String>) batch.get("eventsXdr");
        StreamPayEvents.StreamPayEvent known = EventDecoder.decodeEvent(events.get(0));
        StreamPayEvents.Withdrawn withdrawn =
                assertInstanceOf(StreamPayEvents.Withdrawn.class, known);
        assertEquals(BigInteger.ONE, withdrawn.streamId());
        assertEquals(BigInteger.valueOf(10_000_000_000L), withdrawn.amount());

        String unknownXdr = encodeUnknownEvent("future_event");
        StreamPayEvents.StreamPayEvent unknown = EventDecoder.decodeEvent(unknownXdr);
        StreamPayEvents.UnknownEvent raw =
                assertInstanceOf(StreamPayEvents.UnknownEvent.class, unknown);
        assertEquals("future_event", raw.topic());
        assertEquals(1, raw.eventType());
        assertEquals("<none>", raw.contractId());
        assertTrue(raw.topics().get(0).kind() == ScVal.Kind.SYMBOL);

        List<StreamPayEvents.StreamPayEvent> filtered =
                EventDecoder.decodeEvents(events, fixtureContract(fixture()));
        assertTrue(filtered.stream().anyMatch(item -> item instanceof StreamPayEvents.Withdrawn));
        assertTrue(EventDecoder.decodeEvents(events, "COTHER").isEmpty());
    }

    private static String encodeUnknownEvent(String topic) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeInt32(out, 0); // ext
        writeInt32(out, 0); // no contract
        writeInt32(out, 1); // contract event
        writeInt32(out, 0); // body arm
        writeInt32(out, 1); // one topic (event name)
        out.writeBytes(Xdr.encodeScVal(ScVal.symbol(topic)));
        out.writeBytes(
                Xdr.encodeScVal(
                        ScVal.map(
                                List.of(
                                        Map.entry(
                                                ScVal.symbol("value"),
                                                ScVal.u64(BigInteger.ONE))))));
        return Base64.getEncoder().encodeToString(out.toByteArray());
    }

    private static void writeInt32(ByteArrayOutputStream out, int value) {
        out.write((value >>> 24) & 0xff);
        out.write((value >>> 16) & 0xff);
        out.write((value >>> 8) & 0xff);
        out.write(value & 0xff);
    }

    @Test
    void specMetadataMatchesFingerprintShape() {
        assertEquals(64, StreamPaySpec.SPEC_FINGERPRINT.length());
        assertTrue(StreamPaySpec.CORE_FUNCTIONS.containsKey("get_stream"));
        assertTrue(StreamPaySpec.ADMIN_FUNCTIONS.containsKey("governor"));
        assertFalse(StreamPaySpec.CORE_FUNCTIONS.containsKey("governor"));
        assertEquals(71, StreamPaySpec.EVENTS_BY_TOPIC.size());
    }
}

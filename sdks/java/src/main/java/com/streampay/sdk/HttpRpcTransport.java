package com.streampay.sdk;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpTimeoutException;
import java.time.Duration;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Default transport: simulates one contract invocation through Soroban RPC
 * JSON-RPC using {@link java.net.http.HttpClient}. No runtime dependencies.
 *
 * Never logs request headers or signing material.
 */
public final class HttpRpcTransport implements ReadTransport {
    /** ed25519 all-zero account: a syntactically valid simulation source. */
    private static final String DUMMY_SOURCE =
            "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

    private final URI endpoint;
    private final Duration timeout;
    private final HttpClient client;
    private final AtomicLong nextId = new AtomicLong();

    public HttpRpcTransport(String rpcUrl, Duration timeout) {
        this.endpoint = URI.create(rpcUrl);
        this.timeout = timeout;
        this.client =
                HttpClient.newBuilder()
                        .connectTimeout(timeout)
                        .followRedirects(HttpClient.Redirect.NORMAL)
                        .build();
    }

    @Override
    public ScVal simulate(InvocationRequest request) {
        String envelope =
                Xdr.buildInvokeEnvelope(
                        DUMMY_SOURCE,
                        request.contractId(),
                        request.function(),
                        request.args(),
                        100L,
                        0L);
        Map<String, Object> params = new LinkedHashMap<>();
        params.put("transaction", envelope);
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("jsonrpc", "2.0");
        body.put("id", nextId.incrementAndGet());
        body.put("method", "simulateTransaction");
        body.put("params", params);

        HttpRequest.Builder builder =
                HttpRequest.newBuilder(endpoint)
                        .timeout(timeout)
                        .header("Content-Type", "application/json")
                        .header("Accept", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(Json.writeCompact(body)));
        for (Map.Entry<String, String> header : request.headers().entrySet()) {
            builder.header(header.getKey(), header.getValue());
        }

        HttpResponse<String> response;
        try {
            response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        } catch (HttpTimeoutException error) {
            throw StreamPayException.fromSynthetic(
                    "transport.timeout",
                    FailureKind.TRANSPORT,
                    "request timed out",
                    error);
        } catch (IOException error) {
            throw StreamPayException.fromSynthetic(
                    "transport.network",
                    FailureKind.TRANSPORT,
                    error.getClass().getSimpleName(),
                    error);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw StreamPayException.fromSynthetic(
                    "transport.network",
                    FailureKind.TRANSPORT,
                    "request interrupted",
                    error);
        }

        int status = response.statusCode();
        Long retryAfter = parseRetryAfter(response);
        if (status < 200 || status >= 300) {
            throw StreamPayException.fromHttpStatus(status, "HTTP " + status, retryAfter);
        }

        Map<String, Object> payload;
        try {
            payload = Json.parseObject(response.body());
        } catch (JsonException error) {
            throw StreamPayException.fromSynthetic(
                    "unknown",
                    FailureKind.TRANSPORT,
                    "malformed RPC JSON",
                    error);
        }
        Object rpcError = payload.get("error");
        if (rpcError != null) {
            String message = rpcMessage(rpcError);
            throw StreamPayException.fromRpcMessage(FailureKind.TRANSPORT, message);
        }
        Object rawResult = payload.get("result");
        if (!(rawResult instanceof Map<?, ?>)) {
            throw StreamPayException.fromSynthetic(
                    "unknown", FailureKind.TRANSPORT, "malformed RPC response", null);
        }
        @SuppressWarnings("unchecked")
        Map<String, Object> result = (Map<String, Object>) rawResult;
        Object simulationError = result.get("error");
        if (simulationError != null) {
            throw StreamPayException.fromRpcMessage(
                    FailureKind.SIMULATION, rpcMessage(simulationError));
        }
        Object rawResults = result.get("results");
        if (rawResults instanceof List<?> && !((List<?>) rawResults).isEmpty()) {
            Object first = ((List<?>) rawResults).get(0);
            if (first instanceof Map<?, ?>) {
                Object xdr = ((Map<?, ?>) first).get("xdr");
                if (xdr instanceof String) {
                    try {
                        return Xdr.decodeScValBase64((String) xdr);
                    } catch (XdrException error) {
                        throw StreamPayException.fromSynthetic(
                                "unknown",
                                FailureKind.DECODE,
                                error.getMessage(),
                                error);
                    }
                }
            }
        }
        throw StreamPayException.fromSynthetic(
                "unknown",
                FailureKind.SIMULATION,
                "simulation returned no value",
                null);
    }

    private static String rpcMessage(Object error) {
        if (error instanceof String) {
            return (String) error;
        }
        if (error instanceof Map<?, ?>) {
            Object message = ((Map<?, ?>) error).get("message");
            if (message instanceof String) {
                return (String) message;
            }
            return Json.writeCompact(error);
        }
        return String.valueOf(error);
    }

    private static Long parseRetryAfter(HttpResponse<?> response) {
        String header = response.headers().firstValue("Retry-After").orElse(null);
        if (header == null || header.isBlank()) {
            return null;
        }
        try {
            long seconds = Long.parseLong(header.trim());
            return Math.max(0L, seconds) * 1000L;
        } catch (NumberFormatException ignored) {
            try {
                ZonedDateTime when =
                        ZonedDateTime.parse(
                                header.trim(), DateTimeFormatter.RFC_1123_DATE_TIME);
                long millis =
                        Duration.between(ZonedDateTime.now(), when).toMillis();
                return Math.max(0L, millis);
            } catch (DateTimeParseException error) {
                return null;
            }
        }
    }
}

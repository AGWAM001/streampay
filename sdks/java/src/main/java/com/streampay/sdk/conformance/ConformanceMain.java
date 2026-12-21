package com.streampay.sdk.conformance;

import com.streampay.sdk.Json;
import com.streampay.sdk.ScVal;
import com.streampay.sdk.Xdr;
import com.streampay.sdk.XdrException;
import com.streampay.sdk.generated.ErrorCatalog;
import com.streampay.sdk.generated.StreamPaySpec;
import com.streampay.sdk.internal.EventDef;
import com.streampay.sdk.internal.FieldDef;
import com.streampay.sdk.internal.FunctionDef;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

/**
 * Java runner for the shared conformance vectors. Prints the same canonical
 * JSON shape as the TypeScript, Rust and Python runners.
 */
public final class ConformanceMain {
    private ConformanceMain() {}

    public static void main(String[] args) {
        Path directory =
                args.length > 0 ? Path.of(args[0]) : Path.of("sdks", "vectors");
        Map<String, Object> output = run(directory);
        System.out.println(Json.write(output));
    }

    public static Map<String, Object> run(Path directory) {
        Map<String, FunctionDef> functions = new LinkedHashMap<>();
        functions.putAll(StreamPaySpec.CORE_FUNCTIONS);
        functions.putAll(StreamPaySpec.ADMIN_FUNCTIONS);
        Map<String, Object> vectors = new LinkedHashMap<>();
        List<Path> paths = new ArrayList<>();
        try (Stream<Path> stream = Files.list(directory)) {
            stream.filter(path -> path.getFileName().toString().endsWith(".json"))
                    .sorted(Comparator.comparing(path -> path.getFileName().toString()))
                    .forEach(paths::add);
        } catch (IOException error) {
            throw new IllegalStateException(
                    "cannot list vectors directory " + directory, error);
        }
        for (Path path : paths) {
            Map<String, Object> vector;
            try {
                vector =
                        Json.parseObject(Files.readString(path, StandardCharsets.UTF_8));
            } catch (IOException error) {
                throw new IllegalStateException("cannot read " + path, error);
            }
            String name = requireString(vector, "name");
            vectors.put(name, decodeVector(vector, functions));
        }
        Map<String, Object> output = new LinkedHashMap<>();
        output.put("sdk", "java");
        output.put("specFingerprint", StreamPaySpec.SPEC_FINGERPRINT);
        output.put("vectors", vectors);
        return output;
    }

    private static Map<String, Object> decodeVector(
            Map<String, Object> vector, Map<String, FunctionDef> functions) {
        Xdr.Invocation invocation =
                Xdr.decodeEnvelopeBase64(
                        requireString(vector, "transactionEnvelopeXdr"));
        FunctionDef function = functions.get(invocation.function());
        if (function == null) {
            throw new XdrException(
                    "function " + invocation.function() + " is not in the spec");
        }
        if (invocation.args().size() != function.args().size()) {
            throw new XdrException(
                    invocation.function() + " has " + invocation.args().size()
                            + " arguments, the spec declares " + function.args().size());
        }
        Map<String, Object> args = new LinkedHashMap<>();
        for (int index = 0; index < function.args().size(); index++) {
            args.put(
                    function.args().get(index).wireName(),
                    canonical(invocation.args().get(index)));
        }

        ScVal resultValue =
                Xdr.decodeScValBase64(requireString(vector, "resultXdr"));
        Map<String, Object> result = new LinkedHashMap<>();
        if (resultValue.kind() == ScVal.Kind.ERROR) {
            int code = (int) resultValue.asLong();
            String name = ErrorCatalog.contractErrorName(code);
            Map<String, Object> error = new LinkedHashMap<>();
            error.put("name", name == null ? "UnknownStreamError" : name);
            error.put("code", code);
            result.put("error", error);
        } else {
            result.put("ok", canonical(resultValue));
        }

        List<Map<String, Object>> events = new ArrayList<>();
        Object rawEvents = vector.get("eventsXdr");
        if (!(rawEvents instanceof List<?>)) {
            throw new XdrException("vector has no eventsXdr list");
        }
        for (Object rawEvent : (List<?>) rawEvents) {
            if (!(rawEvent instanceof String)) {
                throw new XdrException("event XDR must be a string");
            }
            Xdr.ContractEvent event =
                    Xdr.decodeContractEventBase64((String) rawEvent);
            EventDef eventDef = StreamPaySpec.EVENTS_BY_TOPIC.get(event.name());
            if (eventDef == null) {
                throw new XdrException(
                        "event " + event.name() + " is not in the spec");
            }
            if (event.topics().size() != eventDef.topicFields().size()) {
                throw new XdrException(
                        "event " + event.name() + " has " + event.topics().size()
                                + " topics, the spec declares "
                                + eventDef.topicFields().size());
            }
            Map<String, Object> topics = new LinkedHashMap<>();
            for (int index = 0; index < eventDef.topicFields().size(); index++) {
                FieldDef field = eventDef.topicFields().get(index);
                topics.put(field.wireName(), canonical(event.topics().get(index)));
            }
            Map<String, Object> data = new LinkedHashMap<>();
            for (Map.Entry<String, ScVal> entry : event.data().entrySet()) {
                data.put(entry.getKey(), canonical(entry.getValue()));
            }
            Map<String, Object> canonicalEvent = new LinkedHashMap<>();
            canonicalEvent.put("contract", event.contract());
            canonicalEvent.put("name", eventDef.name());
            canonicalEvent.put("topics", topics);
            canonicalEvent.put("data", data);
            events.add(canonicalEvent);
        }

        Map<String, Object> transaction = new LinkedHashMap<>();
        transaction.put("contract", invocation.contract());
        transaction.put("function", invocation.function());
        transaction.put("args", args);
        transaction.put("source", invocation.source());
        transaction.put("fee", Long.toString(invocation.fee()));
        transaction.put("sequence", Long.toString(invocation.sequence()));
        transaction.put("signatures", invocation.signatures());

        Map<String, Object> decoded = new LinkedHashMap<>();
        decoded.put("transaction", transaction);
        decoded.put("result", result);
        decoded.put("events", events);
        return decoded;
    }

    private static Object canonical(ScVal value) {
        switch (value.kind()) {
            case VOID:
                return null;
            case BOOL:
                return value.value();
            case U32:
            case I32:
            case U64:
            case I64:
            case U128:
            case I128:
                return value.asBigInteger().toString();
            case STRING:
            case SYMBOL:
            case ADDRESS:
                return value.value();
            case BYTES:
                return hex((byte[]) value.value());
            case VEC: {
                List<ScVal> items = value.asVec();
                if (items.size() == 1 && items.get(0).kind() == ScVal.Kind.SYMBOL) {
                    return items.get(0).value();
                }
                List<Object> result = new ArrayList<>();
                for (ScVal item : items) {
                    result.add(canonical(item));
                }
                return result;
            }
            case MAP: {
                Map<String, Object> result = new LinkedHashMap<>();
                for (Map.Entry<ScVal, ScVal> entry : value.asMap()) {
                    ScVal key = entry.getKey();
                    if (key.kind() != ScVal.Kind.SYMBOL
                            && key.kind() != ScVal.Kind.STRING) {
                        throw new XdrException(
                                "map keys must be symbols, got " + key.kind());
                    }
                    result.put((String) key.value(), canonical(entry.getValue()));
                }
                return result;
            }
            default:
                throw new XdrException(
                        "unsupported canonical ScVal kind " + value.kind());
        }
    }

    private static String hex(byte[] raw) {
        StringBuilder builder = new StringBuilder(raw.length * 2);
        for (byte item : raw) {
            builder.append(String.format("%02x", item & 0xff));
        }
        return builder.toString();
    }

    private static String requireString(Map<String, Object> map, String key) {
        Object value = map.get(key);
        if (!(value instanceof String)) {
            throw new XdrException("vector field " + key + " must be a string");
        }
        return (String) value;
    }
}

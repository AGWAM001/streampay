package com.streampay.sdk;

import com.streampay.sdk.generated.ErrorCatalog;
import com.streampay.sdk.generated.StreamPaySpec;
import com.streampay.sdk.internal.EnumDef;
import com.streampay.sdk.internal.EventDef;
import com.streampay.sdk.internal.FieldDef;
import com.streampay.sdk.internal.StructDef;
import com.streampay.sdk.internal.TypeRef;
import com.streampay.sdk.internal.UnionCaseDef;
import com.streampay.sdk.internal.UnionDef;
import java.lang.reflect.Constructor;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.RecordComponent;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Runtime conversion between contract ScVals and generated Java values.
 *
 * Integers wider than 32 bits use {@link BigInteger}; option values are null;
 * vec values are immutable lists; unit-enum unknown tags decode to the
 * generated {@code UNKNOWN} constant; structs ignore unknown extra map fields.
 */
public final class Codec {
    private static final String MODEL_PACKAGE = "com.streampay.sdk.model.";
    private static final BigInteger U64_MAX =
            BigInteger.ONE.shiftLeft(64).subtract(BigInteger.ONE);
    private static final BigInteger U128_MAX =
            BigInteger.ONE.shiftLeft(128).subtract(BigInteger.ONE);
    private static final BigInteger I128_MIN = BigInteger.ONE.shiftLeft(127).negate();
    private static final BigInteger I128_MAX =
            BigInteger.ONE.shiftLeft(127).subtract(BigInteger.ONE);
    private static final ConcurrentHashMap<String, Class<?>> CLASS_CACHE =
            new ConcurrentHashMap<>();

    private Codec() {}

    public static List<ScVal> encodeArgs(List<FieldDef> args, Object[] values) {
        if (values == null || values.length != args.size()) {
            throw new EncodeException(
                    "expected " + args.size() + " arguments, got "
                            + (values == null ? 0 : values.length));
        }
        List<ScVal> result = new ArrayList<>();
        for (int index = 0; index < args.size(); index++) {
            FieldDef field = args.get(index);
            result.add(encode(field.type(), values[index], field.wireName()));
        }
        return result;
    }

    public static Object decodeReturn(TypeRef type, ScVal value, String context) {
        return decode(type, value, context);
    }

    public static ScVal encode(TypeRef type, Object value, String context) {
        switch (type.kind()) {
            case "primitive":
                return encodePrimitive(type.name(), value, context);
            case "named":
                return encodeNamed(type.name(), value, context);
            case "vec": {
                if (!(value instanceof Iterable<?>)) {
                    throw new EncodeException(context + ": expected a list");
                }
                List<ScVal> items = new ArrayList<>();
                for (Object item : (Iterable<?>) value) {
                    items.add(encode(type.item(), item, context));
                }
                return ScVal.vec(items);
            }
            case "option":
                if (value == null) {
                    return ScVal.voidValue();
                }
                return encode(type.item(), value, context);
            case "tuple": {
                List<Object> parts = tupleParts(value, context);
                if (parts.size() != type.items().size()) {
                    throw new EncodeException(
                            context
                                    + ": expected tuple of "
                                    + type.items().size()
                                    + ", got "
                                    + parts.size());
                }
                List<ScVal> items = new ArrayList<>();
                for (int index = 0; index < parts.size(); index++) {
                    items.add(
                            encode(
                                    type.items().get(index),
                                    parts.get(index),
                                    context + "[" + index + "]"));
                }
                return ScVal.vec(items);
            }
            case "result": {
                if (!(value instanceof ContractResult<?>)) {
                    throw new EncodeException(context + ": expected ContractResult");
                }
                ContractResult<?> result = (ContractResult<?>) value;
                if (!result.success()) {
                    return ScVal.error(result.errorCode());
                }
                return encode(type.ok(), result.value(), context);
            }
            default:
                throw new EncodeException(
                        context + ": unsupported type kind " + type.kind());
        }
    }

    public static Object decode(TypeRef type, ScVal value, String context) {
        if (value == null) {
            throw new DecodeException(context + ": missing value");
        }
        switch (type.kind()) {
            case "primitive":
                return decodePrimitive(type.name(), value, context);
            case "named":
                return decodeNamed(type.name(), value, context);
            case "vec": {
                if (value.kind() != ScVal.Kind.VEC) {
                    throw new DecodeException(
                            context + ": expected vec, got " + value.kind());
                }
                List<ScVal> raw = value.asVec();
                List<Object> items = new ArrayList<>();
                for (int index = 0; index < raw.size(); index++) {
                    items.add(decode(type.item(), raw.get(index), context + "[" + index + "]"));
                }
                return java.util.Collections.unmodifiableList(items);
            }
            case "option":
                if (value.kind() == ScVal.Kind.VOID) {
                    return null;
                }
                return decode(type.item(), value, context);
            case "tuple": {
                if (value.kind() != ScVal.Kind.VEC
                        || value.asVec().size() != type.items().size()) {
                    throw new DecodeException(
                            context
                                    + ": expected tuple of "
                                    + type.items().size()
                                    + ", got "
                                    + value.kind());
                }
                List<ScVal> raw = value.asVec();
                List<Object> parts = new ArrayList<>();
                for (int index = 0; index < raw.size(); index++) {
                    parts.add(
                            decode(
                                    type.items().get(index),
                                    raw.get(index),
                                    context + "[" + index + "]"));
                }
                return switch (parts.size()) {
                    case 2 -> new Tuple2<>(parts.get(0), parts.get(1));
                    case 3 -> new Tuple3<>(parts.get(0), parts.get(1), parts.get(2));
                    case 4 ->
                            new Tuple4<>(
                                    parts.get(0), parts.get(1), parts.get(2), parts.get(3));
                    default ->
                            throw new DecodeException(
                                    context + ": unsupported tuple arity " + parts.size());
                };
            }
            case "result": {
                if (value.kind() == ScVal.Kind.ERROR) {
                    int code = (int) value.asLong();
                    String name = ErrorCatalog.contractErrorName(code);
                    return ContractResult.error(
                            code, name == null ? "UnknownStreamError" : name);
                }
                return ContractResult.ok(decode(type.ok(), value, context));
            }
            default:
                throw new DecodeException(
                        context + ": unsupported type kind " + type.kind());
        }
    }

    private static List<Object> tupleParts(Object value, String context) {
        if (value instanceof Tuple2<?, ?> tuple) {
            return java.util.Arrays.asList(tuple.first(), tuple.second());
        }
        if (value instanceof Tuple3<?, ?, ?> tuple) {
            return java.util.Arrays.asList(tuple.first(), tuple.second(), tuple.third());
        }
        if (value instanceof Tuple4<?, ?, ?, ?> tuple) {
            return java.util.Arrays.asList(
                    tuple.first(), tuple.second(), tuple.third(), tuple.fourth());
        }
        throw new EncodeException(context + ": expected a Tuple2/Tuple3/Tuple4 value");
    }

    private static ScVal encodePrimitive(String name, Object value, String context) {
        switch (name) {
            case "bool":
                if (!(value instanceof Boolean)) {
                    throw new EncodeException(context + ": expected boolean");
                }
                return ScVal.bool((Boolean) value);
            case "u32": {
                BigInteger number = toBigInteger(value, context);
                if (number.signum() < 0 || number.compareTo(BigInteger.valueOf(0xffffffffL)) > 0) {
                    throw new EncodeException(context + ": u32 out of range");
                }
                return ScVal.u32(number.longValue());
            }
            case "i32": {
                BigInteger number = toBigInteger(value, context);
                if (number.compareTo(BigInteger.valueOf(Integer.MIN_VALUE)) < 0
                        || number.compareTo(BigInteger.valueOf(Integer.MAX_VALUE)) > 0) {
                    throw new EncodeException(context + ": i32 out of range");
                }
                return ScVal.i32(number.longValue());
            }
            case "u64":
                return ScVal.u64(range(value, BigInteger.ZERO, U64_MAX, context, "u64"));
            case "i128":
                return ScVal.i128(range(value, I128_MIN, I128_MAX, context, "i128"));
            case "u128":
                return ScVal.u128(range(value, BigInteger.ZERO, U128_MAX, context, "u128"));
            case "address": {
                if (!(value instanceof String)) {
                    throw new EncodeException(context + ": expected address string");
                }
                try {
                    Xdr.validateAddress((String) value);
                } catch (XdrException error) {
                    throw new EncodeException(context + ": " + error.getMessage(), error);
                }
                return ScVal.address((String) value);
            }
            case "string":
                if (!(value instanceof String)) {
                    throw new EncodeException(context + ": expected string");
                }
                return ScVal.string((String) value);
            case "symbol":
                if (!(value instanceof String)) {
                    throw new EncodeException(context + ": expected symbol string");
                }
                validateSymbol((String) value, context);
                return ScVal.symbol((String) value);
            case "bytes32":
                return fixedBytes(value, 32, context, "bytes32");
            case "bytes64":
                return fixedBytes(value, 64, context, "bytes64");
            case "void":
                return ScVal.voidValue();
            case "timepoint":
                return ScVal.timepoint(range(value, BigInteger.ZERO, U64_MAX, context, "timepoint"));
            case "duration":
                return ScVal.duration(range(value, BigInteger.ZERO, U64_MAX, context, "duration"));
            default:
                throw new EncodeException(context + ": unsupported primitive " + name);
        }
    }

    private static ScVal fixedBytes(Object value, int width, String context, String name) {
        if (!(value instanceof byte[])) {
            throw new EncodeException(context + ": expected byte[] for " + name);
        }
        byte[] raw = (byte[]) value;
        if (raw.length != width) {
            throw new EncodeException(
                    context + ": " + name + " requires " + width + " bytes, got " + raw.length);
        }
        return ScVal.bytes(raw);
    }

    private static void validateSymbol(String symbol, String context) {
        if (symbol == null || symbol.isEmpty() || symbol.length() > 32) {
            throw new EncodeException(
                    context + ": symbol must be 1-32 ASCII letters, digits, or underscores");
        }
        for (int index = 0; index < symbol.length(); index++) {
            char character = symbol.charAt(index);
            boolean valid =
                    (character >= 'A' && character <= 'Z')
                            || (character >= 'a' && character <= 'z')
                            || (character >= '0' && character <= '9')
                            || character == '_';
            if (!valid) {
                throw new EncodeException(
                        context + ": symbol must be 1-32 ASCII letters, digits, or underscores");
            }
        }
    }

    private static BigInteger toBigInteger(Object value, String context) {
        if (value instanceof BigInteger) {
            return (BigInteger) value;
        }
        if (value instanceof Byte
                || value instanceof Short
                || value instanceof Integer
                || value instanceof Long) {
            return BigInteger.valueOf(((Number) value).longValue());
        }
        if (value instanceof String) {
            try {
                return new BigInteger((String) value);
            } catch (NumberFormatException error) {
                throw new EncodeException(context + ": invalid decimal integer", error);
            }
        }
        throw new EncodeException(context + ": expected an integer or decimal string");
    }

    private static BigInteger range(
            Object value, BigInteger minimum, BigInteger maximum, String context, String type) {
        BigInteger number = toBigInteger(value, context);
        if (number.compareTo(minimum) < 0 || number.compareTo(maximum) > 0) {
            throw new EncodeException(context + ": " + type + " out of range");
        }
        return number;
    }

    private static Object decodePrimitive(String name, ScVal value, String context) {
        switch (name) {
            case "bool":
                expect(value, ScVal.Kind.BOOL, context, "bool");
                return value.value();
            case "u32":
                expect(value, ScVal.Kind.U32, context, "u32");
                return value.asLong();
            case "i32":
                expect(value, ScVal.Kind.I32, context, "i32");
                return value.asLong();
            case "u64":
                expect(value, ScVal.Kind.U64, context, "u64");
                return value.asBigInteger();
            case "i128":
                expect(value, ScVal.Kind.I128, context, "i128");
                return value.asBigInteger();
            case "u128":
                expect(value, ScVal.Kind.U128, context, "u128");
                return value.asBigInteger();
            case "address":
                expect(value, ScVal.Kind.ADDRESS, context, "address");
                return value.value();
            case "string":
                expect(value, ScVal.Kind.STRING, context, "string");
                return value.value();
            case "symbol":
                expect(value, ScVal.Kind.SYMBOL, context, "symbol");
                return value.value();
            case "bytes32":
                return decodeBytes(value, 32, context, "bytes32");
            case "bytes64":
                return decodeBytes(value, 64, context, "bytes64");
            case "void":
                expect(value, ScVal.Kind.VOID, context, "void");
                return null;
            case "timepoint":
                expect(value, ScVal.Kind.TIMEPOINT, context, "timepoint");
                return value.asBigInteger();
            case "duration":
                expect(value, ScVal.Kind.DURATION, context, "duration");
                return value.asBigInteger();
            default:
                throw new DecodeException(context + ": unsupported primitive " + name);
        }
    }

    private static byte[] decodeBytes(ScVal value, int width, String context, String name) {
        expect(value, ScVal.Kind.BYTES, context, name);
        byte[] raw = (byte[]) value.value();
        if (raw.length != width) {
            throw new DecodeException(
                    context + ": " + name + " requires " + width + " bytes, got " + raw.length);
        }
        return raw.clone();
    }

    private static void expect(ScVal value, ScVal.Kind expected, String context, String type) {
        if (value.kind() != expected) {
            throw new DecodeException(
                    context + ": expected " + type + ", got " + value.kind());
        }
    }

    private static ScVal encodeNamed(String name, Object value, String context) {
        EnumDef enumDef = StreamPaySpec.ENUMS.get(name);
        if (enumDef != null) {
            return encodeEnum(enumDef, value, context);
        }
        StructDef structDef = StreamPaySpec.STRUCTS.get(name);
        if (structDef != null) {
            return encodeStruct(structDef, value, context);
        }
        UnionDef unionDef = StreamPaySpec.UNIONS.get(name);
        if (unionDef != null) {
            return encodeUnion(unionDef, value, context);
        }
        throw new EncodeException(context + ": unknown named type " + name);
    }

    private static Object decodeNamed(String name, ScVal value, String context) {
        EnumDef enumDef = StreamPaySpec.ENUMS.get(name);
        if (enumDef != null) {
            return decodeEnum(enumDef, value, context);
        }
        StructDef structDef = StreamPaySpec.STRUCTS.get(name);
        if (structDef != null) {
            return decodeStruct(structDef, value, context);
        }
        UnionDef unionDef = StreamPaySpec.UNIONS.get(name);
        if (unionDef != null) {
            return decodeUnion(unionDef, value, context);
        }
        throw new DecodeException(context + ": unknown named type " + name);
    }

    private static ScVal encodeEnum(EnumDef def, Object value, String context) {
        Class<?> enumClass = modelClass(def.name());
        if (value == null || !enumClass.isInstance(value)) {
            throw new EncodeException(context + ": expected " + def.name());
        }
        Object wire;
        try {
            Method accessor = enumClass.getMethod("wireValue");
            wire = accessor.invoke(value);
        } catch (ReflectiveOperationException error) {
            throw new EncodeException(context + ": cannot read enum value", error);
        }
        if (wire == null) {
            throw new EncodeException(context + ": unknown enum variant cannot be encoded");
        }
        if ("u32".equals(def.encoding())) {
            return ScVal.u32(((Number) wire).longValue());
        }
        return ScVal.vec(List.of(ScVal.symbol((String) wire)));
    }

    private static Object decodeEnum(EnumDef def, ScVal value, String context) {
        Object wire;
        if ("u32".equals(def.encoding())) {
            if (value.kind() != ScVal.Kind.U32) {
                throw new DecodeException(
                        context + ": expected u32 for " + def.name() + ", got " + value.kind());
            }
            wire = value.value();
        } else {
            ScVal tag = value;
            if (tag.kind() == ScVal.Kind.VEC) {
                List<ScVal> items = tag.asVec();
                if (items.size() != 1) {
                    throw new DecodeException(
                            context + ": expected one symbol for " + def.name());
                }
                tag = items.get(0);
            }
            if (tag.kind() != ScVal.Kind.SYMBOL) {
                throw new DecodeException(
                        context + ": expected a symbol for " + def.name() + ", got " + tag.kind());
            }
            wire = tag.value();
        }
        try {
            Method fromWire = modelClass(def.name()).getMethod("fromWire", Object.class);
            return fromWire.invoke(null, wire);
        } catch (ReflectiveOperationException error) {
            throw new DecodeException(context + ": cannot decode enum " + def.name(), error);
        }
    }

    private static ScVal encodeStruct(StructDef def, Object value, String context) {
        Class<?> recordClass = modelClass(def.name());
        if (value == null || !recordClass.isInstance(value)) {
            throw new EncodeException(context + ": expected " + def.name());
        }
        Map<String, RecordComponent> components = new LinkedHashMap<>();
        for (RecordComponent component : recordClass.getRecordComponents()) {
            components.put(component.getName(), component);
        }
        List<Map.Entry<ScVal, ScVal>> entries = new ArrayList<>();
        for (FieldDef field : def.fields()) {
            RecordComponent component = components.get(field.javaName());
            if (component == null) {
                throw new EncodeException(
                        context + ": missing record component " + field.javaName());
            }
            Object fieldValue;
            try {
                fieldValue = component.getAccessor().invoke(value);
            } catch (ReflectiveOperationException error) {
                throw new EncodeException(context + ": cannot read " + field.javaName(), error);
            }
            entries.add(
                    Map.entry(
                            ScVal.symbol(field.wireName()),
                            encode(
                                    field.type(),
                                    fieldValue,
                                    context + "." + field.wireName())));
        }
        entries.sort((left, right) -> ScVal.compare(left.getKey(), right.getKey()));
        return ScVal.map(entries);
    }

    private static Object decodeStruct(StructDef def, ScVal value, String context) {
        if (value.kind() != ScVal.Kind.MAP) {
            throw new DecodeException(
                    context + ": expected map for " + def.name() + ", got " + value.kind());
        }
        Map<String, ScVal> fields = new LinkedHashMap<>();
        for (Map.Entry<ScVal, ScVal> entry : value.asMap()) {
            if (entry.getKey().kind() != ScVal.Kind.SYMBOL) {
                throw new DecodeException(context + ": struct map keys must be symbols");
            }
            String key = (String) entry.getKey().value();
            if (fields.containsKey(key)) {
                throw new DecodeException(context + ": duplicate field " + key);
            }
            fields.put(key, entry.getValue());
        }
        Object[] values = new Object[def.fields().size()];
        for (int index = 0; index < def.fields().size(); index++) {
            FieldDef field = def.fields().get(index);
            ScVal raw = fields.get(field.wireName());
            if (raw == null) {
                if ("option".equals(field.type().kind())) {
                    values[index] = null;
                    continue;
                }
                throw new DecodeException(
                        context + ": missing field " + field.wireName());
            }
            values[index] =
                    decode(field.type(), raw, context + "." + field.wireName());
        }
        return constructRecord(modelClass(def.name()), values, context);
    }

    private static ScVal encodeUnion(UnionDef def, Object value, String context) {
        if (value == null) {
            throw new EncodeException(context + ": expected " + def.name());
        }
        Class<?> valueClass = value.getClass();
        Class<?> enclosing = valueClass.getEnclosingClass();
        if (enclosing == null || !enclosing.getSimpleName().equals(def.name())) {
            throw new EncodeException(context + ": expected a " + def.name() + " case");
        }
        String caseName = valueClass.getSimpleName();
        UnionCaseDef caseDef = null;
        for (UnionCaseDef candidate : def.cases()) {
            if (candidate.name().equals(caseName)) {
                caseDef = candidate;
                break;
            }
        }
        if (caseDef == null) {
            throw new EncodeException(
                    context + ": unknown " + def.name() + " variant " + caseName);
        }
        List<ScVal> items = new ArrayList<>();
        items.add(ScVal.symbol(caseName));
        RecordComponent[] components = valueClass.getRecordComponents();
        if (components.length != caseDef.types().size()) {
            throw new EncodeException(
                    context + ": " + def.name() + "." + caseName + " payload arity mismatch");
        }
        for (int index = 0; index < components.length; index++) {
            Object payload;
            try {
                payload = components[index].getAccessor().invoke(value);
            } catch (ReflectiveOperationException error) {
                throw new EncodeException(
                        context + ": cannot read " + def.name() + "." + caseName, error);
            }
            items.add(
                    encode(
                            caseDef.types().get(index),
                            payload,
                            context + "." + caseName + "[" + index + "]"));
        }
        return ScVal.vec(items);
    }

    private static Object decodeUnion(UnionDef def, ScVal value, String context) {
        if (value.kind() != ScVal.Kind.VEC) {
            throw new DecodeException(
                    context + ": expected vec for " + def.name() + ", got " + value.kind());
        }
        List<ScVal> items = value.asVec();
        if (items.isEmpty() || items.get(0).kind() != ScVal.Kind.SYMBOL) {
            throw new DecodeException(
                    context + ": " + def.name() + " must start with a symbol variant");
        }
        String variant = (String) items.get(0).value();
        UnionCaseDef caseDef = null;
        for (UnionCaseDef candidate : def.cases()) {
            if (candidate.name().equals(variant)) {
                caseDef = candidate;
                break;
            }
        }
        if (caseDef == null) {
            throw new DecodeException(
                    context + ": unknown " + def.name() + " variant " + variant);
        }
        if (items.size() != caseDef.types().size() + 1) {
            throw new DecodeException(
                    context + ": " + def.name() + "." + variant + " payload arity mismatch");
        }
        Object[] payloads = new Object[caseDef.types().size()];
        for (int index = 0; index < caseDef.types().size(); index++) {
            payloads[index] =
                    decode(
                            caseDef.types().get(index),
                            items.get(index + 1),
                            context + "." + variant + "[" + index + "]");
        }
        Class<?> caseClass;
        try {
            caseClass =
                    Class.forName(MODEL_PACKAGE + def.name() + "$" + variant);
        } catch (ClassNotFoundException error) {
            throw new DecodeException(
                    context + ": missing generated union case " + def.name() + "." + variant,
                    error);
        }
        return constructRecord(caseClass, payloads, context);
    }

    static Object decodeEventRecord(
            EventDef def,
            String contractId,
            List<ScVal> topics,
            Map<String, ScVal> data) {
        if (topics.size() != def.topicFields().size()) {
            throw new DecodeException(
                    "event " + def.name() + " has " + topics.size()
                            + " topics, expected " + def.topicFields().size());
        }
        List<Object> values = new ArrayList<>();
        values.add(contractId);
        for (int index = 0; index < def.topicFields().size(); index++) {
            FieldDef field = def.topicFields().get(index);
            values.add(
                    decode(
                            field.type(),
                            topics.get(index),
                            def.name() + "." + field.wireName()));
        }
        for (FieldDef field : def.dataFields()) {
            ScVal raw = data.get(field.wireName());
            if (raw == null) {
                if ("option".equals(field.type().kind())) {
                    values.add(null);
                    continue;
                }
                throw new DecodeException(
                        "event " + def.name() + ": missing field " + field.wireName());
            }
            values.add(
                    decode(
                            field.type(),
                            raw,
                            def.name() + "." + field.wireName()));
        }
        Class<?> recordClass;
        try {
            recordClass =
                    Class.forName(MODEL_PACKAGE + "StreamPayEvents$" + def.name());
        } catch (ClassNotFoundException error) {
            throw new DecodeException(
                    "missing generated event record " + def.name(), error);
        }
        return constructRecord(recordClass, values.toArray(), "event " + def.name());
    }

    private static Object constructRecord(
            Class<?> recordClass, Object[] values, String context) {
        RecordComponent[] components = recordClass.getRecordComponents();
        if (components == null || components.length != values.length) {
            throw new DecodeException(
                    context + ": constructor arity mismatch for " + recordClass.getSimpleName());
        }
        Class<?>[] parameterTypes = new Class<?>[components.length];
        for (int index = 0; index < components.length; index++) {
            parameterTypes[index] = components[index].getType();
        }
        try {
            Constructor<?> constructor = recordClass.getDeclaredConstructor(parameterTypes);
            return constructor.newInstance(values);
        } catch (InvocationTargetException error) {
            Throwable cause = error.getCause() == null ? error : error.getCause();
            throw new DecodeException(
                    context + ": cannot construct " + recordClass.getSimpleName()
                            + ": " + cause.getMessage(),
                    cause);
        } catch (ReflectiveOperationException error) {
            throw new DecodeException(
                    context + ": cannot construct " + recordClass.getSimpleName(), error);
        }
    }

    private static Class<?> modelClass(String name) {
        return CLASS_CACHE.computeIfAbsent(
                name,
                key -> {
                    try {
                        return Class.forName(MODEL_PACKAGE + key);
                    } catch (ClassNotFoundException error) {
                        throw new IllegalStateException(
                                "missing generated model class " + key, error);
                    }
                });
    }
}

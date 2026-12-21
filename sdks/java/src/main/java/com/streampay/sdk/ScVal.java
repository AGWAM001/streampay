package com.streampay.sdk;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;

/** A decoded Soroban value. Values are immutable by convention. */
public final class ScVal {
    public enum Kind {
        BOOL,
        VOID,
        ERROR,
        U32,
        I32,
        U64,
        I64,
        TIMEPOINT,
        DURATION,
        U128,
        I128,
        U256,
        I256,
        BYTES,
        STRING,
        SYMBOL,
        VEC,
        MAP,
        ADDRESS
    }

    private final Kind kind;
    private final Object value;

    private ScVal(Kind kind, Object value) {
        this.kind = kind;
        this.value = value;
    }

    public static ScVal bool(boolean value) {
        return new ScVal(Kind.BOOL, value);
    }

    public static ScVal voidValue() {
        return new ScVal(Kind.VOID, null);
    }

    public static ScVal error(long code) {
        return new ScVal(Kind.ERROR, code);
    }

    public static ScVal u32(long value) {
        return new ScVal(Kind.U32, value);
    }

    public static ScVal i32(long value) {
        return new ScVal(Kind.I32, value);
    }

    public static ScVal u64(BigInteger value) {
        return new ScVal(Kind.U64, value);
    }

    public static ScVal i64(long value) {
        return new ScVal(Kind.I64, value);
    }

    public static ScVal timepoint(BigInteger value) {
        return new ScVal(Kind.TIMEPOINT, value);
    }

    public static ScVal duration(BigInteger value) {
        return new ScVal(Kind.DURATION, value);
    }

    public static ScVal u128(BigInteger value) {
        return new ScVal(Kind.U128, value);
    }

    public static ScVal i128(BigInteger value) {
        return new ScVal(Kind.I128, value);
    }

    public static ScVal u256(BigInteger value) {
        return new ScVal(Kind.U256, value);
    }

    public static ScVal i256(BigInteger value) {
        return new ScVal(Kind.I256, value);
    }

    public static ScVal bytes(byte[] value) {
        return new ScVal(Kind.BYTES, value.clone());
    }

    public static ScVal string(String value) {
        return new ScVal(Kind.STRING, value);
    }

    public static ScVal symbol(String value) {
        return new ScVal(Kind.SYMBOL, value);
    }

    public static ScVal vec(List<ScVal> items) {
        return new ScVal(Kind.VEC, Collections.unmodifiableList(new ArrayList<>(items)));
    }

    public static ScVal map(List<Map.Entry<ScVal, ScVal>> entries) {
        return new ScVal(Kind.MAP, Collections.unmodifiableList(new ArrayList<>(entries)));
    }

    public static ScVal address(String value) {
        return new ScVal(Kind.ADDRESS, value);
    }

    public Kind kind() {
        return kind;
    }

    public Object value() {
        return value;
    }

    public boolean isKind(Kind expected) {
        return kind == expected;
    }

    public long asLong() {
        if (value instanceof Number) {
            return ((Number) value).longValue();
        }
        throw new DecodeException("expected an integer value, got " + kind);
    }

    public BigInteger asBigInteger() {
        if (value instanceof BigInteger) {
            return (BigInteger) value;
        }
        if (value instanceof Number) {
            return BigInteger.valueOf(((Number) value).longValue());
        }
        throw new DecodeException("expected an integer value, got " + kind);
    }

    public List<ScVal> asVec() {
        if (kind != Kind.VEC) {
            throw new DecodeException("expected vec, got " + kind);
        }
        @SuppressWarnings("unchecked")
        List<ScVal> items = (List<ScVal>) value;
        return items;
    }

    @SuppressWarnings("unchecked")
    public List<Map.Entry<ScVal, ScVal>> asMap() {
        if (kind != Kind.MAP) {
            throw new DecodeException("expected map, got " + kind);
        }
        return (List<Map.Entry<ScVal, ScVal>>) value;
    }

    public BigInteger toBigIntegerExact() {
        if (value instanceof BigInteger) {
            return (BigInteger) value;
        }
        throw new DecodeException("expected arbitrary-precision integer, got " + kind);
    }

    /**
     * XDR map-key ordering, matching the canonical Soroban ScVal order used by
     * the other SDKs: kind first, then value bytes or numeric value.
     */
    public static int compare(ScVal left, ScVal right) {
        int byKind = Integer.compare(left.kind.ordinal(), right.kind.ordinal());
        if (byKind != 0) {
            return byKind;
        }
        switch (left.kind) {
            case BOOL:
                return Boolean.compare((Boolean) left.value, (Boolean) right.value);
            case VOID:
                return 0;
            case ERROR:
            case U32:
            case I32:
            case U64:
            case I64:
            case TIMEPOINT:
            case DURATION:
            case U128:
            case I128:
            case I256:
                return left.toBigIntegerExact().compareTo(right.toBigIntegerExact());
            case U256:
            case BYTES:
                return compareBytes(asBytes(left), asBytes(right));
            case STRING:
            case SYMBOL:
                return compareBytes(
                        ((String) left.value).getBytes(StandardCharsets.UTF_8),
                        ((String) right.value).getBytes(StandardCharsets.UTF_8));
            case VEC:
                return compareLists(left.asVec(), right.asVec());
            case MAP:
                return compareMaps(left.asMap(), right.asMap());
            case ADDRESS:
                return compareBytes(
                        Xdr.encodeScVal(left), Xdr.encodeScVal(right));
            default:
                throw new IllegalStateException("unknown ScVal kind " + left.kind);
        }
    }

    private static byte[] asBytes(ScVal value) {
        if (value.kind == Kind.BYTES) {
            return (byte[]) value.value;
        }
        return ((BigInteger) value.value).toByteArray();
    }

    private static int compareBytes(byte[] left, byte[] right) {
        int length = Math.min(left.length, right.length);
        for (int index = 0; index < length; index++) {
            int comparison = Integer.compare(left[index] & 0xff, right[index] & 0xff);
            if (comparison != 0) {
                return comparison;
            }
        }
        return Integer.compare(left.length, right.length);
    }

    private static int compareLists(List<ScVal> left, List<ScVal> right) {
        int length = Math.min(left.size(), right.size());
        for (int index = 0; index < length; index++) {
            int comparison = compare(left.get(index), right.get(index));
            if (comparison != 0) {
                return comparison;
            }
        }
        return Integer.compare(left.size(), right.size());
    }

    private static int compareMaps(
            List<Map.Entry<ScVal, ScVal>> left, List<Map.Entry<ScVal, ScVal>> right) {
        int length = Math.min(left.size(), right.size());
        for (int index = 0; index < length; index++) {
            int keyComparison = compare(left.get(index).getKey(), right.get(index).getKey());
            if (keyComparison != 0) {
                return keyComparison;
            }
            int valueComparison =
                    compare(left.get(index).getValue(), right.get(index).getValue());
            if (valueComparison != 0) {
                return valueComparison;
            }
        }
        return Integer.compare(left.size(), right.size());
    }

    @Override
    public String toString() {
        return "ScVal(" + kind + ")";
    }
}

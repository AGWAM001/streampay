package com.streampay.sdk;

import java.io.ByteArrayOutputStream;
import java.math.BigInteger;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Dependency-free Stellar XDR for the values StreamPay uses: ScVal, ContractEvent,
 * Soroban invoke envelopes (unsigned, for simulation) and G/C StrKey addresses.
 */
public final class Xdr {
    private Xdr() {}

    private static final int MAX_DEPTH = 128;
    private static final int MAX_XDR_BYTES = 16 * 1024 * 1024;
    private static final int VERSION_ACCOUNT = 6 << 3;
    private static final int VERSION_CONTRACT = 2 << 3;
    private static final char[] BASE32 =
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".toCharArray();

    public record Invocation(
            String contract,
            String function,
            List<ScVal> args,
            String source,
            long fee,
            long sequence,
            int signatures) {
        public Invocation {
            args = Collections.unmodifiableList(new ArrayList<>(args));
        }
    }

    public record ContractEvent(
            String contract,
            String name,
            List<ScVal> topics,
            Map<String, ScVal> data,
            int eventType) {
        public ContractEvent {
            topics = Collections.unmodifiableList(new ArrayList<>(topics));
            data = Collections.unmodifiableMap(new LinkedHashMap<>(data));
        }
    }

    // ------------------------------------------------------------------ base64

    private static byte[] decodeBase64(String encoded, String label) {
        if (encoded == null) {
            throw new XdrException("invalid base64 " + label + ": null");
        }
        if (encoded.length() > ((MAX_XDR_BYTES + 2) / 3) * 4) {
            throw new XdrException("base64 " + label + " exceeds the safety limit");
        }
        try {
            byte[] raw = Base64.getDecoder().decode(encoded);
            if (raw.length > MAX_XDR_BYTES) {
                throw new XdrException(label + " exceeds the safety limit");
            }
            return raw;
        } catch (IllegalArgumentException error) {
            throw new XdrException("invalid base64 " + label, error);
        }
    }

    // ------------------------------------------------------------------ strkey

    private static int crc16Xmodem(byte[] data) {
        int crc = 0;
        for (byte item : data) {
            crc ^= (item & 0xff) << 8;
            for (int bit = 0; bit < 8; bit++) {
                if ((crc & 0x8000) != 0) {
                    crc = ((crc << 1) ^ 0x1021) & 0xffff;
                } else {
                    crc = (crc << 1) & 0xffff;
                }
            }
        }
        return crc;
    }

    private static String base32Encode(byte[] data) {
        StringBuilder builder = new StringBuilder();
        int buffer = 0;
        int bits = 0;
        for (byte item : data) {
            buffer = (buffer << 8) | (item & 0xff);
            bits += 8;
            while (bits >= 5) {
                bits -= 5;
                builder.append(BASE32[(buffer >> bits) & 31]);
            }
        }
        if (bits > 0) {
            builder.append(BASE32[(buffer << (5 - bits)) & 31]);
        }
        return builder.toString();
    }

    private static byte[] base32Decode(String value, String label) {
        String upper = value.toUpperCase(java.util.Locale.ROOT);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int buffer = 0;
        int bits = 0;
        for (int index = 0; index < upper.length(); index++) {
            char character = upper.charAt(index);
            int digit;
            if (character >= 'A' && character <= 'Z') {
                digit = character - 'A';
            } else if (character >= '2' && character <= '7') {
                digit = character - '2' + 26;
            } else {
                throw new XdrException("invalid strkey " + label + ": bad base32 character");
            }
            buffer = (buffer << 5) | digit;
            bits += 5;
            if (bits >= 8) {
                bits -= 8;
                out.write((buffer >> bits) & 0xff);
            }
        }
        if (bits > 0 && (buffer & ((1 << bits) - 1)) != 0) {
            throw new XdrException("invalid strkey " + label + ": non-zero padding bits");
        }
        return out.toByteArray();
    }

    private static String encodeStrKey(int version, byte[] payload) {
        if (payload.length != 32) {
            throw new XdrException("strkey payload must be 32 bytes");
        }
        byte[] body = new byte[33];
        body[0] = (byte) version;
        System.arraycopy(payload, 0, body, 1, 32);
        int checksum = crc16Xmodem(body);
        byte[] full = new byte[35];
        System.arraycopy(body, 0, full, 0, 33);
        full[33] = (byte) (checksum & 0xff);
        full[34] = (byte) ((checksum >> 8) & 0xff);
        return base32Encode(full);
    }

    private static byte[] decodeStrKey(String value) {
        if (value == null || value.isEmpty()) {
            throw new XdrException("invalid strkey address: empty");
        }
        byte[] raw = base32Decode(value, value);
        if (raw.length != 35) {
            throw new XdrException("invalid strkey address length: " + value);
        }
        byte[] body = new byte[33];
        System.arraycopy(raw, 0, body, 0, 33);
        int expected = (raw[33] & 0xff) | ((raw[34] & 0xff) << 8);
        if (crc16Xmodem(body) != expected) {
            throw new XdrException("invalid strkey checksum: " + value);
        }
        int version = body[0] & 0xff;
        if (version != VERSION_ACCOUNT && version != VERSION_CONTRACT) {
            throw new XdrException("unsupported strkey address type: " + value);
        }
        byte[] payload = new byte[32];
        System.arraycopy(body, 1, payload, 0, 32);
        return payload;
    }

    public static void validateAddress(String value) {
        decodeStrKey(value);
    }

    // ------------------------------------------------------------------ ScVal encode

    public static byte[] encodeScVal(ScVal value) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        writeScVal(out, value, 0);
        return out.toByteArray();
    }

    public static String encodeScValBase64(ScVal value) {
        return Base64.getEncoder().encodeToString(encodeScVal(value));
    }

    public static ScVal decodeScValBase64(String encoded) {
        byte[] raw = decodeBase64(encoded, "ScVal");
        Reader reader = new Reader(raw);
        ScVal value = readScVal(reader, 0);
        reader.expectEnd("ScVal");
        return value;
    }

    private static void writeScVal(ByteArrayOutputStream out, ScVal value, int depth) {
        if (depth > MAX_DEPTH) {
            throw new EncodeException("ScVal nesting exceeds the safety limit");
        }
        ScVal.Kind kind = value.kind();
        switch (kind) {
            case BOOL:
                writeInt32(out, 0);
                writeInt32(out, ((Boolean) value.value()) ? 1 : 0);
                return;
            case VOID:
                writeInt32(out, 1);
                return;
            case ERROR:
                writeInt32(out, 2);
                writeInt32(out, 0);
                writeUint32(out, ((Number) value.value()).longValue());
                return;
            case U32:
                writeInt32(out, 3);
                writeUint32(out, ((Number) value.value()).longValue());
                return;
            case I32:
                writeInt32(out, 4);
                writeInt32(out, ((Number) value.value()).intValue());
                return;
            case U64:
                writeInt32(out, 5);
                writeUnsignedFixed(out, value.toBigIntegerExact(), 8);
                return;
            case I64:
                writeInt32(out, 6);
                writeSignedFixed(out, value.toBigIntegerExact(), 8);
                return;
            case TIMEPOINT:
                writeInt32(out, 7);
                writeUnsignedFixed(out, value.toBigIntegerExact(), 8);
                return;
            case DURATION:
                writeInt32(out, 8);
                writeUnsignedFixed(out, value.toBigIntegerExact(), 8);
                return;
            case U128:
                writeInt32(out, 9);
                writeUnsignedFixed(out, value.toBigIntegerExact(), 16);
                return;
            case I128:
                writeInt32(out, 10);
                writeSignedFixed(out, value.toBigIntegerExact(), 16);
                return;
            case U256:
                writeInt32(out, 11);
                writeUnsignedFixed(out, value.toBigIntegerExact(), 32);
                return;
            case I256:
                writeInt32(out, 12);
                writeSignedFixed(out, value.toBigIntegerExact(), 32);
                return;
            case BYTES:
                writeInt32(out, 13);
                writeVariable(out, (byte[]) value.value());
                return;
            case STRING:
                writeInt32(out, 14);
                writeVariable(out, ((String) value.value()).getBytes(StandardCharsets.UTF_8));
                return;
            case SYMBOL:
                writeInt32(out, 15);
                validateSymbol((String) value.value());
                writeVariable(out, ((String) value.value()).getBytes(StandardCharsets.UTF_8));
                return;
            case VEC: {
                writeInt32(out, 16);
                writeInt32(out, 1);
                List<ScVal> items = value.asVec();
                writeUint32(out, items.size());
                for (ScVal item : items) {
                    writeScVal(out, item, depth + 1);
                }
                return;
            }
            case MAP: {
                writeInt32(out, 17);
                writeInt32(out, 1);
                List<Map.Entry<ScVal, ScVal>> entries =
                        new ArrayList<>(value.asMap());
                entries.sort(
                        (left, right) -> ScVal.compare(left.getKey(), right.getKey()));
                writeUint32(out, entries.size());
                for (Map.Entry<ScVal, ScVal> entry : entries) {
                    writeScVal(out, entry.getKey(), depth + 1);
                    writeScVal(out, entry.getValue(), depth + 1);
                }
                return;
            }
            case ADDRESS:
                writeInt32(out, 18);
                writeAddress(out, (String) value.value());
                return;
            default:
                throw new EncodeException("cannot encode ScVal kind " + kind);
        }
    }

    private static void validateSymbol(String symbol) {
        if (symbol == null || symbol.length() > 32) {
            throw new EncodeException(
                    "symbol must be 0-32 ASCII letters, digits, or underscores");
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
                        "symbol must be 0-32 ASCII letters, digits, or underscores");
            }
        }
    }

    private static void writeAddress(ByteArrayOutputStream out, String address) {
        byte[] payload = decodeStrKey(address);
        int version = strKeyVersion(address);
        if (version == VERSION_ACCOUNT) {
            writeInt32(out, 0);
            writeInt32(out, 0);
            out.writeBytes(payload);
        } else {
            writeInt32(out, 1);
            out.writeBytes(payload);
        }
    }

    private static int strKeyVersion(String address) {
        if (address.startsWith("G")) {
            return VERSION_ACCOUNT;
        }
        if (address.startsWith("C")) {
            return VERSION_CONTRACT;
        }
        throw new XdrException("unsupported StrKey address type: " + address);
    }

    private static void writeVariable(ByteArrayOutputStream out, byte[] data) {
        if (data.length > Integer.MAX_VALUE - 4) {
            throw new EncodeException("XDR variable value too large");
        }
        writeUint32(out, data.length);
        out.writeBytes(data);
        int padding = (4 - (data.length % 4)) % 4;
        for (int index = 0; index < padding; index++) {
            out.write(0);
        }
    }

    private static void writeInt32(ByteArrayOutputStream out, int value) {
        out.write((value >>> 24) & 0xff);
        out.write((value >>> 16) & 0xff);
        out.write((value >>> 8) & 0xff);
        out.write(value & 0xff);
    }

    private static void writeUint32(ByteArrayOutputStream out, long value) {
        if (value < 0 || value > 0xffffffffL) {
            throw new EncodeException("u32 out of range");
        }
        out.write((int) ((value >>> 24) & 0xff));
        out.write((int) ((value >>> 16) & 0xff));
        out.write((int) ((value >>> 8) & 0xff));
        out.write((int) (value & 0xff));
    }

    private static void writeUnsignedFixed(
            ByteArrayOutputStream out, BigInteger value, int width) {
        BigInteger maximum = BigInteger.ONE.shiftLeft(width * 8).subtract(BigInteger.ONE);
        if (value.signum() < 0 || value.compareTo(maximum) > 0) {
            throw new EncodeException("unsigned " + (width * 8) + "-bit value out of range");
        }
        byte[] raw = value.toByteArray();
        int start = 0;
        while (start < raw.length - 1 && raw[start] == 0) {
            start++;
        }
        int length = raw.length - start;
        if (length > width) {
            throw new EncodeException("unsigned " + (width * 8) + "-bit value out of range");
        }
        for (int index = 0; index < width - length; index++) {
            out.write(0);
        }
        out.write(raw, start, length);
    }

    private static void writeSignedFixed(
            ByteArrayOutputStream out, BigInteger value, int width) {
        int bits = width * 8;
        BigInteger minimum = BigInteger.ONE.shiftLeft(bits - 1).negate();
        BigInteger maximum = BigInteger.ONE.shiftLeft(bits - 1).subtract(BigInteger.ONE);
        if (value.compareTo(minimum) < 0 || value.compareTo(maximum) > 0) {
            throw new EncodeException("signed " + bits + "-bit value out of range");
        }
        byte[] raw = value.toByteArray();
        int start = 0;
        while (start < raw.length - 1
                && ((raw[start] == 0 && (raw[start + 1] & 0x80) == 0)
                        || (raw[start] == -1 && (raw[start + 1] & 0x80) != 0))) {
            start++;
        }
        int length = raw.length - start;
        if (length > width) {
            throw new EncodeException("signed " + bits + "-bit value out of range");
        }
        byte fill = value.signum() < 0 ? (byte) 0xff : 0;
        for (int index = 0; index < width - length; index++) {
            out.write(fill);
        }
        out.write(raw, start, length);
    }

    // ------------------------------------------------------------------ ScVal decode

    private static ScVal readScVal(Reader reader, int depth) {
        if (depth > MAX_DEPTH) {
            throw new XdrException("ScVal nesting exceeds the safety limit");
        }
        int kind = reader.int32();
        switch (kind) {
            case 0:
                return ScVal.bool(reader.booleanStrict());
            case 1:
                return ScVal.voidValue();
            case 2: {
                int errorType = reader.int32();
                if (errorType != 0) {
                    throw new XdrException("unsupported ScError type " + errorType);
                }
                long code = reader.uint32();
                return ScVal.error(code);
            }
            case 3:
                return ScVal.u32(reader.uint32());
            case 4:
                return ScVal.i32(reader.int32());
            case 5:
                return ScVal.u64(reader.unsignedBigInteger(8));
            case 6:
                return ScVal.i64(reader.int64());
            case 7:
                return ScVal.timepoint(reader.unsignedBigInteger(8));
            case 8:
                return ScVal.duration(reader.unsignedBigInteger(8));
            case 9:
                return ScVal.u128(reader.unsignedBigInteger(16));
            case 10:
                return ScVal.i128(reader.signedBigInteger(16));
            case 11:
                return ScVal.u256(reader.unsignedBigInteger(32));
            case 12:
                return ScVal.i256(reader.signedBigInteger(32));
            case 13:
                return ScVal.bytes(reader.variableBytes());
            case 14:
                return ScVal.string(reader.utf8String());
            case 15: {
                String symbol = reader.utf8String();
                try {
                    validateSymbol(symbol);
                } catch (EncodeException error) {
                    throw new XdrException("invalid XDR symbol: " + error.getMessage());
                }
                return ScVal.symbol(symbol);
            }
            case 16: {
                if (!reader.booleanStrict()) {
                    throw new XdrException("ScVal vec must be present");
                }
                long count = reader.count(4);
                List<ScVal> items = new ArrayList<>();
                for (long index = 0; index < count; index++) {
                    items.add(readScVal(reader, depth + 1));
                }
                return ScVal.vec(items);
            }
            case 17: {
                if (!reader.booleanStrict()) {
                    throw new XdrException("ScVal map must be present");
                }
                long count = reader.count(8);
                List<Map.Entry<ScVal, ScVal>> entries = new ArrayList<>();
                for (long index = 0; index < count; index++) {
                    ScVal key = readScVal(reader, depth + 1);
                    ScVal item = readScVal(reader, depth + 1);
                    entries.add(Map.entry(key, item));
                }
                return ScVal.map(entries);
            }
            case 18:
                return ScVal.address(readAddress(reader));
            default:
                throw new XdrException("unsupported ScVal type " + kind);
        }
    }

    private static String readAddress(Reader reader) {
        int type = reader.int32();
        if (type == 0) {
            int keyType = reader.int32();
            if (keyType != 0) {
                throw new XdrException("unsupported public key type " + keyType);
            }
            return encodeStrKey(VERSION_ACCOUNT, reader.take(32));
        }
        if (type == 1) {
            return encodeStrKey(VERSION_CONTRACT, reader.take(32));
        }
        throw new XdrException("unsupported SCAddress type " + type);
    }

    // ------------------------------------------------------------------ ContractEvent

    public static ContractEvent decodeContractEventBase64(String encoded) {
        byte[] raw = decodeBase64(encoded, "ContractEvent");
        Reader reader = new Reader(raw);
        ContractEvent event = readContractEvent(reader);
        reader.expectEnd("ContractEvent");
        return event;
    }

    private static ContractEvent readContractEvent(Reader reader) {
        int ext = reader.int32();
        if (ext != 0) {
            throw new XdrException("unsupported ContractEvent ext " + ext);
        }
        String contract = "<none>";
        if (reader.optional()) {
            contract = encodeStrKey(VERSION_CONTRACT, reader.take(32));
        }
        int eventType = reader.int32();
        int arm = reader.int32();
        if (arm != 0) {
            throw new XdrException("unsupported ContractEvent body arm " + arm);
        }
        long count = reader.uint32();
        if (count > 10_000) {
            throw new XdrException("ContractEvent topic count too large");
        }
        List<ScVal> topics = new ArrayList<>();
        for (long index = 0; index < count; index++) {
            topics.add(readScVal(reader, 0));
        }
        ScVal data = readScVal(reader, 0);
        if (topics.isEmpty() || topics.get(0).kind() != ScVal.Kind.SYMBOL) {
            throw new XdrException("contract events must start with a symbol topic");
        }
        String name = (String) topics.get(0).value();
        List<ScVal> rest = new ArrayList<>(topics.subList(1, topics.size()));
        Map<String, ScVal> fields = new LinkedHashMap<>();
        if (data.kind() != ScVal.Kind.MAP) {
            throw new XdrException("contract event data must be a map");
        }
        for (Map.Entry<ScVal, ScVal> entry : data.asMap()) {
            if (entry.getKey().kind() != ScVal.Kind.SYMBOL) {
                throw new XdrException("contract event data keys must be symbols");
            }
            String field = (String) entry.getKey().value();
            if (fields.put(field, entry.getValue()) != null) {
                throw new XdrException("duplicate contract event field " + field);
            }
        }
        return new ContractEvent(contract, name, rest, fields, eventType);
    }

    // ------------------------------------------------------------------ envelope

    public static Invocation decodeEnvelopeBase64(String encoded) {
        byte[] raw = decodeBase64(encoded, "envelope");
        Reader reader = new Reader(raw);
        int envelopeType = reader.int32();
        if (envelopeType != 2) {
            throw new XdrException(
                    "only v1 transaction envelopes are supported, got " + envelopeType);
        }
        String source = readMuxedAccount(reader);
        long fee = reader.uint32();
        long sequence = reader.int64();
        skipPreconditions(reader);
        skipMemo(reader);
        long operationCount = reader.uint32();
        if (operationCount == 0) {
            throw new XdrException("transaction has no operations");
        }
        if (operationCount > 10_000) {
            throw new XdrException("transaction has too many operations");
        }
        String contract = null;
        String function = null;
        List<ScVal> args = new ArrayList<>();
        for (long index = 0; index < operationCount; index++) {
            if (reader.optional()) {
                readMuxedAccount(reader);
            }
            int operationType = reader.int32();
            if (operationType != 24) {
                throw new XdrException(
                        "expected invokeHostFunction, got operation " + operationType);
            }
            int hostFunction = reader.int32();
            if (hostFunction != 0) {
                throw new XdrException(
                        "expected invokeContract, got host function " + hostFunction);
            }
            String parsedContract = readAddress(reader);
            String parsedFunction = reader.utf8String();
            long argCount = reader.uint32();
            if (argCount > 10_000) {
                throw new XdrException("operation has too many arguments");
            }
            List<ScVal> parsedArgs = new ArrayList<>();
            for (long argIndex = 0; argIndex < argCount; argIndex++) {
                parsedArgs.add(readScVal(reader, 0));
            }
            long authCount = reader.uint32();
            if (authCount > 10_000) {
                throw new XdrException("operation has too many auth entries");
            }
            for (long authIndex = 0; authIndex < authCount; authIndex++) {
                skipAuthEntry(reader, 0);
            }
            if (index == 0) {
                contract = parsedContract;
                function = parsedFunction;
                args = parsedArgs;
            }
        }
        int ext = reader.int32();
        if (ext != 0) {
            throw new XdrException(
                    "assembled Soroban transaction data (ext v1) is not decoded by this SDK");
        }
        long signatureCount = reader.uint32();
        if (signatureCount > 10_000) {
            throw new XdrException("transaction has too many signatures");
        }
        for (long index = 0; index < signatureCount; index++) {
            reader.take(4);
            reader.variableBytes();
        }
        reader.expectEnd("TransactionEnvelope");
        if (contract == null || function == null) {
            throw new XdrException("transaction has no invokeContract operation");
        }
        return new Invocation(
                contract, function, args, source, fee, sequence, (int) signatureCount);
    }

    public static String buildInvokeEnvelope(
            String source,
            String contract,
            String function,
            List<ScVal> args,
            long fee,
            long sequence) {
        if (strKeyVersion(source) != VERSION_ACCOUNT) {
            throw new EncodeException("simulation source must be a G account address");
        }
        ByteArrayOutputStream tx = new ByteArrayOutputStream();
        byte[] sourcePayload = decodeStrKey(source);
        writeInt32(tx, 0);
        tx.writeBytes(sourcePayload);
        writeUint32(tx, fee);
        writeSignedFixed(tx, BigInteger.valueOf(sequence), 8);
        writeInt32(tx, 1);
        writeUnsignedFixed(tx, BigInteger.ZERO, 8);
        writeUnsignedFixed(tx, BigInteger.ZERO, 8);
        writeInt32(tx, 0);
        writeUint32(tx, 1);
        writeInt32(tx, 0);
        writeInt32(tx, 24);
        writeInt32(tx, 0);
        writeAddress(tx, contract);
        writeVariable(tx, function.getBytes(StandardCharsets.UTF_8));
        writeUint32(tx, args.size());
        for (ScVal arg : args) {
            tx.writeBytes(encodeScVal(arg));
        }
        writeUint32(tx, 0);
        writeInt32(tx, 0);

        ByteArrayOutputStream envelope = new ByteArrayOutputStream();
        writeInt32(envelope, 2);
        envelope.writeBytes(tx.toByteArray());
        writeUint32(envelope, 0);
        return Base64.getEncoder().encodeToString(envelope.toByteArray());
    }

    private static String readMuxedAccount(Reader reader) {
        int kind = reader.int32();
        if (kind == 0) {
            return encodeStrKey(VERSION_ACCOUNT, reader.take(32));
        }
        if (kind == 1) {
            byte[] payload = reader.take(32);
            reader.uint64Long();
            return encodeStrKey(VERSION_ACCOUNT, payload);
        }
        throw new XdrException("unsupported muxed account kind " + kind);
    }

    private static void skipPreconditions(Reader reader) {
        int kind = reader.int32();
        if (kind == 0) {
            return;
        }
        if (kind == 1) {
            reader.uint64Long();
            reader.uint64Long();
            return;
        }
        throw new XdrException("unsupported preconditions kind " + kind);
    }

    private static void skipMemo(Reader reader) {
        int kind = reader.int32();
        if (kind == 0) {
            return;
        }
        if (kind == 1) {
            reader.variableBytes();
            return;
        }
        if (kind == 2) {
            reader.uint64Long();
            return;
        }
        if (kind == 3 || kind == 4) {
            reader.take(32);
            return;
        }
        throw new XdrException("unsupported memo kind " + kind);
    }

    private static void skipAsset(Reader reader) {
        int kind = reader.int32();
        if (kind == 0) {
            return;
        }
        if (kind == 1) {
            reader.take(4);
            reader.take(32);
            return;
        }
        if (kind == 2) {
            reader.take(12);
            reader.take(32);
            return;
        }
        throw new XdrException("unsupported asset kind " + kind);
    }

    private static void skipContractIdPreimage(Reader reader) {
        int kind = reader.int32();
        if (kind == 0) {
            readAddress(reader);
            reader.take(32);
            return;
        }
        skipAsset(reader);
    }

    private static void skipContractExecutable(Reader reader) {
        int kind = reader.int32();
        if (kind == 0) {
            reader.take(32);
            return;
        }
        skipAsset(reader);
    }

    private static void skipAuthorizedInvocation(Reader reader, int depth) {
        if (depth > MAX_DEPTH) {
            throw new XdrException("authorized invocation nesting exceeds the safety limit");
        }
        int kind = reader.int32();
        if (kind == 0) {
            readAddress(reader);
            reader.utf8String();
            long count = reader.uint32();
            if (count > 10_000) {
                throw new XdrException("authorized invocation has too many args");
            }
            for (long index = 0; index < count; index++) {
                readScVal(reader, 0);
            }
        } else if (kind == 1) {
            skipContractIdPreimage(reader);
            skipContractExecutable(reader);
        } else {
            throw new XdrException("unsupported authorized function kind " + kind);
        }
        long children = reader.uint32();
        if (children > 10_000) {
            throw new XdrException("authorized invocation has too many children");
        }
        for (long index = 0; index < children; index++) {
            skipAuthorizedInvocation(reader, depth + 1);
        }
    }

    private static void skipAuthEntry(Reader reader, int depth) {
        int credentials = reader.int32();
        if (credentials == 1) {
            readAddress(reader);
            reader.int64();
            reader.uint32();
            readScVal(reader, 0);
        } else if (credentials != 0) {
            throw new XdrException(
                    "unsupported SorobanCredentials kind " + credentials);
        }
        skipAuthorizedInvocation(reader, depth + 1);
    }

    // ------------------------------------------------------------------ Reader

    private static final class Reader {
        private final byte[] data;
        private int offset;

        private Reader(byte[] data) {
            this.data = data;
        }

        private int remaining() {
            return data.length - offset;
        }

        private byte[] take(int count) {
            if (count < 0 || count > remaining()) {
                throw new XdrException(
                        "incomplete XDR at offset " + offset + ", expected "
                                + count + " byte(s)");
            }
            byte[] chunk = new byte[count];
            System.arraycopy(data, offset, chunk, 0, count);
            offset += count;
            return chunk;
        }

        private int int32() {
            byte[] bytes = take(4);
            return ByteBuffer.wrap(bytes).getInt();
        }

        private long uint32() {
            byte[] bytes = take(4);
            return Integer.toUnsignedLong(ByteBuffer.wrap(bytes).getInt());
        }

        private long uint64Long() {
            byte[] bytes = take(8);
            return ByteBuffer.wrap(bytes).getLong();
        }

        private long int64() {
            return ByteBuffer.wrap(take(8)).getLong();
        }

        private boolean booleanStrict() {
            long value = uint32();
            if (value != 0 && value != 1) {
                throw new XdrException("invalid XDR boolean " + value);
            }
            return value == 1;
        }

        private boolean optional() {
            int flag = int32();
            if (flag != 0 && flag != 1) {
                throw new XdrException("invalid optional flag " + flag);
            }
            return flag == 1;
        }

        private long count(int minimumItemSize) {
            long count = uint32();
            if (count > remaining() / minimumItemSize) {
                throw new XdrException(
                        "XDR count " + count + " exceeds remaining payload");
            }
            return count;
        }

        private byte[] variableBytes() {
            long length = uint32();
            if (length > Integer.MAX_VALUE) {
                throw new XdrException("XDR variable length too large");
            }
            int size = (int) length;
            byte[] value = take(size);
            int padding = (4 - (size % 4)) % 4;
            byte[] pad = take(padding);
            for (byte item : pad) {
                if (item != 0) {
                    throw new XdrException("nonzero XDR padding");
                }
            }
            return value;
        }

        private String utf8String() {
            byte[] bytes = variableBytes();
            try {
                return StandardCharsets.UTF_8
                        .newDecoder()
                        .onMalformedInput(CodingErrorAction.REPORT)
                        .onUnmappableCharacter(CodingErrorAction.REPORT)
                        .decode(ByteBuffer.wrap(bytes))
                        .toString();
            } catch (CharacterCodingException error) {
                throw new XdrException("XDR string is not valid UTF-8");
            }
        }

        private BigInteger unsignedBigInteger(int width) {
            return new BigInteger(1, take(width));
        }

        private BigInteger signedBigInteger(int width) {
            return new BigInteger(take(width));
        }

        private void expectEnd(String label) {
            if (remaining() != 0) {
                throw new XdrException("trailing bytes after " + label);
            }
        }
    }
}

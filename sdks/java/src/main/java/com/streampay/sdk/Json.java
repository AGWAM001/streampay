package com.streampay.sdk;

import java.math.BigInteger;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Dependency-free JSON parser and deterministic writer.
 *
 * Objects become {@link LinkedHashMap}, arrays {@link ArrayList}, numbers
 * {@link Long} or {@link BigInteger}, and all other values their Java scalar.
 */
public final class Json {
    private Json() {}

    public static Object parse(String text) {
        Parser parser = new Parser(text);
        Object value = parser.parseValue();
        parser.skipWhitespace();
        if (parser.index != text.length()) {
            throw new JsonException("trailing JSON data at offset " + parser.index);
        }
        return value;
    }

    @SuppressWarnings("unchecked")
    public static Map<String, Object> parseObject(String text) {
        Object value = parse(text);
        if (!(value instanceof Map)) {
            throw new JsonException("expected a JSON object");
        }
        return (Map<String, Object>) value;
    }

    public static String write(Object value) {
        StringBuilder builder = new StringBuilder();
        writeValue(builder, value, 0, true);
        return builder.toString();
    }

    public static String writeCompact(Object value) {
        StringBuilder builder = new StringBuilder();
        writeValue(builder, value, 0, false);
        return builder.toString();
    }

    public static String quote(String value) {
        StringBuilder builder = new StringBuilder();
        writeString(builder, value);
        return builder.toString();
    }

    private static void writeValue(
            StringBuilder builder, Object value, int indent, boolean pretty) {
        if (value == null) {
            builder.append("null");
        } else if (value instanceof String) {
            writeString(builder, (String) value);
        } else if (value instanceof Boolean || value instanceof Number) {
            builder.append(value.toString());
        } else if (value instanceof Map<?, ?>) {
            Map<?, ?> map = (Map<?, ?>) value;
            if (map.isEmpty()) {
                builder.append("{}");
                return;
            }
            builder.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!first) {
                    builder.append(',');
                }
                first = false;
                if (pretty) {
                    builder.append('\n');
                    indent(builder, indent + 1);
                }
                writeString(builder, String.valueOf(entry.getKey()));
                builder.append(pretty ? ": " : ":");
                writeValue(builder, entry.getValue(), indent + 1, pretty);
            }
            if (pretty) {
                builder.append('\n');
                indent(builder, indent);
            }
            builder.append('}');
        } else if (value instanceof Iterable<?>) {
            Iterable<?> items = (Iterable<?>) value;
            if (!items.iterator().hasNext()) {
                builder.append("[]");
                return;
            }
            builder.append('[');
            boolean first = true;
            for (Object item : items) {
                if (!first) {
                    builder.append(',');
                }
                first = false;
                if (pretty) {
                    builder.append('\n');
                    indent(builder, indent + 1);
                }
                writeValue(builder, item, indent + 1, pretty);
            }
            if (pretty) {
                builder.append('\n');
                indent(builder, indent);
            }
            builder.append(']');
        } else {
            throw new JsonException("cannot serialize " + value.getClass().getName());
        }
    }

    private static void indent(StringBuilder builder, int level) {
        for (int index = 0; index < level; index++) {
            builder.append("  ");
        }
    }

    private static void writeString(StringBuilder builder, String value) {
        builder.append('"');
        for (int index = 0; index < value.length(); index++) {
            char character = value.charAt(index);
            switch (character) {
                case '"':
                    builder.append("\\\"");
                    break;
                case '\\':
                    builder.append("\\\\");
                    break;
                case '\b':
                    builder.append("\\b");
                    break;
                case '\f':
                    builder.append("\\f");
                    break;
                case '\n':
                    builder.append("\\n");
                    break;
                case '\r':
                    builder.append("\\r");
                    break;
                case '\t':
                    builder.append("\\t");
                    break;
                default:
                    if (character < 0x20 || character > 0x7e) {
                        builder.append(String.format("\\u%04x", (int) character));
                    } else {
                        builder.append(character);
                    }
            }
        }
        builder.append('"');
    }

    private static final class Parser {
        private final String text;
        private int index;

        private Parser(String text) {
            this.text = text;
        }

        private void skipWhitespace() {
            while (index < text.length()) {
                char character = text.charAt(index);
                if (character == ' ' || character == '\n' || character == '\r'
                        || character == '\t') {
                    index++;
                } else {
                    break;
                }
            }
        }

        private Object parseValue() {
            skipWhitespace();
            if (index >= text.length()) {
                throw new JsonException("unexpected end of JSON");
            }
            char character = text.charAt(index);
            if (character == '{') {
                return parseObjectInternal();
            }
            if (character == '[') {
                return parseArray();
            }
            if (character == '"') {
                return parseString();
            }
            if (character == 't') {
                expectLiteral("true");
                return Boolean.TRUE;
            }
            if (character == 'f') {
                expectLiteral("false");
                return Boolean.FALSE;
            }
            if (character == 'n') {
                expectLiteral("null");
                return null;
            }
            if (character == '-' || (character >= '0' && character <= '9')) {
                return parseNumber();
            }
            throw new JsonException("unexpected JSON character at offset " + index);
        }

        private void expectLiteral(String literal) {
            if (!text.startsWith(literal, index)) {
                throw new JsonException("invalid JSON literal at offset " + index);
            }
            index += literal.length();
        }

        private Map<String, Object> parseObjectInternal() {
            Map<String, Object> result = new LinkedHashMap<>();
            index++;
            skipWhitespace();
            if (index < text.length() && text.charAt(index) == '}') {
                index++;
                return result;
            }
            while (true) {
                skipWhitespace();
                if (index >= text.length() || text.charAt(index) != '"') {
                    throw new JsonException("expected JSON object key at offset " + index);
                }
                String key = parseString();
                skipWhitespace();
                if (index >= text.length() || text.charAt(index) != ':') {
                    throw new JsonException("expected ':' at offset " + index);
                }
                index++;
                result.put(key, parseValue());
                skipWhitespace();
                if (index >= text.length()) {
                    throw new JsonException("unterminated JSON object");
                }
                char character = text.charAt(index);
                if (character == '}') {
                    index++;
                    return result;
                }
                if (character != ',') {
                    throw new JsonException("expected ',' or '}' at offset " + index);
                }
                index++;
            }
        }

        private List<Object> parseArray() {
            List<Object> result = new ArrayList<>();
            index++;
            skipWhitespace();
            if (index < text.length() && text.charAt(index) == ']') {
                index++;
                return result;
            }
            while (true) {
                result.add(parseValue());
                skipWhitespace();
                if (index >= text.length()) {
                    throw new JsonException("unterminated JSON array");
                }
                char character = text.charAt(index);
                if (character == ']') {
                    index++;
                    return result;
                }
                if (character != ',') {
                    throw new JsonException("expected ',' or ']' at offset " + index);
                }
                index++;
            }
        }

        private String parseString() {
            index++;
            StringBuilder builder = new StringBuilder();
            while (index < text.length()) {
                char character = text.charAt(index++);
                if (character == '"') {
                    return builder.toString();
                }
                if (character != '\\') {
                    builder.append(character);
                    continue;
                }
                if (index >= text.length()) {
                    throw new JsonException("unterminated JSON escape");
                }
                char escape = text.charAt(index++);
                switch (escape) {
                    case '"':
                        builder.append('"');
                        break;
                    case '\\':
                        builder.append('\\');
                        break;
                    case '/':
                        builder.append('/');
                        break;
                    case 'b':
                        builder.append('\b');
                        break;
                    case 'f':
                        builder.append('\f');
                        break;
                    case 'n':
                        builder.append('\n');
                        break;
                    case 'r':
                        builder.append('\r');
                        break;
                    case 't':
                        builder.append('\t');
                        break;
                    case 'u':
                        if (index + 4 > text.length()) {
                            throw new JsonException("short JSON unicode escape");
                        }
                        String hex = text.substring(index, index + 4);
                        try {
                            builder.append((char) Integer.parseInt(hex, 16));
                        } catch (NumberFormatException error) {
                            throw new JsonException("invalid JSON unicode escape");
                        }
                        index += 4;
                        break;
                    default:
                        throw new JsonException("invalid JSON escape \\" + escape);
                }
            }
            throw new JsonException("unterminated JSON string");
        }

        private Object parseNumber() {
            int start = index;
            if (text.charAt(index) == '-') {
                index++;
            }
            while (index < text.length() && Character.isDigit(text.charAt(index))) {
                index++;
            }
            boolean floating = false;
            if (index < text.length() && text.charAt(index) == '.') {
                floating = true;
                index++;
                while (index < text.length() && Character.isDigit(text.charAt(index))) {
                    index++;
                }
            }
            if (index < text.length()
                    && (text.charAt(index) == 'e' || text.charAt(index) == 'E')) {
                floating = true;
                index++;
                if (index < text.length()
                        && (text.charAt(index) == '+' || text.charAt(index) == '-')) {
                    index++;
                }
                while (index < text.length() && Character.isDigit(text.charAt(index))) {
                    index++;
                }
            }
            String token = text.substring(start, index);
            try {
                if (floating) {
                    return Double.parseDouble(token);
                }
                BigInteger value = new BigInteger(token);
                if (value.bitLength() < 63) {
                    return value.longValue();
                }
                return value;
            } catch (NumberFormatException error) {
                throw new JsonException("invalid JSON number " + token);
            }
        }
    }
}

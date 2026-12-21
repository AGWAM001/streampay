package com.streampay.sdk;

/** Raised when JSON input is malformed. */
public class JsonException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public JsonException(String message) {
        super(message);
    }

    public JsonException(String message, Throwable cause) {
        super(message, cause);
    }
}

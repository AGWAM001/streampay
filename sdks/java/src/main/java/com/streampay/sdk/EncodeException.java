package com.streampay.sdk;

/** Raised when a Java value cannot be encoded to its contract ScVal type. */
public class EncodeException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public EncodeException(String message) {
        super(message);
    }

    public EncodeException(String message, Throwable cause) {
        super(message, cause);
    }
}

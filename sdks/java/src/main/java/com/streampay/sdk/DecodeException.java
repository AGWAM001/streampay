package com.streampay.sdk;

/** Raised when a contract ScVal does not decode to the expected generated type. */
public class DecodeException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public DecodeException(String message) {
        super(message);
    }

    public DecodeException(String message, Throwable cause) {
        super(message, cause);
    }
}

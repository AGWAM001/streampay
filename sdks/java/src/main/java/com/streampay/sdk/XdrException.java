package com.streampay.sdk;

/** Raised when XDR, base64 or StrKey input is malformed or unsupported. */
public class XdrException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    public XdrException(String message) {
        super(message);
    }

    public XdrException(String message, Throwable cause) {
        super(message, cause);
    }
}

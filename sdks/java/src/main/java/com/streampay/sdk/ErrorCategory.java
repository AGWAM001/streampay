package com.streampay.sdk;

/** Canonical error categories shared with the other StreamPay SDKs. */
public enum ErrorCategory {
    VALIDATION("validation"),
    AUTH("auth"),
    INSUFFICIENT_FUNDS("insufficient_funds"),
    STATE_CONFLICT("state_conflict"),
    RATE_LIMIT("rate_limit"),
    NETWORK("network"),
    UNKNOWN("unknown");

    private final String wire;

    ErrorCategory(String wire) {
        this.wire = wire;
    }

    public String wire() {
        return wire;
    }

    public static ErrorCategory fromWire(String value) {
        for (ErrorCategory category : values()) {
            if (category.wire.equals(value)) {
                return category;
            }
        }
        return UNKNOWN;
    }
}

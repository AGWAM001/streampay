package com.streampay.sdk;

/** One immutable taxonomy entry. */
public record ErrorInfo(
        String name,
        String machineCode,
        ErrorCategory category,
        boolean retryable,
        String hint) {}

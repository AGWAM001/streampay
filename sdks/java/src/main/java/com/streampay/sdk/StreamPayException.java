package com.streampay.sdk;

import com.streampay.sdk.generated.ErrorCatalog;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Typed StreamPay failure. Contract codes and synthetic transport errors
 * resolve through the shared error taxonomy; unknown contract codes stay
 * forward-compatible as category {@link ErrorCategory#UNKNOWN} and are never
 * retried automatically.
 *
 * Messages never include request headers or signing material.
 */
public class StreamPayException extends RuntimeException {
    private static final long serialVersionUID = 1L;
    private static final Pattern CONTRACT_ERROR =
            Pattern.compile("Error\\(Contract,\\s*#(\\d+)\\)");

    private final FailureKind failureKind;
    private final int contractCode;
    private final String errorName;
    private final String machineCode;
    private final ErrorCategory category;
    private final boolean retryable;
    private final String hint;
    private final String rpcMessage;
    private final Long retryAfterMillis;

    private StreamPayException(
            String message,
            FailureKind failureKind,
            int contractCode,
            String errorName,
            String machineCode,
            ErrorCategory category,
            boolean retryable,
            String hint,
            String rpcMessage,
            Long retryAfterMillis,
            Throwable cause) {
        super(message, cause);
        this.failureKind = failureKind;
        this.contractCode = contractCode;
        this.errorName = errorName;
        this.machineCode = machineCode;
        this.category = category;
        this.retryable = retryable;
        this.hint = hint;
        this.rpcMessage = rpcMessage;
        this.retryAfterMillis = retryAfterMillis;
    }

    public FailureKind failureKind() {
        return failureKind;
    }

    /** Contract code, or {@code -1} for synthetic transport errors. */
    public int contractCode() {
        return contractCode;
    }

    public String errorName() {
        return errorName;
    }

    public String machineCode() {
        return machineCode;
    }

    public ErrorCategory category() {
        return category;
    }

    public boolean isRetryable() {
        return retryable;
    }

    public String hint() {
        return hint;
    }

    public String rpcMessage() {
        return rpcMessage;
    }

    public Long retryAfterMillis() {
        return retryAfterMillis;
    }

    public static StreamPayException fromContractCode(
            int code, FailureKind kind, String detail) {
        ErrorInfo info = ErrorCatalog.contractError(code);
        StringBuilder message = new StringBuilder();
        message.append(kind.wire())
                .append(" failed: ")
                .append(info.name())
                .append(" (#")
                .append(code)
                .append(")");
        if (detail != null && !detail.isEmpty()) {
            message.append(": ").append(detail);
        }
        return new StreamPayException(
                message.toString(),
                kind,
                code,
                info.name(),
                info.machineCode(),
                info.category(),
                info.retryable(),
                info.hint(),
                detail,
                null,
                null);
    }

    public static StreamPayException fromSynthetic(
            String code, FailureKind kind, String detail, Throwable cause) {
        return fromSynthetic(code, kind, detail, null, cause);
    }

    public static StreamPayException fromSynthetic(
            String code,
            FailureKind kind,
            String detail,
            Long retryAfterMillis,
            Throwable cause) {
        ErrorInfo info = ErrorCatalog.syntheticError(code);
        StringBuilder message = new StringBuilder();
        message.append(kind.wire())
                .append(" failed: ")
                .append(info.name())
                .append(" (")
                .append(info.machineCode())
                .append(")");
        if (detail != null && !detail.isEmpty()) {
            message.append(": ").append(detail);
        }
        return new StreamPayException(
                message.toString(),
                kind,
                -1,
                info.name(),
                info.machineCode(),
                info.category(),
                info.retryable(),
                info.hint(),
                detail,
                retryAfterMillis,
                cause);
    }

    public static StreamPayException fromRpcMessage(FailureKind kind, String message) {
        String text = message == null ? "" : message;
        Matcher matcher = CONTRACT_ERROR.matcher(text);
        if (matcher.find()) {
            return fromContractCode(Integer.parseInt(matcher.group(1)), kind, text);
        }
        if (kind == FailureKind.TRANSPORT) {
            return fromSynthetic("transport.network", kind, text, null);
        }
        return fromSynthetic("unknown", kind, text, null);
    }

    public static StreamPayException fromHttpStatus(
            int status, String detail, Long retryAfterMillis) {
        if (status == 408) {
            return fromSynthetic(
                    "transport.timeout",
                    FailureKind.TRANSPORT,
                    detail,
                    retryAfterMillis,
                    null);
        }
        if (status == 429) {
            return fromSynthetic(
                    "transport.rate_limited",
                    FailureKind.TRANSPORT,
                    detail,
                    retryAfterMillis,
                    null);
        }
        if (status == 500 || status == 502 || status == 503 || status == 504) {
            return fromSynthetic(
                    "transport.network", FailureKind.TRANSPORT, detail, null);
        }
        return fromSynthetic("unknown", FailureKind.TRANSPORT, detail, null);
    }
}

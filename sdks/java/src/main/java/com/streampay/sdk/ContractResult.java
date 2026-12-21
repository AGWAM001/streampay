package com.streampay.sdk;

/** Per-item result for batch calls that can partially fail. */
public record ContractResult<T>(
        boolean success, T value, int errorCode, String errorName) {
    public static <T> ContractResult<T> ok(T value) {
        return new ContractResult<>(true, value, 0, null);
    }

    public static <T> ContractResult<T> error(int code, String name) {
        return new ContractResult<>(false, null, code, name);
    }
}

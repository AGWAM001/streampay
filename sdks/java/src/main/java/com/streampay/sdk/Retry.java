package com.streampay.sdk;

import java.util.function.DoubleSupplier;
import java.util.function.Supplier;

/** Retries only failures the taxonomy marks retryable. */
public final class Retry {
    private Retry() {}

    public static <T> T execute(
            RetryPolicy policy,
            Sleeper sleeper,
            DoubleSupplier jitter,
            Supplier<T> action) {
        int attempt = 1;
        while (true) {
            try {
                return action.get();
            } catch (RuntimeException error) {
                boolean retryable =
                        error instanceof StreamPayException
                                && ((StreamPayException) error).isRetryable();
                if (!retryable || attempt >= policy.maxAttempts()) {
                    throw error;
                }
                Long retryAfter =
                        error instanceof StreamPayException
                                ? ((StreamPayException) error).retryAfterMillis()
                                : null;
                long delay =
                        policy.delayMillis(attempt, jitter.getAsDouble(), retryAfter);
                try {
                    sleeper.sleep(delay);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw StreamPayException.fromSynthetic(
                            "transport.network",
                            FailureKind.TRANSPORT,
                            "retry wait interrupted",
                            interrupted);
                }
                attempt++;
            }
        }
    }
}

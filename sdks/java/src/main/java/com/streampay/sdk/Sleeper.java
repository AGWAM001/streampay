package com.streampay.sdk;

/** Injectable sleep hook for deterministic retry tests. */
@FunctionalInterface
public interface Sleeper {
    void sleep(long millis) throws InterruptedException;
}

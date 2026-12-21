package com.streampay.sdk;

/**
 * Transport hook used by the generated clients. The default implementation
 * simulates calls over Soroban RPC JSON-RPC with the JDK HTTP client; tests and
 * fixtures can inject any implementation.
 */
@FunctionalInterface
public interface ReadTransport {
    /** Returns the decoded result ScVal (or a contract error ScVal). */
    ScVal simulate(InvocationRequest request);
}

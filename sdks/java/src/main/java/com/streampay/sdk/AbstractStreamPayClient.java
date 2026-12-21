package com.streampay.sdk;

import com.streampay.sdk.generated.StreamPaySpec;
import com.streampay.sdk.internal.FunctionDef;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executor;
import java.util.concurrent.ForkJoinPool;

/**
 * Shared generated-client runtime. Immutable configuration and per-call local
 * state make one instance safe to share across threads.
 */
public abstract class AbstractStreamPayClient {
    private final ClientConfig config;
    private final String contractId;
    private final String contract;

    protected AbstractStreamPayClient(
            ClientConfig config, String contractId, String contract) {
        this.config = Objects.requireNonNull(config, "config");
        this.contractId = Objects.requireNonNull(contractId, "contractId");
        this.contract = Objects.requireNonNull(contract, "contract");
    }

    public String contractId() {
        return contractId;
    }

    public String contract() {
        return contract;
    }

    public ClientConfig config() {
        return config;
    }

    protected Object invoke(String function, Object[] args) {
        FunctionDef definition = StreamPaySpec.function(contract, function);
        if (definition == null) {
            throw new IllegalArgumentException(
                    "unknown " + contract + " function " + function);
        }
        List<ScVal> encoded = Codec.encodeArgs(definition.args(), args);
        InvocationRequest request =
                new InvocationRequest(contractId, function, encoded, config.headers());
        ScVal result =
                Retry.execute(
                        config.retryPolicy(),
                        config.sleeper(),
                        config.jitter(),
                        () -> {
                            ScVal value = config.transport().simulate(request);
                            if (value == null) {
                                throw new DecodeException(
                                        "transport returned null for " + function);
                            }
                            if (value.kind() == ScVal.Kind.ERROR) {
                                throw StreamPayException.fromContractCode(
                                        (int) value.asLong(),
                                        FailureKind.SIMULATION,
                                        null);
                            }
                            return value;
                        });
        return Codec.decodeReturn(definition.returns(), result, function);
    }

    protected CompletableFuture<Object> invokeAsync(String function, Object[] args) {
        return CompletableFuture.supplyAsync(() -> invoke(function, args), executor());
    }

    private Executor executor() {
        return config.executor() != null ? config.executor() : ForkJoinPool.commonPool();
    }
}

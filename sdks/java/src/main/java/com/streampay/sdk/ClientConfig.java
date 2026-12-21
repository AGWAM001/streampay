package com.streampay.sdk;

import java.time.Duration;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.Executor;
import java.util.concurrent.ThreadLocalRandom;
import java.util.function.DoubleSupplier;

/**
 * Immutable client configuration. Safe to share across threads.
 *
 * A shared {@link com.streampay.sdk.StreamPayClient} or
 * {@link com.streampay.sdk.StreamAdminClient} is thread-safe: configuration,
 * retry policy and descriptor tables are immutable, the default HTTP transport
 * uses {@link java.net.http.HttpClient}, and per-call state stays local.
 */
public final class ClientConfig {
    public static final String TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
    public static final Duration DEFAULT_TIMEOUT = Duration.ofSeconds(30);

    private final String rpcUrl;
    private final String contractId;
    private final String adminContractId;
    private final Duration requestTimeout;
    private final RetryPolicy retryPolicy;
    private final ReadTransport transport;
    private final Executor executor;
    private final Map<String, String> headers;
    private final Sleeper sleeper;
    private final DoubleSupplier jitter;

    private ClientConfig(Builder builder) {
        this.rpcUrl = builder.rpcUrl;
        this.contractId = builder.contractId;
        this.adminContractId = builder.adminContractId;
        this.requestTimeout = builder.requestTimeout;
        this.retryPolicy = builder.retryPolicy;
        this.executor = builder.executor;
        this.headers =
                Collections.unmodifiableMap(new LinkedHashMap<>(builder.headers));
        this.sleeper = builder.sleeper;
        this.jitter = builder.jitter;
        this.transport =
                builder.transport != null
                        ? builder.transport
                        : new HttpRpcTransport(this.rpcUrl, this.requestTimeout);
    }

    public static Builder builder() {
        return new Builder();
    }

    public String rpcUrl() {
        return rpcUrl;
    }

    public String contractId() {
        return contractId;
    }

    public String adminContractId() {
        return adminContractId;
    }

    public Duration requestTimeout() {
        return requestTimeout;
    }

    public RetryPolicy retryPolicy() {
        return retryPolicy;
    }

    public ReadTransport transport() {
        return transport;
    }

    /** Executor for async read variants; null uses the common fork-join pool. */
    public Executor executor() {
        return executor;
    }

    /** Extra RPC headers (for example an API token). Never logged. */
    public Map<String, String> headers() {
        return headers;
    }

    public Sleeper sleeper() {
        return sleeper;
    }

    public DoubleSupplier jitter() {
        return jitter;
    }

    @Override
    public String toString() {
        return "ClientConfig(rpcUrl=" + rpcUrl
                + ", requestTimeout=" + requestTimeout
                + ", retryMaxAttempts=" + retryPolicy.maxAttempts()
                + ", customTransport=" + (transport != null) + ")";
    }

    public static final class Builder {
        private String rpcUrl = TESTNET_RPC_URL;
        private String contractId;
        private String adminContractId;
        private Duration requestTimeout = DEFAULT_TIMEOUT;
        private RetryPolicy retryPolicy = RetryPolicy.defaults();
        private ReadTransport transport;
        private Executor executor;
        private final Map<String, String> headers = new LinkedHashMap<>();
        private Sleeper sleeper = Thread::sleep;
        private DoubleSupplier jitter = () -> ThreadLocalRandom.current().nextDouble();

        private Builder() {}

        public Builder rpcUrl(String value) {
            this.rpcUrl = Objects.requireNonNull(value, "rpcUrl");
            return this;
        }

        public Builder contractId(String value) {
            this.contractId = value;
            return this;
        }

        public Builder adminContractId(String value) {
            this.adminContractId = value;
            return this;
        }

        public Builder requestTimeout(Duration value) {
            if (value == null || value.isZero() || value.isNegative()) {
                throw new IllegalArgumentException("requestTimeout must be positive");
            }
            this.requestTimeout = value;
            return this;
        }

        public Builder retryPolicy(RetryPolicy value) {
            this.retryPolicy = Objects.requireNonNull(value, "retryPolicy");
            return this;
        }

        public Builder transport(ReadTransport value) {
            this.transport = value;
            return this;
        }

        public Builder executor(Executor value) {
            this.executor = value;
            return this;
        }

        public Builder header(String name, String value) {
            Objects.requireNonNull(name, "header name");
            Objects.requireNonNull(value, "header value");
            this.headers.put(name, value);
            return this;
        }

        public Builder headers(Map<String, String> values) {
            Objects.requireNonNull(values, "headers");
            for (Map.Entry<String, String> entry : values.entrySet()) {
                header(entry.getKey(), entry.getValue());
            }
            return this;
        }

        /** Test hook: deterministic retry sleep. */
        public Builder sleeper(Sleeper value) {
            this.sleeper = Objects.requireNonNull(value, "sleeper");
            return this;
        }

        /** Test hook: deterministic jitter in [0, 1). */
        public Builder jitter(DoubleSupplier value) {
            this.jitter = Objects.requireNonNull(value, "jitter");
            return this;
        }

        public ClientConfig build() {
            if (rpcUrl == null || rpcUrl.isBlank()) {
                throw new IllegalArgumentException("rpcUrl must not be empty");
            }
            return new ClientConfig(this);
        }
    }
}

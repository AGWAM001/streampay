package com.streampay.sdk;

/**
 * Retry policy for retryable failures only. Defaults are three attempts,
 * 250 ms base delay, 5 s cap, multiplier 2, full jitter.
 */
public final class RetryPolicy {
    public enum Jitter {
        FULL,
        NONE
    }

    private final int maxAttempts;
    private final long baseDelayMillis;
    private final long maxDelayMillis;
    private final double multiplier;
    private final Jitter jitter;

    private RetryPolicy(Builder builder) {
        this.maxAttempts = builder.maxAttempts;
        this.baseDelayMillis = builder.baseDelayMillis;
        this.maxDelayMillis = builder.maxDelayMillis;
        this.multiplier = builder.multiplier;
        this.jitter = builder.jitter;
    }

    public static RetryPolicy defaults() {
        return builder().build();
    }

    public static RetryPolicy none() {
        return builder().maxAttempts(1).build();
    }

    public static Builder builder() {
        return new Builder();
    }

    public int maxAttempts() {
        return maxAttempts;
    }

    public long baseDelayMillis() {
        return baseDelayMillis;
    }

    public long maxDelayMillis() {
        return maxDelayMillis;
    }

    public double multiplier() {
        return multiplier;
    }

    public Jitter jitter() {
        return jitter;
    }

    /** Delay after failed attempt {@code attempt} (1-based). */
    public long delayMillis(int attempt, double jitterUnit, Long retryAfterMillis) {
        double exponential =
                baseDelayMillis * Math.pow(multiplier, Math.max(0, attempt - 1));
        long ceiling;
        if (Double.isNaN(exponential) || exponential >= maxDelayMillis) {
            ceiling = maxDelayMillis;
        } else {
            ceiling = Math.min(maxDelayMillis, Math.max(0L, (long) exponential));
        }
        long jittered;
        if (jitter == Jitter.FULL) {
            double unit = Double.isNaN(jitterUnit) ? 0.0 : Math.max(0.0, Math.min(1.0, jitterUnit));
            if (unit >= 1.0) {
                unit = Math.nextDown(1.0);
            }
            jittered = Math.min(maxDelayMillis, (long) Math.floor(unit * (ceiling + 1.0)));
        } else {
            jittered = ceiling;
        }
        long floor = 0;
        if (retryAfterMillis != null) {
            floor = Math.min(maxDelayMillis, Math.max(0L, retryAfterMillis));
        }
        return Math.min(maxDelayMillis, Math.max(jittered, floor));
    }

    public static final class Builder {
        private int maxAttempts = 3;
        private long baseDelayMillis = 250L;
        private long maxDelayMillis = 5_000L;
        private double multiplier = 2.0;
        private Jitter jitter = Jitter.FULL;

        private Builder() {}

        public Builder maxAttempts(int value) {
            this.maxAttempts = value;
            return this;
        }

        public Builder baseDelayMillis(long value) {
            this.baseDelayMillis = value;
            return this;
        }

        public Builder maxDelayMillis(long value) {
            this.maxDelayMillis = value;
            return this;
        }

        public Builder multiplier(double value) {
            this.multiplier = value;
            return this;
        }

        public Builder jitter(Jitter value) {
            this.jitter = value;
            return this;
        }

        public RetryPolicy build() {
            if (maxAttempts < 1) {
                throw new IllegalArgumentException("maxAttempts must be >= 1");
            }
            if (baseDelayMillis < 0) {
                throw new IllegalArgumentException("baseDelayMillis must be >= 0");
            }
            if (maxDelayMillis < baseDelayMillis) {
                throw new IllegalArgumentException(
                        "maxDelayMillis must be >= baseDelayMillis");
            }
            if (!(multiplier >= 1.0) || Double.isNaN(multiplier)
                    || Double.isInfinite(multiplier)) {
                throw new IllegalArgumentException("multiplier must be finite and >= 1");
            }
            if (jitter == null) {
                throw new IllegalArgumentException("jitter must not be null");
            }
            return new RetryPolicy(this);
        }
    }
}

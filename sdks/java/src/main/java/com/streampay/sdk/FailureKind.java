package com.streampay.sdk;

/** Where in the transaction pipeline a failure happened. */
public enum FailureKind {
    SIMULATION("simulation"),
    SUBMISSION("submission"),
    INCLUSION("inclusion"),
    DECODE("decode"),
    TRANSPORT("transport");

    private final String wire;

    FailureKind(String wire) {
        this.wire = wire;
    }

    public String wire() {
        return wire;
    }
}

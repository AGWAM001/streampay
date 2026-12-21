package com.streampay.sdk;

/** A 2-element contract tuple result (Soroban tuples decode from a vec). */
public record Tuple2<A, B>(A first, B second) {}

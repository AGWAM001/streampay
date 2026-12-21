package com.streampay.sdk;

/** A 3-element contract tuple result (Soroban tuples decode from a vec). */
public record Tuple3<A, B, C>(A first, B second, C third) {}

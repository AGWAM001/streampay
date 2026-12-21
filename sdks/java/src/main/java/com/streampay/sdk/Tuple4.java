package com.streampay.sdk;

/** A 4-element contract tuple result (Soroban tuples decode from a vec). */
public record Tuple4<A, B, C, D>(A first, B second, C third, D fourth) {}

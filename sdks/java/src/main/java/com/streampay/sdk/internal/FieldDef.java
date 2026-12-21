package com.streampay.sdk.internal;

/** One named wire field, with its generated Java accessor name. */
public record FieldDef(String wireName, String javaName, TypeRef type) {}

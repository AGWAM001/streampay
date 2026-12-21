package com.streampay.sdk.internal;

import java.util.List;

public record FunctionDef(
        String name,
        String contract,
        boolean mutating,
        List<FieldDef> args,
        TypeRef returns,
        String error) {}

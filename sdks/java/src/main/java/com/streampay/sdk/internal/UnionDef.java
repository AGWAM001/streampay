package com.streampay.sdk.internal;

import java.util.List;

public record UnionDef(String name, List<UnionCaseDef> cases) {}

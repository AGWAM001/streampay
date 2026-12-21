package com.streampay.sdk.internal;

import java.util.List;

public record EnumDef(String name, String encoding, List<EnumCaseDef> cases) {}

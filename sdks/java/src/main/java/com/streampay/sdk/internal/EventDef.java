package com.streampay.sdk.internal;

import java.util.List;

public record EventDef(
        String name,
        String topic,
        List<FieldDef> topicFields,
        List<FieldDef> dataFields) {}

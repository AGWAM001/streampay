package com.streampay.sdk;

import com.streampay.sdk.generated.StreamPaySpec;
import com.streampay.sdk.internal.EventDef;
import com.streampay.sdk.model.StreamPayEvents;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Decodes contract events into generated records.
 *
 * Unknown topics and non-contract event types return
 * {@link StreamPayEvents.UnknownEvent} with the raw topics and data instead of
 * throwing, so newer contracts remain readable by this SDK.
 */
public final class EventDecoder {
    private EventDecoder() {}

    public static StreamPayEvents.StreamPayEvent decodeEvent(String encoded) {
        return decodeContractEvent(Xdr.decodeContractEventBase64(encoded));
    }

    public static List<StreamPayEvents.StreamPayEvent> decodeEvents(
            List<String> encoded, String expectedContractId) {
        List<StreamPayEvents.StreamPayEvent> decoded = new ArrayList<>();
        for (String item : encoded) {
            Xdr.ContractEvent event = Xdr.decodeContractEventBase64(item);
            if (event.eventType() != 1) {
                continue;
            }
            if (expectedContractId != null
                    && !expectedContractId.equals(event.contract())) {
                continue;
            }
            decoded.add(decodeContractEvent(event));
        }
        return decoded;
    }

    public static StreamPayEvents.StreamPayEvent decodeContractEvent(
            Xdr.ContractEvent event, String expectedContractId) {
        if (event.eventType() != 1) {
            return unknown(event);
        }
        if (expectedContractId != null
                && !expectedContractId.equals(event.contract())) {
            return unknown(event);
        }
        return decodeContractEvent(event);
    }

    private static StreamPayEvents.StreamPayEvent decodeContractEvent(
            Xdr.ContractEvent event) {
        EventDef def = StreamPaySpec.EVENTS_BY_TOPIC.get(event.name());
        if (def == null || event.eventType() != 1) {
            return unknown(event);
        }
        Object value =
                Codec.decodeEventRecord(
                        def, event.contract(), event.topics(), event.data());
        return (StreamPayEvents.StreamPayEvent) value;
    }

    private static StreamPayEvents.UnknownEvent unknown(Xdr.ContractEvent event) {
        List<ScVal> topics = new ArrayList<>();
        topics.add(ScVal.symbol(event.name()));
        topics.addAll(event.topics());
        List<Map.Entry<ScVal, ScVal>> entries = new ArrayList<>();
        for (Map.Entry<String, ScVal> entry : event.data().entrySet()) {
            entries.add(Map.entry(ScVal.symbol(entry.getKey()), entry.getValue()));
        }
        entries.sort((left, right) -> ScVal.compare(left.getKey(), right.getKey()));
        return new StreamPayEvents.UnknownEvent(
                event.contract(),
                event.name(),
                topics,
                ScVal.map(entries),
                event.eventType());
    }
}

package com.streampay.sdk;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * One contract invocation request handed to a {@link ReadTransport}.
 *
 * Headers are deliberately omitted from {@link #toString()} so tokens or API
 * keys are never printed through request logging or exception messages.
 */
public final class InvocationRequest {
    private final String contractId;
    private final String function;
    private final List<ScVal> args;
    private final Map<String, String> headers;

    public InvocationRequest(
            String contractId,
            String function,
            List<ScVal> args,
            Map<String, String> headers) {
        this.contractId = contractId;
        this.function = function;
        this.args = Collections.unmodifiableList(new ArrayList<>(args));
        this.headers =
                Collections.unmodifiableMap(new LinkedHashMap<>(headers == null ? Map.of() : headers));
    }

    public String contractId() {
        return contractId;
    }

    public String function() {
        return function;
    }

    public List<ScVal> args() {
        return args;
    }

    public Map<String, String> headers() {
        return headers;
    }

    @Override
    public String toString() {
        return "InvocationRequest(contractId=" + contractId
                + ", function=" + function
                + ", args=" + args.size()
                + ")";
    }
}

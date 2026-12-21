package com.streampay.sdk;

import com.streampay.sdk.generated.CoreOperations;
import java.util.Objects;

/** Typed client for the core StreamingPayments contract. */
public class StreamPayClient extends CoreOperations {
    public StreamPayClient(ClientConfig config) {
        super(config, requireContractId(config));
    }

    public StreamPayClient(String contractId) {
        this(ClientConfig.builder().contractId(contractId).build());
    }

    private static String requireContractId(ClientConfig config) {
        Objects.requireNonNull(config, "config");
        String contractId = config.contractId();
        if (contractId == null || contractId.isBlank()) {
            throw new IllegalArgumentException("contractId is required");
        }
        return contractId;
    }
}
